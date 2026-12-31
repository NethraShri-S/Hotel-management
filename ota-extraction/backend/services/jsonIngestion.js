const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const pool = require('../../database/connection');
const { syncBookingBaseline } = require('./comparisonEngine');

const DEFAULT_JSON_PATH = path.resolve(__dirname, '..', '..', 'booking_room_details.json');

const UI_NOISE_PATTERNS = [
  /^edit\s+delete\s+upload photos$/i,
  /^edit$/i,
  /^delete$/i,
  /^upload photos$/i,
];

function stableStringify(value) {
  if (Array.isArray(value)) {
    return '[' + value.map(stableStringify).join(',') + ']';
  }
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).sort()
      .map((key) => JSON.stringify(key) + ':' + stableStringify(value[key]))
      .join(',') + '}';
  }
  return JSON.stringify(value);
}

function parseDetailInteger(details, pattern) {
  for (const line of details) {
    const match = String(line).match(pattern);
    if (match) return Number.parseInt(match[1], 10);
  }
  return null;
}

function extractExtraAttributes(details) {
  const missingPhotoNotice = details.some((line) =>
    /forgot to add a photo|add up to \d+.*photo/i.test(String(line))
  );
  const extraLines = [];
  const kvAttributes = {};

  for (const rawLine of details) {
    const line = String(rawLine).trim();
    if (!line) continue;
    if (/^\(\d+\)$/.test(line)) continue;
    if (/^Maximum guests:/i.test(line)) continue;
    if (/^Maximum adults:/i.test(line)) continue;
    if (/^Maximum children:/i.test(line)) continue;
    if (/^Max\.?\s*infants?:/i.test(line)) continue;
    if (/^Number of this type:/i.test(line)) continue;
    if (UI_NOISE_PATTERNS.some((p) => p.test(line))) continue;
    if (/forgot to add a photo/i.test(line)) continue;

    const kvMatch = line.match(/^([^:]{2,40}):\s*(.+)$/);
    if (kvMatch) {
      kvAttributes[kvMatch[1].trim()] = kvMatch[2].trim();
    } else {
      extraLines.push(line);
    }
  }

  return {
    missingPhotoNotice,
    extraAttributes: {
      ...(missingPhotoNotice ? { missingPhotoNotice: true } : {}),
      ...kvAttributes,
      ...(extraLines.length ? { notes: extraLines } : {}),
    },
  };
}

function parseRoom(room) {
  const details = Array.isArray(room.details) ? room.details : [];
  const roomIdLine = details.find((line) => /^\s*\([^)]+\)\s*$/.test(String(line)));
  const idMatch = roomIdLine ? String(roomIdLine).match(/\(([^)]+)\)/) : null;
  const externalRoomId = typeof room.externalRoomId === 'string' && room.externalRoomId.trim()
    ? room.externalRoomId.trim()
    : (idMatch ? idMatch[1].trim() : null);

  const { missingPhotoNotice, extraAttributes } = extractExtraAttributes(details);

  return {
    externalRoomId,
    roomName: typeof room.roomName === 'string' && room.roomName.trim()
      ? room.roomName.trim()
      : null,
    maxGuests: room.maxGuests ?? parseDetailInteger(details, /^\s*Maximum guests:\s*(\d+)\s*guests?\s*$/i),
    maxAdults: room.maxAdults ?? parseDetailInteger(details, /^\s*Maximum adults:\s*(\d+)\s*adults?\s*$/i),
    maxChildren: room.maxChildren ?? parseDetailInteger(details, /^\s*Maximum children:\s*(\d+)\s*child(?:ren)?\s*$/i),
    maxInfants: room.maxInfants ?? parseDetailInteger(details, /^\s*Max\.?\s*infants?:\s*(\d+)\s*infants?\s*$/i),
    roomInventory: room.roomInventory ?? parseDetailInteger(details, /^\s*Number of this type:\s*(\d+)\s*$/i),
    missingPhotoNotice,
    extraAttributes,
    rawDetails: room,
  };
}

function sanitizeSourceUrl(url) {
  if (!url || typeof url !== 'string') return null;
  try {
    const parsed = new URL(url);
    // Strip sensitive session token from stored URL
    parsed.searchParams.delete('ses');
    parsed.searchParams.delete('token');
    return parsed.toString();
  } catch {
    return null;
  }
}

function validatePayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('The extraction JSON must contain a top-level object.');
  }
  if (typeof payload.ota !== 'string' || !payload.ota.trim()) {
    throw new Error('The extraction JSON is missing a valid ota name.');
  }
  if (!Array.isArray(payload.rooms)) {
    throw new Error('The extraction JSON is missing its rooms array.');
  }

  const title = typeof payload.pageTitle === 'string' ? payload.pageTitle.trim() : '';
  const propertyName = (payload.propertyName || title).replace(/\s*[·•|]\s*$/, '').trim();
  if (!propertyName) {
    throw new Error('The extraction JSON is missing a usable pageTitle or propertyName.');
  }

  const extractedAt = new Date(payload.extractedAt || Date.now());
  if (Number.isNaN(extractedAt.getTime())) {
    throw new Error('The extraction JSON is missing a valid extractedAt timestamp.');
  }

  const payloadHash = crypto
    .createHash('sha256')
    .update(stableStringify(payload))
    .digest('hex');

  return {
    payload,
    payloadHash,
    propertyName,
    otaName: payload.ota.trim(),
    extractedAt,
    rooms: payload.rooms.map((room) => parseRoom(room || {})),
  };
}

function readAndValidateJson(filePath) {
  const originalText = fs.readFileSync(filePath, 'utf8');
  const payload = JSON.parse(originalText);
  return validatePayload(payload);
}

