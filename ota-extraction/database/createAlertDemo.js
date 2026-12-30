const crypto = require('node:crypto');
const pool = require('./connection');

const PROPERTY_NAME = 'Miami River Inn';
const DEMO_OTA_NAME = 'Demo OTA (local test)';
const DEMO_TIMESTAMP = '2026-12-30T00:00:00.000Z';

async function main() {
  const payload = {
    ota: DEMO_OTA_NAME,
    pageTitle: PROPERTY_NAME,
    extractedAt: DEMO_TIMESTAMP,
    totalRoomsFound: 1,
    demoOnly: true,
    rooms: [{
      roomName: 'Small Room Shared Bathroom (local test)',
      details: [
        '(demo-room-1)',
        'Maximum guests: 1 guest',
        'Maximum adults: 2 adults',
        'Maximum children: 1 child',
        'Max. infants: 1 infant',
        'Number of this type: 18',
      ],
    }],
  };
  const payloadHash = crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex');
  const client = await pool.connect();

  try {
    await client.query('BEGIN');
    const property = await client.query(
      'SELECT property_id FROM properties WHERE property_name = $1',
      [PROPERTY_NAME]
    );
    if (property.rowCount === 0) throw new Error('The Booking.com property was not found.');
    const propertyId = property.rows[0].property_id;

    const bookingRoom = await client.query(
      'SELECT c.canonical_room_id, r.max_guests, r.max_adults, r.max_children,\n' +
      '       r.max_infants, r.room_inventory\n' +
      '  FROM canonical_rooms c\n' +
      '  JOIN room_mappings m ON m.canonical_room_id = c.canonical_room_id\n' +
      '  JOIN ota_rooms r ON r.room_id = m.room_id\n' +
      '  JOIN extraction_runs e ON e.extraction_id = r.extraction_id\n' +
      '  JOIN ota_sources s ON s.ota_id = e.ota_id\n' +
      ' WHERE c.property_id = $1 AND c.internal_room_name = $2\n' +
      '   AND s.ota_name = $3\n' +
      ' ORDER BY e.extracted_at DESC, e.extraction_id DESC\n' +
      ' LIMIT 1',
      [propertyId, 'Small Room Shared Bathroom', 'Booking.com']
    );
    if (bookingRoom.rowCount === 0) {
      throw new Error('Run a comparison once to create the Booking.com room identity first.');
    }

    const ota = await client.query(
      'INSERT INTO ota_sources (ota_name) VALUES ($1)\n' +
      'ON CONFLICT (ota_name) DO UPDATE SET ota_name = EXCLUDED.ota_name\n' +
      'RETURNING ota_id',
      [DEMO_OTA_NAME]
    );
    const otaId = ota.rows[0].ota_id;
    const extraction = await client.query(
      'INSERT INTO extraction_runs\n' +
      '  (property_id, ota_id, extracted_at, total_rooms_found, raw_payload, payload_hash)\n' +
      'VALUES ($1, $2, $3, 1, $4::jsonb, $5)\n' +
      'ON CONFLICT (property_id, ota_id, payload_hash) DO NOTHING\n' +
      'RETURNING extraction_id',
      [propertyId, otaId, DEMO_TIMESTAMP, JSON.stringify(payload), payloadHash]
    );
    let extractionId = extraction.rows[0]?.extraction_id;
    if (!extractionId) {
      const existing = await client.query(
        'SELECT extraction_id FROM extraction_runs\n' +
        ' WHERE property_id = $1 AND ota_id = $2 AND payload_hash = $3',
        [propertyId, otaId, payloadHash]
      );
      extractionId = existing.rows[0].extraction_id;
    }

    const room = await client.query(
      'INSERT INTO ota_rooms\n' +
      '  (extraction_id, external_room_id, room_name, max_guests, max_adults,\n' +
      '   max_children, max_infants, room_inventory, raw_details)\n' +
      'VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)\n' +
      'ON CONFLICT (extraction_id, external_room_id) DO UPDATE SET\n' +
      '  room_name = EXCLUDED.room_name, max_guests = EXCLUDED.max_guests,\n' +
      '  max_adults = EXCLUDED.max_adults, max_children = EXCLUDED.max_children,\n' +
      '  max_infants = EXCLUDED.max_infants, room_inventory = EXCLUDED.room_inventory,\n' +
      '  raw_details = EXCLUDED.raw_details\n' +
      'RETURNING room_id',
      [
        extractionId,
        'demo-room-1',
        payload.rooms[0].roomName,
        1,
        bookingRoom.rows[0].max_adults,
        bookingRoom.rows[0].max_children,
        bookingRoom.rows[0].max_infants,
        bookingRoom.rows[0].room_inventory,
        JSON.stringify(payload.rooms[0]),
      ]
    );

    await client.query(
      'INSERT INTO room_mappings (canonical_room_id, room_id, mapping_method, confidence)\n' +
      'VALUES ($1, $2, $3, $4)\n' +
      'ON CONFLICT (room_id) DO UPDATE SET\n' +
      '  canonical_room_id = EXCLUDED.canonical_room_id,\n' +
      '  mapping_method = EXCLUDED.mapping_method, confidence = EXCLUDED.confidence',
      [bookingRoom.rows[0].canonical_room_id, room.rows[0].room_id, 'MANUAL', 1]
    );

    await client.query('COMMIT');
    console.log('Added an explicitly labeled local demo OTA room.');
    console.log('Booking.com maximum guests:', bookingRoom.rows[0].max_guests);
    console.log('Demo maximum guests:', 1);
    console.log('The Booking.com extraction and OTA listing were not changed.');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

main().catch((error) => {
  console.error('Could not create alert demo data:', error.message);
  process.exitCode = 1;
}).finally(() => pool.end());
