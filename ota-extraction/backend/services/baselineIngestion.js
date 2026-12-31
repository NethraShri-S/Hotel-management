const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const pool = require('../../database/connection');

const EXTRACTIONS_DIR = path.resolve(__dirname, '..', '..', 'data', 'extractions');

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function stableHash(value) {
  const stringify = (v) => {
    if (Array.isArray(v)) return '[' + v.map(stringify).join(',') + ']';
    if (v && typeof v === 'object') {
      return '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + stringify(v[k])).join(',') + '}';
    }
    return JSON.stringify(v);
  };
  return crypto.createHash('sha256').update(stringify(value)).digest('hex');
}

function sanitizeUrl(url) {
  if (!url || typeof url !== 'string') return null;
  try {
    const u = new URL(url);
    u.searchParams.delete('ses');
    u.searchParams.delete('token');
    return u.toString();
  } catch {
    return String(url).replace(/ses=[^&]+/gi, 'ses=[REDACTED]');
  }
}

async function upsertPropertyAndOta(client, propertyName, externalPropertyId, otaName) {
  const propRes = await client.query(
    `INSERT INTO properties (property_name, external_property_code)
     VALUES ($1, $2)
     ON CONFLICT (property_name) DO UPDATE SET
       external_property_code = COALESCE(EXCLUDED.external_property_code, properties.external_property_code)
     RETURNING property_id`,
    [propertyName, externalPropertyId || null]
  );
  const otaRes = await client.query(
    `INSERT INTO ota_sources (ota_name)
     VALUES ($1)
     ON CONFLICT (ota_name) DO UPDATE SET ota_name = EXCLUDED.ota_name
     RETURNING ota_id`,
    [otaName]
  );
  return {
    propertyId: propRes.rows[0].property_id,
    otaId: otaRes.rows[0].ota_id,
  };
}

async function insertRawOtaData(client, {
  extractionId, propertyId, otaId, datasetType, sectionName, sourceUrl, rawJson, extractedAt,
}) {
  const payloadHash = stableHash(rawJson);
  const res = await client.query(
    `INSERT INTO raw_ota_data
       (extraction_id, property_id, ota_id, dataset_type, section_name, source_url, raw_json, payload_hash, extracted_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9)
     ON CONFLICT (property_id, ota_id, dataset_type, section_name, payload_hash) DO UPDATE SET
       extraction_id = EXCLUDED.extraction_id,
       extracted_at = EXCLUDED.extracted_at
     RETURNING raw_id`,
    [
      extractionId,
      propertyId,
      otaId,
      datasetType,
      sectionName,
      sanitizeUrl(sourceUrl),
      JSON.stringify(rawJson),
      payloadHash,
      extractedAt,
    ]
  );
  return res.rows[0].raw_id;
}

/**
 * Ingest Dataset 1: PROPERTY_DATA (Booking.com Extranet backend sections)
 * Strictly separate from View Your Descriptions (PUBLIC_DESCRIPTIONS).
 */
