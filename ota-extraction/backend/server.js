const path = require('node:path');
const express = require('express');
const pool = require('../database/connection');
const { runComparisons } = require('./services/comparisonEngine');
const { suggestMapping } = require('./services/roomMapping');

const app = express();
const dashboardPath = path.resolve(__dirname, '..', 'dashboard');
app.use(express.json({ limit: '1mb' }));
app.use(express.static(dashboardPath));

function asyncRoute(handler) {
  return (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
}

app.get('/api/health', asyncRoute(async (_req, res) => {
  await pool.query('SELECT 1');
  res.json({ status: 'ok', database: process.env.DB_NAME || 'ota_sync' });
}));

app.get('/api/dashboard/summary', asyncRoute(async (_req, res) => {
  const result = await pool.query(
    'WITH latest_comparisons AS (\n' +
    '  SELECT DISTINCT ON (canonical_room_id, attribute_name) comparison_status\n' +
    '    FROM comparison_results\n' +
    '   ORDER BY canonical_room_id, attribute_name, compared_at DESC, comparison_id DESC\n' +
    '), latest_extractions AS (\n' +
    '  SELECT DISTINCT ON (e.property_id, e.ota_id) e.property_id, e.extraction_id\n' +
    '    FROM extraction_runs e\n' +
    '   ORDER BY e.property_id, e.ota_id, e.extracted_at DESC, e.extraction_id DESC\n' +
    '), latest_rooms AS (\n' +
    '  SELECT COUNT(r.room_id)::integer AS total_room_types\n' +
    '    FROM latest_extractions le JOIN ota_rooms r ON r.extraction_id = le.extraction_id\n' +
    ')\n' +
    'SELECT (SELECT COUNT(*)::integer FROM properties) AS total_properties,\n' +
    '       (SELECT COUNT(*)::integer FROM ota_sources) AS connected_otas,\n' +
    '       (SELECT total_room_types FROM latest_rooms) AS total_room_types,\n' +
    '       (SELECT COUNT(*)::integer FROM latest_comparisons WHERE comparison_status = $1) AS matched_attributes,\n' +
    '       (SELECT COUNT(*)::integer FROM latest_comparisons WHERE comparison_status = $2) AS mismatches,\n' +
    '       (SELECT COUNT(*)::integer FROM alerts WHERE status = $3) AS open_alerts,\n' +
    '       (SELECT COUNT(*)::integer FROM latest_comparisons WHERE comparison_status = $4) AS pending_comparisons',
    ['MATCH', 'MISMATCH', 'OPEN', 'PENDING']
  );
  res.json(result.rows[0]);
}));

app.get('/api/rooms', asyncRoute(async (_req, res) => {
  const roomsResult = await pool.query(
    'WITH latest AS (\n' +
    '  SELECT DISTINCT ON (e.property_id, e.ota_id) e.property_id, e.ota_id, e.extraction_id, s.ota_name\n' +
    '    FROM extraction_runs e JOIN ota_sources s ON s.ota_id = e.ota_id\n' +
    '   ORDER BY e.property_id, e.ota_id, e.extracted_at DESC, e.extraction_id DESC\n' +
    ')\n' +
    'SELECT r.room_id, r.extraction_id, r.external_room_id, r.room_name,\n' +
    '       r.max_guests, r.max_adults, r.max_children, r.max_infants, r.room_inventory,\n' +
    '       l.property_id, p.property_name, l.ota_id, l.ota_name,\n' +
    '       c.canonical_room_id, c.internal_room_name, m.mapping_method, m.confidence\n' +
    '  FROM latest l JOIN properties p ON p.property_id = l.property_id\n' +
    '  JOIN ota_rooms r ON r.extraction_id = l.extraction_id\n' +
    '  LEFT JOIN room_mappings m ON m.room_id = r.room_id\n' +
    '  LEFT JOIN canonical_rooms c ON c.canonical_room_id = m.canonical_room_id\n' +
    ' ORDER BY p.property_name, l.ota_name, r.room_name'
  );
  const canonicalResult = await pool.query(
    'SELECT c.canonical_room_id, c.property_id, c.internal_room_name,\n' +
    '       MAX(r.max_guests) AS max_guests, MAX(r.max_adults) AS max_adults,\n' +
    '       MAX(r.max_children) AS max_children, MAX(r.max_infants) AS max_infants\n' +
    '  FROM canonical_rooms c\n' +
    '  LEFT JOIN room_mappings m ON m.canonical_room_id = c.canonical_room_id\n' +
    '  LEFT JOIN ota_rooms r ON r.room_id = m.room_id\n' +
    ' GROUP BY c.canonical_room_id, c.property_id, c.internal_room_name\n' +
    ' ORDER BY c.property_id, c.internal_room_name'
  );
  const canonicalRooms = canonicalResult.rows;
  const rooms = roomsResult.rows.map((room) => ({
    ...room,
    mappingSuggestion: room.canonical_room_id ? null : suggestMapping(room, canonicalRooms),
  }));
  res.json({ rooms, canonicalRooms });
}));

app.get('/api/extractions', asyncRoute(async (_req, res) => {
  const result = await pool.query(
    'SELECT DISTINCT ON (e.property_id, e.ota_id) e.extraction_id, p.property_id, p.property_name,\n' +
    '       s.ota_id, s.ota_name, e.extracted_at, e.total_rooms_found\n' +
    '  FROM extraction_runs e JOIN properties p ON p.property_id = e.property_id\n' +
    '  JOIN ota_sources s ON s.ota_id = e.ota_id\n' +
    ' ORDER BY e.property_id, e.ota_id, e.extracted_at DESC, e.extraction_id DESC'
  );
  res.json(result.rows);
}));

app.get('/api/comparisons', asyncRoute(async (_req, res) => {
  const result = await pool.query(
    'SELECT latest.comparison_id, latest.canonical_room_id,\n' +
    '       c.internal_room_name AS room_name, latest.attribute_name,\n' +
    '       latest.compared_values, latest.comparison_status, latest.compared_at\n' +
    '  FROM (SELECT DISTINCT ON (canonical_room_id, attribute_name) *\n' +
    '          FROM comparison_results\n' +
    '         ORDER BY canonical_room_id, attribute_name, compared_at DESC, comparison_id DESC) latest\n' +
    '  LEFT JOIN canonical_rooms c ON c.canonical_room_id = latest.canonical_room_id\n' +
    ' ORDER BY room_name NULLS LAST, latest.attribute_name'
  );
  res.json(result.rows);
}));

app.get('/api/alerts', asyncRoute(async (_req, res) => {
  const result = await pool.query(
    'SELECT a.alert_id, a.property_id, p.property_name, a.canonical_room_id,\n' +
    '       a.room_name, a.attribute_name, a.booking_value, a.other_ota_value,\n' +
    '       a.booking_ota_name, a.other_ota_name, a.mismatch_description,\n' +
    '       a.detected_at, a.status\n' +
    '  FROM alerts a JOIN properties p ON p.property_id = a.property_id\n' +
    ' ORDER BY CASE WHEN a.status = $1 THEN 0 ELSE 1 END, a.detected_at DESC',
    ['OPEN']
  );
  res.json(result.rows);
}));

app.patch('/api/alerts/:id', asyncRoute(async (req, res) => {
  const alertId = Number(req.params.id);
  const status = req.body?.status;
  if (!Number.isSafeInteger(alertId) || alertId <= 0) {
    return res.status(400).json({ error: 'Alert id must be a positive integer.' });
  }
  if (!['OPEN', 'RESOLVED'].includes(status)) {
    return res.status(400).json({ error: 'Status must be OPEN or RESOLVED.' });
  }
  const result = await pool.query(
    'UPDATE alerts SET status = $2,\n' +
    '       resolved_at = CASE WHEN $2 = $3 THEN COALESCE(resolved_at, NOW()) ELSE NULL END\n' +
    ' WHERE alert_id = $1 RETURNING alert_id, status, resolved_at',
    [alertId, status, 'RESOLVED']
  );
  if (result.rowCount === 0) return res.status(404).json({ error: 'Alert not found.' });
  res.json(result.rows[0]);
}));

app.post('/api/rooms/map', asyncRoute(async (req, res) => {
  const roomId = Number(req.body?.roomId);
  const canonicalRoomId = req.body?.canonicalRoomId == null ? null : Number(req.body.canonicalRoomId);
  const internalRoomName = typeof req.body?.internalRoomName === 'string'
    ? req.body.internalRoomName.trim()
    : '';
  if (!Number.isSafeInteger(roomId) || roomId <= 0) {
    return res.status(400).json({ error: 'roomId must be a positive integer.' });
  }
  if (canonicalRoomId != null && (!Number.isSafeInteger(canonicalRoomId) || canonicalRoomId <= 0)) {
    return res.status(400).json({ error: 'canonicalRoomId must be a positive integer.' });
  }
  if (canonicalRoomId == null && !internalRoomName) {
    return res.status(400).json({ error: 'Choose or enter an internal room name.' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const source = await client.query(
      'SELECT e.property_id FROM ota_rooms r JOIN extraction_runs e ON e.extraction_id = r.extraction_id\n' +
      ' WHERE r.room_id = $1', [roomId]
    );
    if (source.rowCount === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Room not found.' });
    }
    const propertyId = source.rows[0].property_id;
    let targetId = canonicalRoomId;
    if (targetId != null) {
      const target = await client.query(
        'SELECT 1 FROM canonical_rooms WHERE canonical_room_id = $1 AND property_id = $2',
        [targetId, propertyId]
      );
      if (target.rowCount === 0) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Canonical room must belong to the same property.' });
      }
    } else {
      const target = await client.query(
        'INSERT INTO canonical_rooms (property_id, internal_room_name) VALUES ($1, $2)\n' +
        'ON CONFLICT (property_id, internal_room_name) DO UPDATE\n' +
        ' SET internal_room_name = EXCLUDED.internal_room_name RETURNING canonical_room_id',
        [propertyId, internalRoomName]
      );
      targetId = target.rows[0].canonical_room_id;
    }
    const mapping = await client.query(
      'INSERT INTO room_mappings (canonical_room_id, room_id, mapping_method, confidence)\n' +
      'VALUES ($1, $2, $3, $4)\n' +
      'ON CONFLICT (room_id) DO UPDATE SET canonical_room_id = EXCLUDED.canonical_room_id,\n' +
      ' mapping_method = EXCLUDED.mapping_method, confidence = EXCLUDED.confidence\n' +
      'RETURNING mapping_id, canonical_room_id, room_id, mapping_method, confidence',
      [targetId, roomId, 'MANUAL', 1]
    );
    await client.query('COMMIT');
    res.json(mapping.rows[0]);
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}));

app.post('/api/comparisons/run', asyncRoute(async (req, res) => {
  if (req.body?.compareInventory != null && typeof req.body.compareInventory !== 'boolean') {
    return res.status(400).json({ error: 'compareInventory must be a boolean.' });
  }
  const result = await runComparisons(pool, { compareInventory: req.body?.compareInventory === true });
  res.json({ message: 'Comparison run complete.', ...result });
}));

app.use('/api', (_req, res) => res.status(404).json({ error: 'API endpoint not found.' }));
app.use((error, _req, res, _next) => {
  if (error instanceof SyntaxError && error.status === 400 && 'body' in error) {
    return res.status(400).json({ error: 'Request body must be valid JSON.' });
  }
  console.error('API request failed:', error.message);
  res.status(500).json({ error: 'Request failed. Check the server log for details.' });
});

const port = Number(process.env.PORT || 3000);
const server = app.listen(port, () => console.log('OTA dashboard listening at http://localhost:' + port));
async function shutdown() {
  server.close(async () => {
    await pool.end();
    process.exit(0);
  });
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
