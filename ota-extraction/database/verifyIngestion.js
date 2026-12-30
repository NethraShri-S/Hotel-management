const fs = require('node:fs');
const path = require('node:path');
const pool = require('./connection');

async function main() {
  const payloadPath = path.resolve(__dirname, '..', 'booking_room_details.json');
  const payload = JSON.parse(fs.readFileSync(payloadPath, 'utf8'));
  const propertyName = String(payload.pageTitle || '').replace(/\s*[·•|]\s*$/, '').trim();

  const result = await pool.query(
    'SELECT p.property_name, s.ota_name, e.extraction_id,\n' +
    '       e.total_rooms_found,\n' +
    "       jsonb_typeof(e.raw_payload) AS raw_payload_type,\n" +
    "       jsonb_array_length(e.raw_payload->'rooms') AS payload_room_count,\n" +
    '       e.raw_payload = $1::jsonb AS payload_matches_source,\n' +
    '       COUNT(r.room_id)::integer AS structured_room_count,\n' +
    '       COUNT(r.external_room_id)::integer AS rooms_with_external_id,\n' +
    '       COUNT(r.max_guests)::integer AS rooms_with_max_guests,\n' +
    '       COUNT(r.max_adults)::integer AS rooms_with_max_adults,\n' +
    '       COUNT(r.max_children)::integer AS rooms_with_max_children,\n' +
    '       COUNT(r.max_infants)::integer AS rooms_with_max_infants,\n' +
    '       COUNT(r.room_inventory)::integer AS rooms_with_inventory\n' +
    '  FROM extraction_runs e\n' +
    '  JOIN properties p ON p.property_id = e.property_id\n' +
    '  JOIN ota_sources s ON s.ota_id = e.ota_id\n' +
    '  LEFT JOIN ota_rooms r ON r.extraction_id = e.extraction_id\n' +
    ' WHERE p.property_name = $2 AND s.ota_name = $3\n' +
    '   AND e.raw_payload = $1::jsonb\n' +
    ' GROUP BY p.property_name, s.ota_name, e.extraction_id, e.total_rooms_found, e.raw_payload',
    [JSON.stringify(payload), propertyName, payload.ota]
  );

  if (result.rowCount !== 1) {
    throw new Error('Expected exactly one extraction run for the source payload.');
  }

  const summary = result.rows[0];
  const roomRows = await pool.query(
    'SELECT external_room_id, room_name, max_guests, max_adults, max_children,\n' +
    '       max_infants, room_inventory\n' +
    '  FROM ota_rooms WHERE extraction_id = $1 ORDER BY room_name',
    [summary.extraction_id]
  );

  console.log('Stored extraction verification:', summary);
  console.log('Stored room records:', roomRows.rows);

  if (
    summary.payload_matches_source !== true ||
    summary.raw_payload_type !== 'object' ||
    Number(summary.total_rooms_found) !== payload.rooms.length ||
    Number(summary.payload_room_count) !== payload.rooms.length ||
    Number(summary.structured_room_count) !== payload.rooms.length
  ) {
    throw new Error('Stored extraction verification did not match the source JSON.');
  }

  console.log('Verification passed: all source rooms and full JSONB payload are present.');
}

main().catch((error) => {
  console.error('Ingestion verification failed:', error.message);
  process.exitCode = 1;
}).finally(() => pool.end());