async function ingestPropertyData(payload, options = {}) {
  const propertyName = String(payload.propertyName || payload.generalInfo?.propertyName || 'Miami River Inn')
    .replace(/\s*[·•|]\s*$/, '')
    .trim();
  const otaName = payload.ota || 'Booking.com';
  const extractedAt = payload.extractedAt || new Date().toISOString();
  const extPropId = payload.externalPropertyId || payload.generalInfo?.propertyId || null;
  const triggerType = options.triggerType || 'MANUAL';

  // Save JSON file per PDF p.3 & p.9
  ensureDir(EXTRACTIONS_DIR);
  const jsonFilePath = options.jsonFilePath || path.join(EXTRACTIONS_DIR, 'booking_property_data.json');
  fs.writeFileSync(jsonFilePath, JSON.stringify(payload, null, 2), 'utf8');

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { propertyId, otaId } = await upsertPropertyAndOta(client, propertyName, extPropId, otaName);

    const runHash = stableHash({ dataset: 'PROPERTY_DATA', extractedAt, rooms: payload.rooms?.length || 0, sections: Object.keys(payload.sections || {}) });
    const runRes = await client.query(
      `INSERT INTO extraction_runs
         (property_id, ota_id, extracted_at, extraction_status, trigger_type, dataset_type, section_name,
          total_rooms_found, raw_payload, payload_hash, duration_ms, source_url)
       VALUES ($1, $2, $3, 'SUCCESS', $4, 'PROPERTY_DATA', 'all_property_sections', $5, $6::jsonb, $7, $8, $9)
       RETURNING extraction_id`,
      [
        propertyId,
        otaId,
        extractedAt,
        triggerType,
        (payload.rooms || []).length,
        JSON.stringify(payload),
        runHash,
        options.durationMs || null,
        sanitizeUrl(payload.sourceUrl || null),
      ]
    );
    const extractionId = runRes.rows[0].extraction_id;

    // 1. Store each section's raw JSONB inside raw_ota_data
    const sectionRawIds = {};
    const sections = payload.sections || {};
    for (const [sectionName, sectionData] of Object.entries(sections)) {
      sectionRawIds[sectionName] = await insertRawOtaData(client, {
        extractionId,
        propertyId,
        otaId,
        datasetType: 'PROPERTY_DATA',
        sectionName,
        sourceUrl: sectionData?.sourceUrl || payload.sourceUrl,
        rawJson: sectionData,
        extractedAt,
      });
    }

    // 2. Store General Info & Property Status
    const gi = payload.generalInfo || {};
    await client.query(
      `INSERT INTO property_profiles
         (extraction_id, raw_data_id, property_id, ota_id, external_property_id, property_name,
          address, city, country, postal_code, property_type, star_rating, phone, email, website,
          property_status, contact_details, raw_details, extracted_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17::jsonb, $18::jsonb, $19)`,
      [
        extractionId,
        sectionRawIds.general_info || null,
        propertyId,
        otaId,
        extPropId,
        gi.propertyName || propertyName,
        gi.address || null,
        gi.city || null,
        gi.country || null,
        gi.postalCode || null,
        gi.propertyType || null,
        gi.starRating || null,
        gi.phone || null,
        gi.email || null,
        gi.website || null,
        gi.propertyStatus || null,
        JSON.stringify(gi.contactDetails || {}),
        JSON.stringify(gi),
        extractedAt,
      ]
    );

    // 3. Store Room Details (with room size & bed types)
    const roomIdMap = new Map();
    for (const room of payload.rooms || []) {
      const rRes = await client.query(
        `INSERT INTO ota_rooms
           (extraction_id, external_room_id, room_name, max_guests, max_adults, max_children,
            max_infants, room_inventory, room_size_value, room_size_unit, room_size_text,
            bed_types, missing_photo_notice, extra_attributes, raw_details)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, $13, $14::jsonb, $15::jsonb)
         ON CONFLICT (extraction_id, external_room_id) DO UPDATE SET
           room_name = EXCLUDED.room_name,
           max_guests = EXCLUDED.max_guests,
           max_adults = EXCLUDED.max_adults,
           max_children = EXCLUDED.max_children,
           max_infants = EXCLUDED.max_infants,
           room_inventory = EXCLUDED.room_inventory,
           room_size_value = EXCLUDED.room_size_value,
           room_size_unit = EXCLUDED.room_size_unit,
           room_size_text = EXCLUDED.room_size_text,
           bed_types = EXCLUDED.bed_types,
           raw_details = EXCLUDED.raw_details
         RETURNING room_id`,
        [
          extractionId,
          room.externalRoomId || null,
          room.roomName,
          room.maxGuests ?? null,
          room.maxAdults ?? null,
          room.maxChildren ?? null,
          room.maxInfants ?? null,
          room.roomInventory ?? null,
          room.roomSizeValue ?? null,
          room.roomSizeUnit || null,
          room.roomSizeText || null,
          JSON.stringify(room.bedTypes || []),
          Boolean(room.missingPhotoNotice),
          JSON.stringify(room.extraAttributes || {}),
          JSON.stringify(room.rawDetails || room),
        ]
      );
      if (room.externalRoomId) roomIdMap.set(String(room.externalRoomId), rRes.rows[0].room_id);
      if (room.roomName) roomIdMap.set(room.roomName.toLowerCase(), rRes.rows[0].room_id);
    }

    // 4. Store Room Amenities
    let amenitiesInserted = 0;
    for (const am of payload.roomAmenities || []) {
      const linkedRoomId = (am.externalRoomId && roomIdMap.get(String(am.externalRoomId)))
        || (am.roomName && roomIdMap.get(am.roomName.toLowerCase()))
        || null;
      await client.query(
        `INSERT INTO room_amenities
           (extraction_id, raw_data_id, room_id, property_id, ota_id, external_room_id,
            room_name, category, amenity_name, available, raw_text)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        [
          extractionId,
          sectionRawIds.room_amenities || null,
          linkedRoomId,
          propertyId,
          otaId,
          am.externalRoomId || null,
          am.roomName || null,
          am.category || 'General',
          am.amenityName,
          typeof am.available === 'boolean' ? am.available : true,
          am.rawText || am.amenityName,
        ]
      );
      amenitiesInserted += 1;
    }

    // 5. Store Property Facilities & Services
    let facilitiesInserted = 0;
    for (const fac of payload.facilities || []) {
      await client.query(
        `INSERT INTO property_facilities
           (extraction_id, raw_data_id, property_id, ota_id, category, facility_name, available, details, raw_json)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)`,
        [
          extractionId,
          sectionRawIds.facilities_services || null,
          propertyId,
          otaId,
          fac.category || 'General',
          fac.facilityName,
          typeof fac.available === 'boolean' ? fac.available : null,
          fac.details || null,
          JSON.stringify(fac),
        ]
      );
      facilitiesInserted += 1;
    }

    // 6. Store Property & Reservation Policies
    let policiesInserted = 0;
    for (const pol of payload.policies || []) {
      await client.query(
        `INSERT INTO property_policies
           (extraction_id, raw_data_id, property_id, ota_id, policy_scope, policy_category, policy_name, policy_value, raw_json)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)`,
        [
          extractionId,
          pol.policyScope === 'RESERVATION'
            ? (sectionRawIds.reservation_policies || null)
            : (sectionRawIds.property_policies || null),
          propertyId,
          otaId,
          pol.policyScope === 'RESERVATION' ? 'RESERVATION' : 'PROPERTY',
          pol.policyCategory || 'other',
          pol.policyName,
          pol.policyValue || null,
          JSON.stringify(pol),
        ]
      );
      policiesInserted += 1;
    }

    // 7. Seed proposed reference_data baseline rows (unapproved until reviewed, per PDF p.3)
    let referenceRows = 0;
    const upsertRef = async (scope, key, attr, value) => {
      if (value === null || value === undefined || value === '') return;
      await client.query(
        `INSERT INTO reference_data
           (property_id, dataset_type, entity_scope, entity_key, attribute_name, reference_value,
            source_ota, source_extraction_id, version, approved)
         VALUES ($1, 'PROPERTY_DATA', $2, $3, $4, $5::jsonb, $6, $7, 1, FALSE)
         ON CONFLICT (property_id, dataset_type, entity_scope, entity_key, attribute_name, version)
         DO NOTHING`,
        [propertyId, scope, key, attr, JSON.stringify(value), otaName, extractionId]
      );
      referenceRows += 1;
    };

    for (const [k, v] of Object.entries(gi)) {
      if (k === 'contactDetails' || k === 'rawLines' || k === 'sourceUrl') continue;
      await upsertRef('PROPERTY', extPropId || propertyName, k, v);
    }
    for (const room of payload.rooms || []) {
      const rKey = room.externalRoomId || room.roomName;
      for (const [k, v] of Object.entries({
        room_name: room.roomName,
        max_guests: room.maxGuests,
        max_adults: room.maxAdults,
        max_children: room.maxChildren,
        max_infants: room.maxInfants,
        room_inventory: room.roomInventory,
        room_size_text: room.roomSizeText,
        bed_types: room.bedTypes?.length ? room.bedTypes : null,
      })) {
        await upsertRef('ROOM', String(rKey), k, v);
      }
    }

    await client.query('COMMIT');
    return {
      datasetType: 'PROPERTY_DATA',
      extractionId,
      jsonFilePath,
      roomsInserted: (payload.rooms || []).length,
      amenitiesInserted,
      facilitiesInserted,
      policiesInserted,
      referenceRows,
    };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Ingest Dataset 2: PUBLIC_DESCRIPTIONS (View Your Descriptions — strictly separate!)
 */
async function ingestPublicDescriptions(payload, options = {}) {
  const propertyName = String(payload.propertyName || 'Miami River Inn')
    .replace(/\s*[·•|]\s*$/, '')
    .trim();
  const otaName = payload.ota || 'Booking.com';
  const extractedAt = payload.extractedAt || new Date().toISOString();
  const extPropId = payload.externalPropertyId || null;
  const triggerType = options.triggerType || 'MANUAL';

  ensureDir(EXTRACTIONS_DIR);
  const jsonFilePath = options.jsonFilePath || path.join(EXTRACTIONS_DIR, 'booking_public_descriptions.json');
  fs.writeFileSync(jsonFilePath, JSON.stringify(payload, null, 2), 'utf8');

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { propertyId, otaId } = await upsertPropertyAndOta(client, propertyName, extPropId, otaName);

    const runHash = stableHash({ dataset: 'PUBLIC_DESCRIPTIONS', extractedAt, descriptions: payload.descriptions || payload.propertyDescription });
    const runRes = await client.query(
      `INSERT INTO extraction_runs
         (property_id, ota_id, extracted_at, extraction_status, trigger_type, dataset_type, section_name,
          total_rooms_found, raw_payload, payload_hash, duration_ms, source_url)
       VALUES ($1, $2, $3, 'SUCCESS', $4, 'PUBLIC_DESCRIPTIONS', 'view_your_descriptions', $5, $6::jsonb, $7, $8, $9)
       RETURNING extraction_id`,
      [
        propertyId,
        otaId,
        extractedAt,
        triggerType,
        (payload.roomDescriptions || []).length,
        JSON.stringify(payload),
        runHash,
        options.durationMs || null,
        sanitizeUrl(payload.sourceUrl || null),
      ]
    );
    const extractionId = runRes.rows[0].extraction_id;

    const rawId = await insertRawOtaData(client, {
      extractionId,
      propertyId,
      otaId,
      datasetType: 'PUBLIC_DESCRIPTIONS',
      sectionName: 'view_your_descriptions',
      sourceUrl: payload.sourceUrl,
      rawJson: payload,
      extractedAt,
    });

    let inserted = 0;

    // Property descriptions
    const propDescs = Array.isArray(payload.propertyDescriptions)
      ? payload.propertyDescriptions
      : (payload.propertyDescription ? [{ language: payload.language || 'en', title: 'Property Description', text: payload.propertyDescription }] : []);

    for (const pd of propDescs) {
      if (!pd.text || !pd.text.trim()) continue;
      await client.query(
        `INSERT INTO ota_public_descriptions
           (extraction_id, raw_data_id, property_id, ota_id, description_scope, language,
            description_title, description_text, source_section, raw_json, extracted_at)
         VALUES ($1, $2, $3, $4, 'PROPERTY', $5, $6, $7, 'View Your Descriptions', $8::jsonb, $9)`,
        [
          extractionId,
          rawId,
          propertyId,
          otaId,
          pd.language || 'en',
          pd.title || 'Property Description',
          pd.text.trim(),
          JSON.stringify(pd),
          extractedAt,
        ]
      );
      inserted += 1;
    }

    // Room descriptions
    for (const rd of payload.roomDescriptions || []) {
      if (!rd.text || !rd.text.trim()) continue;
      await client.query(
        `INSERT INTO ota_public_descriptions
           (extraction_id, raw_data_id, property_id, ota_id, description_scope, external_room_id,
            room_name, language, description_title, description_text, source_section, raw_json, extracted_at)
         VALUES ($1, $2, $3, $4, 'ROOM', $5, $6, $7, $8, $9, 'View Your Descriptions', $10::jsonb, $11)`,
        [
          extractionId,
          rawId,
          propertyId,
          otaId,
          rd.externalRoomId || null,
          rd.roomName || null,
          rd.language || 'en',
          rd.title || rd.roomName || 'Room Description',
          rd.text.trim(),
          JSON.stringify(rd),
          extractedAt,
        ]
      );
      inserted += 1;
    }

    await client.query('COMMIT');
    return {
      datasetType: 'PUBLIC_DESCRIPTIONS',
      extractionId,
      jsonFilePath,
      descriptionsInserted: inserted,
    };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

module.exports = {
  EXTRACTIONS_DIR,
  ingestPropertyData,
  ingestPublicDescriptions,
  sanitizeUrl,
};