async function ingestPayload(payload, options = {}) {
  const input = validatePayload(payload);
  const triggerType = ['MANUAL', 'SCHEDULED', 'FILE_IMPORT', 'VERIFICATION'].includes(options.triggerType)
    ? options.triggerType
    : 'MANUAL';
  const durationMs = Number.isFinite(options.durationMs) ? Math.round(options.durationMs) : null;
  const sourceUrl = sanitizeSourceUrl(options.sourceUrl || payload.sourceUrl || null);

  if (input.rooms.length === 0) {
    await recordFailedExtraction({
      propertyName: input.propertyName,
      otaName: input.otaName,
      errorMessage: 'Extraction completed but 0 room records were found. Last known good data was preserved.',
      triggerType,
      durationMs,
      sourceUrl,
    });
    throw new Error('Extraction returned 0 rooms. Refusing to overwrite last known good data.');
  }

  const hasInvalidRooms = input.rooms.some((r) => !r.roomName);
  const extractionStatus = hasInvalidRooms ? 'PARTIAL' : 'SUCCESS';
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    const propertyResult = await client.query(
      `INSERT INTO properties (property_name)
       VALUES ($1)
       ON CONFLICT (property_name) DO UPDATE
         SET property_name = EXCLUDED.property_name
       RETURNING property_id`,
      [input.propertyName]
    );
    const propertyId = propertyResult.rows[0].property_id;

    const otaResult = await client.query(
      `INSERT INTO ota_sources (ota_name)
       VALUES ($1)
       ON CONFLICT (ota_name) DO UPDATE
         SET ota_name = EXCLUDED.ota_name
       RETURNING ota_id`,
      [input.otaName]
    );
    const otaId = otaResult.rows[0].ota_id;

    const extractionResult = await client.query(
      `INSERT INTO extraction_runs
         (property_id, ota_id, extracted_at, extraction_status, trigger_type,
          total_rooms_found, raw_payload, payload_hash, duration_ms, source_url)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10)
       ON CONFLICT (property_id, ota_id, payload_hash) DO NOTHING
       RETURNING extraction_id`,
      [
        propertyId,
        otaId,
        input.extractedAt.toISOString(),
        extractionStatus,
        triggerType,
        input.rooms.length,
        JSON.stringify(input.payload),
        input.payloadHash,
        durationMs,
        sourceUrl,
      ]
    );

    if (extractionResult.rowCount === 0) {
      const existingResult = await client.query(
        `SELECT extraction_id
           FROM extraction_runs
          WHERE property_id = $1 AND ota_id = $2 AND payload_hash = $3`,
        [propertyId, otaId, input.payloadHash]
      );
      const existingExtractionId = existingResult.rows[0].extraction_id;

      for (const room of input.rooms) {
        if (!room.externalRoomId) continue;
        await client.query(
          `UPDATE ota_rooms
              SET room_name = $3, max_guests = $4, max_adults = $5,
                  max_children = $6, max_infants = $7, room_inventory = $8,
                  missing_photo_notice = $9, extra_attributes = $10::jsonb,
                  raw_details = $11::jsonb
            WHERE extraction_id = $1 AND external_room_id = $2`,
          [
            existingExtractionId,
            room.externalRoomId,
            room.roomName || 'Unnamed Room',
            room.maxGuests,
            room.maxAdults,
            room.maxChildren,
            room.maxInfants,
            room.roomInventory,
            room.missingPhotoNotice,
            JSON.stringify(room.extraAttributes),
            JSON.stringify(room.rawDetails),
          ]
        );
      }

      if (extractionStatus === 'SUCCESS' && input.otaName.toLowerCase() === 'booking.com') {
        await syncBookingBaseline(client, propertyId, existingExtractionId);
      }

      await client.query('COMMIT');
      return {
        duplicate: true,
        extractionStatus,
        extractionId: existingExtractionId,
        propertyId,
        propertyName: input.propertyName,
        otaId,
        otaName: input.otaName,
        roomCount: input.rooms.length,
      };
    }

    const extractionId = extractionResult.rows[0].extraction_id;
    for (const room of input.rooms) {
      if (!room.roomName) continue;
      await client.query(
        `INSERT INTO ota_rooms
           (extraction_id, external_room_id, room_name, max_guests, max_adults,
            max_children, max_infants, room_inventory, missing_photo_notice,
            extra_attributes, raw_details)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11::jsonb)
         ON CONFLICT (extraction_id, external_room_id) DO UPDATE SET
           room_name = EXCLUDED.room_name,
           max_guests = EXCLUDED.max_guests,
           max_adults = EXCLUDED.max_adults,
           max_children = EXCLUDED.max_children,
           max_infants = EXCLUDED.max_infants,
           room_inventory = EXCLUDED.room_inventory,
           missing_photo_notice = EXCLUDED.missing_photo_notice,
           extra_attributes = EXCLUDED.extra_attributes,
           raw_details = EXCLUDED.raw_details`,
        [
          extractionId,
          room.externalRoomId,
          room.roomName,
          room.maxGuests,
          room.maxAdults,
          room.maxChildren,
          room.maxInfants,
          room.roomInventory,
          room.missingPhotoNotice,
          JSON.stringify(room.extraAttributes),
          JSON.stringify(room.rawDetails),
        ]
      );
    }

    if (extractionStatus === 'SUCCESS' && input.otaName.toLowerCase() === 'booking.com') {
      await syncBookingBaseline(client, propertyId, extractionId);
    }

    await client.query('COMMIT');
    return {
      duplicate: false,
      extractionStatus,
      extractionId,
      propertyId,
      propertyName: input.propertyName,
      otaId,
      otaName: input.otaName,
      roomCount: input.rooms.length,
    };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function ingestJson(filePath = DEFAULT_JSON_PATH, options = {}) {
  const originalText = fs.readFileSync(filePath, 'utf8');
  const payload = JSON.parse(originalText);
  return ingestPayload(payload, { triggerType: 'FILE_IMPORT', ...options });
}

async function recordFailedExtraction({
  propertyName = 'Miami River Inn',
  otaName = 'Booking.com',
  errorMessage,
  triggerType = 'MANUAL',
  durationMs = null,
  sourceUrl = null,
}) {
  const safeError = String(errorMessage || 'Unknown extraction error').slice(0, 1000);
  const now = new Date().toISOString();
  const payload = {
    ota: otaName,
    propertyName,
    extractedAt: now,
    status: 'FAILED',
    error: safeError,
  };
  const payloadHash = crypto
    .createHash('sha256')
    .update(JSON.stringify([otaName, propertyName, now, Math.random(), safeError]))
    .digest('hex');

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const propRes = await client.query(
      `INSERT INTO properties (property_name) VALUES ($1)
       ON CONFLICT (property_name) DO UPDATE SET property_name = EXCLUDED.property_name
       RETURNING property_id`,
      [propertyName]
    );
    const otaRes = await client.query(
      `INSERT INTO ota_sources (ota_name) VALUES ($1)
       ON CONFLICT (ota_name) DO UPDATE SET ota_name = EXCLUDED.ota_name
       RETURNING ota_id`,
      [otaName]
    );
    const runRes = await client.query(
      `INSERT INTO extraction_runs
         (property_id, ota_id, extracted_at, extraction_status, trigger_type,
          total_rooms_found, raw_payload, payload_hash, error_message, duration_ms, source_url)
       VALUES ($1, $2, $3, 'FAILED', $4, 0, $5::jsonb, $6, $7, $8, $9)
       RETURNING extraction_id`,
      [
        propRes.rows[0].property_id,
        otaRes.rows[0].ota_id,
        now,
        ['MANUAL', 'SCHEDULED', 'FILE_IMPORT', 'VERIFICATION'].includes(triggerType)
          ? triggerType
          : 'MANUAL',
        JSON.stringify(payload),
        payloadHash,
        safeError,
        Number.isFinite(durationMs) ? Math.round(durationMs) : null,
        sanitizeSourceUrl(sourceUrl),
      ]
    );
    await client.query('COMMIT');
    return runRes.rows[0].extraction_id;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Failed to record extraction failure:', error.message);
    return null;
  } finally {
    client.release();
  }
}

module.exports = {
  DEFAULT_JSON_PATH,
  ingestJson,
  ingestPayload,
  parseRoom,
  readAndValidateJson,
  recordFailedExtraction,
  sanitizeSourceUrl,
  validatePayload,
};
