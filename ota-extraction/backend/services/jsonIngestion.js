const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const pool = require('../../database/connection');

const DEFAULT_JSON_PATH = path.resolve(__dirname, '..', '..', 'booking_room_details.json');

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

function parseRoom(room) {
  const details = Array.isArray(room.details) ? room.details : [];
  const roomIdLine = details.find((line) => /^\s*\(\d+\)\s*$/.test(String(line)));
  const idMatch = roomIdLine ? String(roomIdLine).match(/\((\d+)\)/) : null;

  return {
    externalRoomId: idMatch ? idMatch[1] : null,
    roomName: typeof room.roomName === 'string' && room.roomName.trim()
      ? room.roomName.trim()
      : null,
    maxGuests: parseDetailInteger(details, /^\s*Maximum guests:\s*(\d+)\s*guests?\s*$/i),
    maxAdults: parseDetailInteger(details, /^\s*Maximum adults:\s*(\d+)\s*adults?\s*$/i),
    maxChildren: parseDetailInteger(details, /^\s*Maximum children:\s*(\d+)\s*child(?:ren)?\s*$/i),
    maxInfants: parseDetailInteger(details, /^\s*Max\.?\s*infants?:\s*(\d+)\s*infants?\s*$/i),
    roomInventory: parseDetailInteger(details, /^\s*Number of this type:\s*(\d+)\s*$/i),
    rawDetails: room,
  };
}

function readAndValidateJson(filePath) {
  const originalText = fs.readFileSync(filePath, 'utf8');
  const payload = JSON.parse(originalText);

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
  const propertyName = title.replace(/\s*[·•|]\s*$/, '').trim();
  if (!propertyName) {
    throw new Error('The extraction JSON is missing a usable pageTitle for the property.');
  }

  const extractedAt = new Date(payload.extractedAt);
  if (!payload.extractedAt || Number.isNaN(extractedAt.getTime())) {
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

async function ingestJson(filePath = DEFAULT_JSON_PATH) {
  const input = readAndValidateJson(filePath);
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    const propertyResult = await client.query(
      'INSERT INTO properties (property_name)\n' +
      'VALUES ($1)\n' +
      'ON CONFLICT (property_name) DO UPDATE\n' +
      '  SET property_name = EXCLUDED.property_name\n' +
      'RETURNING property_id',
      [input.propertyName]
    );
    const propertyId = propertyResult.rows[0].property_id;

    const otaResult = await client.query(
      'INSERT INTO ota_sources (ota_name)\n' +
      'VALUES ($1)\n' +
      'ON CONFLICT (ota_name) DO UPDATE\n' +
      '  SET ota_name = EXCLUDED.ota_name\n' +
      'RETURNING ota_id',
      [input.otaName]
    );
    const otaId = otaResult.rows[0].ota_id;

    const extractionResult = await client.query(
      'INSERT INTO extraction_runs\n' +
      '  (property_id, ota_id, extracted_at, total_rooms_found, raw_payload, payload_hash)\n' +
      'VALUES ($1, $2, $3, $4, $5::jsonb, $6)\n' +
      'ON CONFLICT (property_id, ota_id, payload_hash) DO NOTHING\n' +
      'RETURNING extraction_id',
      [
        propertyId,
        otaId,
        input.extractedAt.toISOString(),
        input.rooms.length,
        JSON.stringify(input.payload),
        input.payloadHash,
      ]
    );

    if (extractionResult.rowCount === 0) {
      const existingResult = await client.query(
        'SELECT extraction_id\n' +
        '  FROM extraction_runs\n' +
        ' WHERE property_id = $1 AND ota_id = $2 AND payload_hash = $3',
        [propertyId, otaId, input.payloadHash]
      );
      const existingExtractionId = existingResult.rows[0].extraction_id;
      for (const room of input.rooms) {
        if (room.externalRoomId === null) continue;
        await client.query(
          'UPDATE ota_rooms\n' +
          '   SET room_name = $3, max_guests = $4, max_adults = $5,\n' +
          '       max_children = $6, max_infants = $7, room_inventory = $8,\n' +
          '       raw_details = $9::jsonb\n' +
          ' WHERE extraction_id = $1 AND external_room_id = $2',
          [
            existingExtractionId,
            room.externalRoomId,
            room.roomName,
            room.maxGuests,
            room.maxAdults,
            room.maxChildren,
            room.maxInfants,
            room.roomInventory,
            JSON.stringify(room.rawDetails),
          ]
        );
      }
      await client.query('COMMIT');
      return {
        duplicate: true,
        extractionId: existingExtractionId,
        propertyName: input.propertyName,
        otaName: input.otaName,
        roomCount: input.rooms.length,
      };
    }

    const extractionId = extractionResult.rows[0].extraction_id;
    for (const room of input.rooms) {
      await client.query(
        'INSERT INTO ota_rooms\n' +
        '  (extraction_id, external_room_id, room_name, max_guests, max_adults,\n' +
        '   max_children, max_infants, room_inventory, raw_details)\n' +
        'VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)',
        [
          extractionId,
          room.externalRoomId,
          room.roomName,
          room.maxGuests,
          room.maxAdults,
          room.maxChildren,
          room.maxInfants,
          room.roomInventory,
          JSON.stringify(room.rawDetails),
        ]
      );
    }

    await client.query('COMMIT');
    return {
      duplicate: false,
      extractionId,
      propertyName: input.propertyName,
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

module.exports = { DEFAULT_JSON_PATH, ingestJson, parseRoom, readAndValidateJson };

