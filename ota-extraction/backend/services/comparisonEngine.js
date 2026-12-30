const crypto = require('node:crypto');

const COMPARABLE_ATTRIBUTES = [
  ['max_guests', 'max_guests'],
  ['max_adults', 'max_adults'],
  ['max_children', 'max_children'],
  ['max_infants', 'max_infants'],
  ['room_inventory', 'room_inventory'],
];

async function latestRooms(client, propertyId) {
  const result = await client.query(
    'WITH latest AS (\n' +
    '  SELECT DISTINCT ON (e.ota_id) e.ota_id, e.extraction_id, s.ota_name\n' +
    '    FROM extraction_runs e\n' +
    '    JOIN ota_sources s ON s.ota_id = e.ota_id\n' +
    '   WHERE e.property_id = $1\n' +
    '   ORDER BY e.ota_id, e.extracted_at DESC, e.extraction_id DESC\n' +
    ')\n' +
    'SELECT r.room_id, r.room_name, r.max_guests, r.max_adults,\n' +
    '       r.max_children, r.max_infants, r.room_inventory,\n' +
    '       l.ota_id, l.ota_name, c.canonical_room_id, c.internal_room_name\n' +
    '  FROM latest l\n' +
    '  JOIN ota_rooms r ON r.extraction_id = l.extraction_id\n' +
    '  LEFT JOIN room_mappings m ON m.room_id = r.room_id\n' +
    '  LEFT JOIN canonical_rooms c ON c.canonical_room_id = m.canonical_room_id\n' +
    ' ORDER BY l.ota_name, r.room_name, r.room_id',
    [propertyId]
  );

  return result.rows;
}

async function ensureBookingCanonicalMappings(client, propertyId) {
  const result = await client.query(
    'WITH latest_booking AS (\n' +
    '  SELECT e.extraction_id\n' +
    '    FROM extraction_runs e\n' +
    '    JOIN ota_sources s ON s.ota_id = e.ota_id\n' +
    '   WHERE e.property_id = $1 AND lower(s.ota_name) = lower($2)\n' +
    '   ORDER BY e.extracted_at DESC, e.extraction_id DESC\n' +
    '   LIMIT 1\n' +
    ')\n' +
    'SELECT r.room_id, r.room_name\n' +
    '  FROM latest_booking l\n' +
    '  JOIN ota_rooms r ON r.extraction_id = l.extraction_id\n' +
    '  LEFT JOIN room_mappings m ON m.room_id = r.room_id\n' +
    ' WHERE m.mapping_id IS NULL AND r.room_name IS NOT NULL',
    [propertyId, 'Booking.com']
  );

  for (const room of result.rows) {
    const canonicalResult = await client.query(
      'INSERT INTO canonical_rooms (property_id, internal_room_name)\n' +
      'VALUES ($1, $2)\n' +
      'ON CONFLICT (property_id, internal_room_name) DO NOTHING\n' +
      'RETURNING canonical_room_id',
      [propertyId, room.room_name]
    );
    let canonicalRoomId = canonicalResult.rows[0]?.canonical_room_id;
    if (!canonicalRoomId) {
      const existing = await client.query(
        'SELECT canonical_room_id FROM canonical_rooms\n' +
        ' WHERE property_id = $1 AND internal_room_name = $2',
        [propertyId, room.room_name]
      );
      canonicalRoomId = existing.rows[0]?.canonical_room_id;
    }
    if (!canonicalRoomId) continue;

    await client.query(
      'INSERT INTO room_mappings (canonical_room_id, room_id, mapping_method, confidence)\n' +
      'VALUES ($1, $2, $3, $4)\n' +
      'ON CONFLICT (room_id) DO NOTHING',
      [canonicalRoomId, room.room_id, 'AUTO', 1]
    );
  }
}

async function saveComparison(client, canonicalRoomId, attributeName, values, status) {
  const result = await client.query(
    'INSERT INTO comparison_results\n' +
    '  (canonical_room_id, attribute_name, compared_values, comparison_status)\n' +
    'VALUES ($1, $2, $3::jsonb, $4)\n' +
    'RETURNING comparison_id',
    [canonicalRoomId, attributeName, JSON.stringify(values), status]
  );
  return result.rows[0].comparison_id;
}

async function addMismatchAlerts(client, propertyId, canonicalRoom, attributeName, values, comparisonId) {
  const pairs = [];
  const entries = Object.entries(values).filter(([, value]) => value != null);

  for (let i = 0; i < entries.length; i += 1) {
    for (let j = i + 1; j < entries.length; j += 1) {
      if (JSON.stringify(entries[i][1]) !== JSON.stringify(entries[j][1])) {
        pairs.push([entries[i], entries[j]]);
      }
    }
  }

  for (const [[firstOta, firstValue], [secondOta, secondValue]] of pairs) {
    const discrepancyKey = crypto
      .createHash('sha256')
      .update(JSON.stringify([
        propertyId,
        canonicalRoom.canonical_room_id,
        attributeName,
        firstOta,
        firstValue,
        secondOta,
        secondValue,
      ]))
      .digest('hex');

    await client.query(
      'INSERT INTO alerts\n' +
      '  (property_id, canonical_room_id, comparison_id, room_name, attribute_name,\n' +
      '   booking_value, other_ota_value, booking_ota_name, other_ota_name,\n' +
      '   mismatch_description, discrepancy_key)\n' +
      'VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8, $9, $10, $11)\n' +
      "ON CONFLICT (discrepancy_key) WHERE status = 'OPEN' DO NOTHING",
      [
        propertyId,
        canonicalRoom.canonical_room_id,
        comparisonId,
        canonicalRoom.internal_room_name,
        attributeName,
        JSON.stringify(firstValue),
        JSON.stringify(secondValue),
        firstOta,
        secondOta,
        firstOta + ' reports ' + JSON.stringify(firstValue) +
          ' while ' + secondOta + ' reports ' + JSON.stringify(secondValue) + '.',
        discrepancyKey,
      ]
    );
  }
}

async function runForProperty(client, propertyId, compareInventory) {
  await ensureBookingCanonicalMappings(client, propertyId);
  const rooms = await latestRooms(client, propertyId);
  const groups = new Map();

  for (const room of rooms) {
    if (!room.canonical_room_id) continue;
    if (!groups.has(String(room.canonical_room_id))) {
      groups.set(String(room.canonical_room_id), {
        canonicalRoomId: room.canonical_room_id,
        internalRoomName: room.internal_room_name,
        rooms: [],
      });
    }
    groups.get(String(room.canonical_room_id)).rooms.push(room);
  }

  let comparisonCount = 0;
  let mismatchCount = 0;
  let needsMappingCount = 0;

  for (const room of rooms) {
    if (room.canonical_room_id || room.ota_name.toLowerCase() === 'booking.com') continue;
    await saveComparison(
      client,
      null,
      'room_mapping',
      { ota: room.ota_name, roomId: room.room_id, roomName: room.room_name },
      'NEEDS_MAPPING'
    );
    needsMappingCount += 1;
  }

  for (const group of groups.values()) {
    const sources = new Map();
    for (const room of group.rooms) sources.set(room.ota_name, room);

    const canonicalRoom = {
      canonical_room_id: group.canonicalRoomId,
      internal_room_name: group.internalRoomName,
    };

    for (const [attributeName, fieldName] of COMPARABLE_ATTRIBUTES) {
      const values = {};
      for (const [otaName, room] of sources) values[otaName] = room[fieldName];

      let status;
      if (attributeName === 'room_inventory' && !compareInventory) {
        status = 'NOT_COMPARABLE';
      } else if (sources.size < 2) {
        status = 'PENDING';
      } else if (Object.values(values).some((value) => value == null)) {
        status = 'NOT_COMPARABLE';
      } else {
        const uniqueValues = new Set(Object.values(values).map((value) => JSON.stringify(value)));
        status = uniqueValues.size === 1 ? 'MATCH' : 'MISMATCH';
      }

      const comparisonId = await saveComparison(
        client,
        group.canonicalRoomId,
        attributeName,
        values,
        status
      );
      comparisonCount += 1;

      if (status === 'MISMATCH') {
        mismatchCount += 1;
        await addMismatchAlerts(client, propertyId, canonicalRoom, attributeName, values, comparisonId);
      }
    }
  }

  return { comparisonCount, mismatchCount, needsMappingCount };
}

async function runComparisons(pool, options = {}) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const properties = await client.query('SELECT property_id FROM properties ORDER BY property_id');
    const totals = { comparisonCount: 0, mismatchCount: 0, needsMappingCount: 0 };
    for (const property of properties.rows) {
      const result = await runForProperty(
        client,
        property.property_id,
        options.compareInventory === true
      );
      totals.comparisonCount += result.comparisonCount;
      totals.mismatchCount += result.mismatchCount;
      totals.needsMappingCount += result.needsMappingCount;
    }
    await client.query('COMMIT');
    return totals;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

module.exports = { runComparisons };
