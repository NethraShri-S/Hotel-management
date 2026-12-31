const path = require('node:path');
const fs = require('node:fs');
const express = require('express');
const pool = require('../database/connection');
const { runComparisons } = require('./services/comparisonEngine');
const { suggestMapping } = require('./services/roomMapping');
const { ingestJson, ingestPayload, DEFAULT_JSON_PATH } = require('./services/jsonIngestion');
const { scheduler } = require('./services/scheduler');

const app = express();
const dashboardPath = path.resolve(__dirname, '..', 'dashboard');

app.use(express.json({ limit: '5mb' }));
app.use(express.static(dashboardPath));

const ALLOWED_ALERT_STATUSES = ['OPEN', 'UNDER_REVIEW', 'UPDATE_REQUESTED', 'RESOLVED', 'DISMISSED'];
const ALLOWED_SEVERITIES = ['HIGH', 'MEDIUM', 'LOW', 'INFO'];

function asyncRoute(handler) {
  return (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
}

function parsePositiveInt(value) {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

// ── Health & Meta ──────────────────────────────────────────────────────────
app.get('/api/health', asyncRoute(async (_req, res) => {
  await pool.query('SELECT 1');
  res.json({
    status: 'ok',
    database: process.env.DB_NAME || 'ota_sync',
    serverTime: new Date().toISOString(),
    envConfigured: {
      bookingExtranetUrl: Boolean(process.env.BOOKING_EXTRANET_URL),
      databaseConfigured: Boolean(process.env.DB_USER && process.env.DB_PASSWORD),
      backupFilePresent: fs.existsSync(DEFAULT_JSON_PATH),
    },
  });
}));

// ── Dashboard Summary (All 11+ metrics from spec) ──────────────────────────
app.get('/api/dashboard/summary', asyncRoute(async (_req, res) => {
  const result = await pool.query(`
    WITH latest_comparisons AS (
      SELECT DISTINCT ON (canonical_room_id, attribute_name)
             comparison_status, comparison_scope
        FROM comparison_results
       WHERE canonical_room_id IS NOT NULL
       ORDER BY canonical_room_id, attribute_name, compared_at DESC, comparison_id DESC
    ),
    latest_extractions AS (
      SELECT DISTINCT ON (e.property_id, e.ota_id) e.property_id, e.extraction_id
        FROM extraction_runs e
       WHERE e.extraction_status = 'SUCCESS'
       ORDER BY e.property_id, e.ota_id, e.extracted_at DESC, e.extraction_id DESC
    ),
    latest_rooms AS (
      SELECT COUNT(r.room_id)::integer AS total_room_types,
             COUNT(r.room_id) FILTER (WHERE r.missing_photo_notice = TRUE)::integer AS rooms_missing_photos,
             COALESCE(SUM(r.room_inventory), 0)::integer AS total_room_units
        FROM latest_extractions le
        JOIN ota_rooms r ON r.extraction_id = le.extraction_id
    )
    SELECT
      (SELECT COUNT(*)::integer FROM properties) AS total_properties,
      (SELECT COUNT(*)::integer FROM ota_sources) AS connected_otas,
      (SELECT total_room_types FROM latest_rooms) AS total_room_types,
      (SELECT rooms_missing_photos FROM latest_rooms) AS rooms_missing_photos,
      (SELECT total_room_units FROM latest_rooms) AS total_room_units,
      (SELECT MAX(extracted_at) FROM extraction_runs WHERE extraction_status = 'SUCCESS') AS last_successful_extraction,
      (SELECT COUNT(*)::integer FROM latest_comparisons) AS total_comparisons,
      (SELECT COUNT(*)::integer FROM latest_comparisons WHERE comparison_status = 'MATCH') AS matched_attributes,
      (SELECT COUNT(*)::integer FROM latest_comparisons WHERE comparison_status = 'MISMATCH') AS mismatches,
      (SELECT COUNT(*)::integer FROM latest_comparisons WHERE comparison_status = 'MISSING') AS missing_attributes,
      (SELECT COUNT(*)::integer FROM latest_comparisons WHERE comparison_status = 'PENDING') AS pending_comparisons,
      (SELECT COUNT(*)::integer FROM latest_comparisons WHERE comparison_status = 'NOT_COMPARABLE') AS not_comparable,
      (SELECT COUNT(*)::integer FROM alerts WHERE status IN ('OPEN', 'UNDER_REVIEW', 'UPDATE_REQUESTED')) AS open_alerts,
      (SELECT COUNT(*)::integer FROM alerts WHERE status = 'RESOLVED') AS resolved_alerts,
      (SELECT COUNT(*)::integer FROM alerts WHERE status = 'DISMISSED') AS dismissed_alerts,
      (SELECT COUNT(*)::integer FROM alerts WHERE severity = 'HIGH' AND status IN ('OPEN', 'UNDER_REVIEW', 'UPDATE_REQUESTED')) AS high_severity_alerts,
      (SELECT COUNT(*)::integer FROM extraction_runs WHERE extraction_status = 'FAILED') AS failed_extractions,
      (SELECT COUNT(*)::integer FROM canonical_rooms) AS total_canonical_rooms,
      (SELECT COUNT(*)::integer FROM canonical_rooms WHERE reference_approved = TRUE) AS approved_references,
      (SELECT COUNT(*)::integer FROM update_history) AS total_updates
  `);

  const sched = scheduler.getStatus();
  res.json({
    ...result.rows[0],
    next_scheduled_extraction: sched.nextRunAt,
    scheduler_enabled: sched.enabled,
    scheduler_running: sched.isRunning,
  });
}));

// ── Properties & OTAs ──────────────────────────────────────────────────────
app.get('/api/properties', asyncRoute(async (_req, res) => {
  const result = await pool.query(`
    SELECT p.property_id, p.property_name, p.external_property_code, p.created_at,
           COUNT(DISTINCT c.canonical_room_id)::integer AS canonical_room_count,
           COUNT(DISTINCT c.canonical_room_id) FILTER (WHERE c.reference_approved = TRUE)::integer AS approved_count,
           COUNT(DISTINCT e.ota_id)::integer AS ota_count,
           COUNT(DISTINCT a.alert_id) FILTER (WHERE a.status IN ('OPEN', 'UNDER_REVIEW', 'UPDATE_REQUESTED'))::integer AS open_alerts
      FROM properties p
      LEFT JOIN canonical_rooms c ON c.property_id = p.property_id
      LEFT JOIN extraction_runs e ON e.property_id = p.property_id AND e.extraction_status = 'SUCCESS'
      LEFT JOIN alerts a ON a.property_id = p.property_id
     GROUP BY p.property_id
     ORDER BY p.property_name
  `);
  res.json(result.rows);
}));

app.get('/api/otas', asyncRoute(async (_req, res) => {
  const result = await pool.query(`
    SELECT s.ota_id, s.ota_name,
           latest.extraction_id, latest.extracted_at, latest.extraction_status,
           latest.total_rooms_found, latest.trigger_type, latest.duration_ms
      FROM ota_sources s
      LEFT JOIN LATERAL (
        SELECT e.extraction_id, e.extracted_at, e.extraction_status,
               e.total_rooms_found, e.trigger_type, e.duration_ms
          FROM extraction_runs e
         WHERE e.ota_id = s.ota_id
         ORDER BY e.extracted_at DESC, e.extraction_id DESC
         LIMIT 1
      ) latest ON TRUE
     ORDER BY CASE WHEN lower(s.ota_name) = 'booking.com' THEN 0 ELSE 1 END, s.ota_name
  `);
  res.json(result.rows);
}));

// ── Rooms & Raw Details ────────────────────────────────────────────────────
app.get('/api/rooms', asyncRoute(async (_req, res) => {
  const roomsResult = await pool.query(`
    WITH latest AS (
      SELECT DISTINCT ON (e.property_id, e.ota_id)
             e.property_id, e.ota_id, e.extraction_id, e.extracted_at, s.ota_name
        FROM extraction_runs e
        JOIN ota_sources s ON s.ota_id = e.ota_id
       WHERE e.extraction_status = 'SUCCESS'
       ORDER BY e.property_id, e.ota_id, e.extracted_at DESC, e.extraction_id DESC
    )
    SELECT r.room_id, r.extraction_id, r.external_room_id, r.room_name,
           r.max_guests, r.max_adults, r.max_children, r.max_infants, r.room_inventory,
           r.missing_photo_notice, r.extra_attributes,
           l.property_id, p.property_name, l.ota_id, l.ota_name, l.extracted_at,
           c.canonical_room_id, c.internal_room_name, c.reference_approved,
           m.mapping_id, m.mapping_method, m.mapping_status, m.confidence, m.reviewed_by
      FROM latest l
      JOIN properties p ON p.property_id = l.property_id
      JOIN ota_rooms r ON r.extraction_id = l.extraction_id
      LEFT JOIN room_mappings m ON m.room_id = r.room_id
      LEFT JOIN canonical_rooms c ON c.canonical_room_id = m.canonical_room_id
     ORDER BY p.property_name,
              CASE WHEN lower(l.ota_name) = 'booking.com' THEN 0 ELSE 1 END,
              l.ota_name, r.room_name
  `);

  const canonicalResult = await pool.query(`
    SELECT c.canonical_room_id, c.property_id, p.property_name, c.internal_room_name,
           c.max_guests, c.max_adults, c.max_children, c.max_infants, c.room_inventory,
           c.reference_attributes, c.reference_approved, c.approved_by, c.approved_at,
           COUNT(DISTINCT m.room_id)::integer AS mapped_count
      FROM canonical_rooms c
      JOIN properties p ON p.property_id = c.property_id
      LEFT JOIN room_mappings m ON m.canonical_room_id = c.canonical_room_id
     GROUP BY c.canonical_room_id, p.property_name
     ORDER BY p.property_name, c.internal_room_name
  `);

  const canonicalRooms = canonicalResult.rows;
  const rooms = roomsResult.rows.map((room) => ({
    ...room,
    mappingSuggestion: room.canonical_room_id ? null : suggestMapping(room, canonicalRooms),
  }));

  res.json({ rooms, canonicalRooms });
}));

app.get('/api/rooms/:id/raw', asyncRoute(async (req, res) => {
  const roomId = parsePositiveInt(req.params.id);
  if (!roomId) return res.status(400).json({ error: 'Invalid room ID.' });
  const result = await pool.query(
    `SELECT r.room_id, r.external_room_id, r.room_name, r.raw_details, r.extra_attributes,
            r.missing_photo_notice, e.extracted_at, s.ota_name, p.property_name
       FROM ota_rooms r
       JOIN extraction_runs e ON e.extraction_id = r.extraction_id
       JOIN ota_sources s ON s.ota_id = e.ota_id
       JOIN properties p ON p.property_id = e.property_id
      WHERE r.room_id = $1`,
    [roomId]
  );
  if (result.rowCount === 0) return res.status(404).json({ error: 'Room not found.' });
  res.json(result.rows[0]);
}));

// ── Centralised Reference Baseline ─────────────────────────────────────────
app.get('/api/reference', asyncRoute(async (_req, res) => {
  const result = await pool.query(`
    SELECT c.canonical_room_id, c.property_id, p.property_name, c.internal_room_name,
           c.max_guests, c.max_adults, c.max_children, c.max_infants, c.room_inventory,
           c.reference_attributes, c.reference_approved, c.approved_by, c.approved_at, c.updated_at,
           COALESCE(
             json_agg(
               json_build_object(
                 'ota_name', s.ota_name,
                 'room_id', r.room_id,
                 'external_room_id', r.external_room_id,
                 'room_name', r.room_name,
                 'max_guests', r.max_guests,
                 'max_adults', r.max_adults,
                 'max_children', r.max_children,
                 'max_infants', r.max_infants,
                 'room_inventory', r.room_inventory
               )
             ) FILTER (WHERE r.room_id IS NOT NULL),
             '[]'::json
           ) AS mapped_otas
      FROM canonical_rooms c
      JOIN properties p ON p.property_id = c.property_id
      LEFT JOIN room_mappings m ON m.canonical_room_id = c.canonical_room_id
      LEFT JOIN ota_rooms r ON r.room_id = m.room_id
      LEFT JOIN extraction_runs e ON e.extraction_id = r.extraction_id
      LEFT JOIN ota_sources s ON s.ota_id = e.ota_id
     GROUP BY c.canonical_room_id, p.property_name
     ORDER BY p.property_name, c.internal_room_name
  `);
  res.json(result.rows);
}));

app.post('/api/reference/approve-baseline', asyncRoute(async (req, res) => {
  const propertyId = req.body?.propertyId ? parsePositiveInt(req.body.propertyId) : null;
  const approvedBy = typeof req.body?.approvedBy === 'string' && req.body.approvedBy.trim()
    ? req.body.approvedBy.trim().slice(0, 100)
    : 'Property Manager';

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const sourceQuery = await client.query(
      `WITH latest_booking AS (
         SELECT DISTINCT ON (e.property_id) e.property_id, e.extraction_id
           FROM extraction_runs e
           JOIN ota_sources s ON s.ota_id = e.ota_id
          WHERE lower(s.ota_name) = 'booking.com'
            AND e.extraction_status = 'SUCCESS'
            AND ($1::bigint IS NULL OR e.property_id = $1::bigint)
          ORDER BY e.property_id, e.extracted_at DESC, e.extraction_id DESC
       )
       SELECT lb.property_id, r.room_id, r.room_name, r.external_room_id,
              r.max_guests, r.max_adults, r.max_children, r.max_infants, r.room_inventory,
              r.extra_attributes
         FROM latest_booking lb
         JOIN ota_rooms r ON r.extraction_id = lb.extraction_id`,
      [propertyId]
    );

    let approvedCount = 0;
    for (const row of sourceQuery.rows) {
      const refRes = await client.query(
        `INSERT INTO canonical_rooms
           (property_id, internal_room_name, max_guests, max_adults, max_children,
            max_infants, room_inventory, reference_attributes, reference_approved,
            approved_by, approved_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, TRUE, $9, NOW(), NOW())
         ON CONFLICT (property_id, internal_room_name) DO UPDATE SET
           max_guests = COALESCE(EXCLUDED.max_guests, canonical_rooms.max_guests),
           max_adults = COALESCE(EXCLUDED.max_adults, canonical_rooms.max_adults),
           max_children = COALESCE(EXCLUDED.max_children, canonical_rooms.max_children),
           max_infants = COALESCE(EXCLUDED.max_infants, canonical_rooms.max_infants),
           room_inventory = COALESCE(EXCLUDED.room_inventory, canonical_rooms.room_inventory),
           reference_attributes = EXCLUDED.reference_attributes,
           reference_approved = TRUE,
           approved_by = EXCLUDED.approved_by,
           approved_at = NOW(),
           updated_at = NOW()
         RETURNING canonical_room_id`,
        [
          row.property_id,
          row.room_name,
          row.max_guests,
          row.max_adults,
          row.max_children,
          row.max_infants,
          row.room_inventory,
          JSON.stringify({
            source: 'Booking.com',
            externalRoomId: row.external_room_id,
            ...(row.extra_attributes || {}),
          }),
          approvedBy,
        ]
      );

      await client.query(
        `INSERT INTO room_mappings (canonical_room_id, room_id, mapping_method, mapping_status, confidence, reviewed_by)
         VALUES ($1, $2, 'MANUAL', 'MAPPED', 1, $3)
         ON CONFLICT (room_id) DO UPDATE SET
           canonical_room_id = EXCLUDED.canonical_room_id,
           mapping_status = 'MAPPED',
           reviewed_by = EXCLUDED.reviewed_by,
           updated_at = NOW()`,
        [refRes.rows[0].canonical_room_id, row.room_id, approvedBy]
      );
      approvedCount += 1;
    }

    await client.query('COMMIT');
    const comparison = await runComparisons(pool, { triggerVerification: true });
    res.json({
      message: `Approved ${approvedCount} Booking.com rooms as the Centralised Reference baseline.`,
      approvedCount,
      comparison,
    });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}));

app.patch('/api/reference/:canonicalRoomId', asyncRoute(async (req, res) => {
  const id = parsePositiveInt(req.params.canonicalRoomId);
  if (!id) return res.status(400).json({ error: 'Invalid canonical room ID.' });

  const {
    internalRoomName,
    maxGuests,
    maxAdults,
    maxChildren,
    maxInfants,
    roomInventory,
    referenceApproved,
    approvedBy,
  } = req.body || {};

  const parseOptInt = (v) => (v === null || v === undefined || v === '' ? null : Math.max(0, Number.parseInt(v, 10)));

  const result = await pool.query(
    `UPDATE canonical_rooms
        SET internal_room_name = COALESCE($2, internal_room_name),
            max_guests = $3,
            max_adults = $4,
            max_children = $5,
            max_infants = $6,
            room_inventory = $7,
            reference_approved = COALESCE($8, reference_approved),
            approved_by = CASE WHEN $8 = TRUE THEN COALESCE($9, approved_by, 'Property Manager') ELSE approved_by END,
            approved_at = CASE WHEN $8 = TRUE THEN NOW() ELSE approved_at END,
            updated_at = NOW()
      WHERE canonical_room_id = $1
      RETURNING *`,
    [
      id,
      typeof internalRoomName === 'string' && internalRoomName.trim() ? internalRoomName.trim() : null,
      parseOptInt(maxGuests),
      parseOptInt(maxAdults),
      parseOptInt(maxChildren),
      parseOptInt(maxInfants),
      parseOptInt(roomInventory),
      typeof referenceApproved === 'boolean' ? referenceApproved : null,
      typeof approvedBy === 'string' && approvedBy.trim() ? approvedBy.trim() : null,
    ]
  );

  if (result.rowCount === 0) return res.status(404).json({ error: 'Reference room not found.' });
  const comparison = await runComparisons(pool, { triggerVerification: true });
  res.json({ room: result.rows[0], comparison });
}));

// ── Room Mapping ───────────────────────────────────────────────────────────
app.post('/api/rooms/map', asyncRoute(async (req, res) => {
  const roomId = parsePositiveInt(req.body?.roomId);
  const canonicalRoomId = req.body?.canonicalRoomId == null || req.body?.canonicalRoomId === ''
    ? null
    : parsePositiveInt(req.body.canonicalRoomId);
  const internalRoomName = typeof req.body?.internalRoomName === 'string'
    ? req.body.internalRoomName.trim()
    : '';
  const mappingStatus = ['MAPPED', 'NEEDS_REVIEW', 'UNMAPPED'].includes(req.body?.mappingStatus)
    ? req.body.mappingStatus
    : 'MAPPED';

  if (!roomId) return res.status(400).json({ error: 'roomId must be a positive integer.' });
  if (canonicalRoomId === null && !internalRoomName) {
    return res.status(400).json({ error: 'Choose an existing room identity or enter a new internal room name.' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const source = await client.query(
      `SELECT e.property_id, r.max_guests, r.max_adults, r.max_children, r.max_infants, r.room_inventory
         FROM ota_rooms r
         JOIN extraction_runs e ON e.extraction_id = r.extraction_id
        WHERE r.room_id = $1`,
      [roomId]
    );
    if (source.rowCount === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Room not found.' });
    }
    const { property_id: propertyId } = source.rows[0];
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
        `INSERT INTO canonical_rooms
           (property_id, internal_room_name, max_guests, max_adults, max_children, max_infants, room_inventory)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (property_id, internal_room_name) DO UPDATE
           SET internal_room_name = EXCLUDED.internal_room_name
         RETURNING canonical_room_id`,
        [
          propertyId,
          internalRoomName,
          source.rows[0].max_guests,
          source.rows[0].max_adults,
          source.rows[0].max_children,
          source.rows[0].max_infants,
          source.rows[0].room_inventory,
        ]
      );
      targetId = target.rows[0].canonical_room_id;
    }

    const mapping = await client.query(
      `INSERT INTO room_mappings
         (canonical_room_id, room_id, mapping_method, mapping_status, confidence, reviewed_by, updated_at)
       VALUES ($1, $2, 'MANUAL', $3, 1, 'Property Manager', NOW())
       ON CONFLICT (room_id) DO UPDATE SET
         canonical_room_id = EXCLUDED.canonical_room_id,
         mapping_method = 'MANUAL',
         mapping_status = EXCLUDED.mapping_status,
         confidence = 1,
         reviewed_by = 'Property Manager',
         updated_at = NOW()
       RETURNING mapping_id, canonical_room_id, room_id, mapping_method, mapping_status, confidence`,
      [targetId, roomId, mappingStatus]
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

app.delete('/api/rooms/map/:roomId', asyncRoute(async (req, res) => {
  const roomId = parsePositiveInt(req.params.roomId);
  if (!roomId) return res.status(400).json({ error: 'Invalid room ID.' });
  await pool.query('DELETE FROM room_mappings WHERE room_id = $1', [roomId]);
  res.json({ unlinked: true, roomId });
}));

// ── Comparisons & Side-by-Side OTA Matrix ──────────────────────────────────
app.get('/api/comparisons', asyncRoute(async (req, res) => {
  const { status, attribute, roomId } = req.query;
  const conditions = [];
  const params = [];

  if (status && status !== 'ALL') {
    params.push(String(status));
    conditions.push(`latest.comparison_status = $${params.length}`);
  }
  if (attribute && attribute !== 'ALL') {
    params.push(String(attribute));
    conditions.push(`latest.attribute_name = $${params.length}`);
  }
  if (roomId && parsePositiveInt(roomId)) {
    params.push(parsePositiveInt(roomId));
    conditions.push(`latest.canonical_room_id = $${params.length}`);
  }

  const whereClause = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const result = await pool.query(
    `SELECT latest.comparison_id, latest.canonical_room_id,
            c.internal_room_name AS room_name, c.reference_approved,
            latest.attribute_name, latest.compared_values, latest.reference_value,
            latest.comparison_scope, latest.comparison_status, latest.compared_at
       FROM (
         SELECT DISTINCT ON (canonical_room_id, attribute_name) *
           FROM comparison_results
          ORDER BY canonical_room_id, attribute_name, compared_at DESC, comparison_id DESC
       ) latest
       LEFT JOIN canonical_rooms c ON c.canonical_room_id = latest.canonical_room_id
       ${whereClause}
      ORDER BY room_name NULLS LAST, latest.attribute_name`,
    params
  );
  res.json(result.rows);
}));

app.get('/api/comparisons/matrix', asyncRoute(async (_req, res) => {
  const otasRes = await pool.query(
    `SELECT ota_name FROM ota_sources
      ORDER BY CASE WHEN lower(ota_name) = 'booking.com' THEN 0 ELSE 1 END, ota_name`
  );
  const otas = otasRes.rows.map((r) => r.ota_name);

  const compRes = await pool.query(`
    SELECT latest.canonical_room_id, c.internal_room_name, c.reference_approved,
           p.property_name, latest.attribute_name, latest.reference_value,
           latest.compared_values, latest.comparison_status, latest.comparison_scope,
           latest.compared_at
      FROM (
        SELECT DISTINCT ON (canonical_room_id, attribute_name) *
          FROM comparison_results
         WHERE canonical_room_id IS NOT NULL
         ORDER BY canonical_room_id, attribute_name, compared_at DESC, comparison_id DESC
      ) latest
      JOIN canonical_rooms c ON c.canonical_room_id = latest.canonical_room_id
      JOIN properties p ON p.property_id = c.property_id
     ORDER BY p.property_name, c.internal_room_name, latest.attribute_name
  `);

  const roomsMap = new Map();
  for (const row of compRes.rows) {
    const key = String(row.canonical_room_id);
    if (!roomsMap.has(key)) {
      roomsMap.set(key, {
        canonicalRoomId: row.canonical_room_id,
        propertyName: row.property_name,
        internalRoomName: row.internal_room_name,
        referenceApproved: Boolean(row.reference_approved),
        attributes: {},
      });
    }
    roomsMap.get(key).attributes[row.attribute_name] = {
      referenceValue: row.reference_value,
      values: row.compared_values || {},
      status: row.comparison_status,
      scope: row.comparison_scope,
      comparedAt: row.compared_at,
    };
  }

  res.json({ otas, rooms: [...roomsMap.values()] });
}));

app.post('/api/comparisons/run', asyncRoute(async (req, res) => {
  if (req.body?.compareInventory != null && typeof req.body.compareInventory !== 'boolean') {
    return res.status(400).json({ error: 'compareInventory must be a boolean.' });
  }
  const result = await runComparisons(pool, {
    compareInventory: req.body?.compareInventory === true,
    triggerVerification: true,
  });
  res.json({ message: 'Comparison run complete.', ...result });
}));

// ── Booking.com Alerts & Inconsistency View ───────────────────────────────
app.get('/api/booking-com/consistency', asyncRoute(async (_req, res) => {
  const bookingSource = await pool.query(`
    SELECT s.ota_id, s.ota_name
      FROM ota_sources s
     WHERE lower(s.ota_name) = 'booking.com'
     LIMIT 1
  `);

  if (bookingSource.rowCount === 0) {
    return res.json({
      otaName: 'Booking.com',
      propertyName: null,
      lastSuccessfulExtraction: null,
      monitoringStatus: 'NOT_CONFIGURED',
      overview: { verified: 0, inProgress: 0, missing: 0, totalChecked: 0 },
      categories: [],
      records: [],
    });
  }

  const otaId = bookingSource.rows[0].ota_id;
  const latestPropertyResult = await pool.query(`
    SELECT p.property_id, p.property_name
      FROM extraction_runs e
      JOIN properties p ON p.property_id = e.property_id
     WHERE e.ota_id = $1
       AND e.extraction_status = 'SUCCESS'
     ORDER BY e.extracted_at DESC, e.extraction_id DESC
     LIMIT 1
  `, [otaId]);

  const propertyId = latestPropertyResult.rows[0]?.property_id || null;
  const propertyName = latestPropertyResult.rows[0]?.property_name || null;

  const extractionResult = await pool.query(`
    SELECT extraction_id, extraction_status, extracted_at, trigger_type,
           total_rooms_found, error_message, duration_ms
      FROM extraction_runs
     WHERE ota_id = $1
       AND ($2::bigint IS NULL OR property_id = $2)
       AND extraction_status = 'SUCCESS'
     ORDER BY extracted_at DESC, extraction_id DESC
     LIMIT 1
  `, [otaId, propertyId]);

  const latestExtraction = extractionResult.rows[0] || null;

  const successResult = await pool.query(`
    SELECT extracted_at, extraction_id, total_rooms_found
      FROM extraction_runs
     WHERE ota_id = $1
       AND ($2::bigint IS NULL OR property_id = $2)
       AND extraction_status = 'SUCCESS'
     ORDER BY extracted_at DESC, extraction_id DESC
     LIMIT 1
  `, [otaId, propertyId]);

  const comparisonResult = await pool.query(`
    WITH latest AS (
      SELECT DISTINCT ON (canonical_room_id, attribute_name)
             comparison_id, canonical_room_id, attribute_name,
             compared_values, reference_value, comparison_scope,
             comparison_status, compared_at
        FROM comparison_results
       WHERE canonical_room_id IS NOT NULL
       ORDER BY canonical_room_id, attribute_name, compared_at DESC, comparison_id DESC
    )
    SELECT l.*, c.property_id, c.internal_room_name,
           a.alert_id, a.status AS alert_status, a.notes, a.updated_at AS alert_updated_at
      FROM latest l
      JOIN canonical_rooms c ON c.canonical_room_id = l.canonical_room_id
      LEFT JOIN LATERAL (
        SELECT alert_id, status, notes, updated_at
          FROM alerts
         WHERE canonical_room_id = l.canonical_room_id
           AND attribute_name = l.attribute_name
         ORDER BY detected_at DESC, alert_id DESC
         LIMIT 1
      ) a ON TRUE
     WHERE c.property_id = $1
  `, [propertyId]);

  const relevantComparisons = comparisonResult.rows.filter((row) =>
    ['MATCH', 'MISMATCH', 'MISSING'].includes(row.comparison_status)
  );

  const activeAlertIds = new Set(
    comparisonResult.rows
      .filter((row) => ['OPEN', 'UNDER_REVIEW', 'UPDATE_REQUESTED'].includes(row.alert_status))
      .map((row) => row.alert_id)
  );

  const verified = relevantComparisons.filter((row) => row.comparison_status === 'MATCH').length;
  const missing = relevantComparisons.filter((row) => row.comparison_status === 'MISSING').length;
  const inProgress = relevantComparisons.filter((row) =>
    row.comparison_status === 'MISMATCH' ||
    (row.comparison_status === 'MATCH' && activeAlertIds.has(row.alert_id))
  ).length;

  const roomResult = await pool.query(`
    SELECT r.room_id, r.external_room_id, r.room_name, r.max_guests,
           r.max_adults, r.max_children, r.max_infants, r.room_inventory,
           r.missing_photo_notice, r.extra_attributes, r.raw_details,
           c.canonical_room_id, c.internal_room_name,
           e.extraction_id, e.extracted_at
      FROM extraction_runs e
      JOIN ota_rooms r ON r.extraction_id = e.extraction_id
      LEFT JOIN room_mappings m ON m.room_id = r.room_id
      LEFT JOIN canonical_rooms c ON c.canonical_room_id = m.canonical_room_id
     WHERE e.ota_id = $1
       AND e.property_id = $2
       AND e.extraction_status = 'SUCCESS'
       AND e.extraction_id = (
         SELECT extraction_id
           FROM extraction_runs
          WHERE ota_id = $1 AND property_id = $2 AND extraction_status = 'SUCCESS'
          ORDER BY extracted_at DESC, extraction_id DESC
          LIMIT 1
       )
     ORDER BY r.room_name, r.room_id
  `, [otaId, propertyId]);

  const propertyExtractionResult = await pool.query(`
    SELECT extraction_id, extracted_at, raw_payload
      FROM extraction_runs
     WHERE ota_id = $1
       AND property_id = $2
       AND dataset_type = 'PROPERTY_DATA'
       AND extraction_status = 'SUCCESS'
     ORDER BY extracted_at DESC, extraction_id DESC
     LIMIT 1
  `, [otaId, propertyId]);

  const propertyExtraction = propertyExtractionResult.rows[0] || null;
  let sourcePayload = propertyExtraction?.raw_payload || {};
  const jsonPayloadPath = path.resolve(__dirname, '..', 'data', 'extractions', 'booking_property_data.json');
  if ((!Array.isArray(sourcePayload.roomAmenities) || sourcePayload.roomAmenities.length === 0
    || !Array.isArray(sourcePayload.facilities) || sourcePayload.facilities.length === 0)
    && fs.existsSync(jsonPayloadPath)) {
    try {
      sourcePayload = JSON.parse(fs.readFileSync(
        path.resolve(__dirname, '..', 'data', 'extractions', 'booking_property_data.json'),
        'utf8'
      ));
    } catch (_error) {
      sourcePayload = {};
    }
  }

  const [profileResult, amenitiesResult, facilitiesResult, propertyPoliciesResult,
    reservationPoliciesResult, descriptionsResult] = await Promise.all([
    pool.query(`
      SELECT * FROM property_profiles
       WHERE property_id = $1 AND ota_id = $2
       ORDER BY extracted_at DESC, profile_id DESC LIMIT 1
    `, [propertyId, otaId]),
    pool.query(`
      SELECT amenity_id, room_id, external_room_id, room_name, category,
             amenity_name, available, raw_text
        FROM room_amenities
       WHERE property_id = $1 AND ota_id = $2
       ORDER BY category, amenity_name
    `, [propertyId, otaId]),
    pool.query(`
      SELECT facility_id, category, facility_name, available, details
        FROM property_facilities
       WHERE property_id = $1 AND ota_id = $2
       ORDER BY category, facility_name
    `, [propertyId, otaId]),
    pool.query(`
      SELECT policy_id, policy_category, policy_name, policy_value
        FROM property_policies
       WHERE property_id = $1 AND ota_id = $2 AND policy_scope = 'PROPERTY'
       ORDER BY policy_category, policy_name
    `, [propertyId, otaId]),
    pool.query(`
      SELECT policy_id, policy_category, policy_name, policy_value
        FROM property_policies
       WHERE property_id = $1 AND ota_id = $2 AND policy_scope = 'RESERVATION'
       ORDER BY policy_category, policy_name
    `, [propertyId, otaId]),
    pool.query(`
      SELECT description_id, description_scope, external_room_id, room_name,
             language, description_title, description_text, extracted_at
        FROM ota_public_descriptions
       WHERE property_id = $1 AND ota_id = $2
       ORDER BY description_scope, room_name, description_title
    `, [propertyId, otaId]),
  ]);

  const valueKey = (value) => String(value ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
  const valuesEqual = (left, right) => valueKey(left) === valueKey(right);
  const sourceGeneral = sourcePayload.generalInfo || {};
  const profile = profileResult.rows[0] || null;
  const dbAmenities = amenitiesResult.rows;
  const dbFacilities = facilitiesResult.rows;
  const dbPropertyPolicies = propertyPoliciesResult.rows;
  const dbReservationPolicies = reservationPoliciesResult.rows;
  const dbDescriptions = descriptionsResult.rows;
  const propertyDescriptionResult = dbDescriptions.filter((row) => row.description_scope === 'PROPERTY');
  const roomDescriptionRows = dbDescriptions.filter((row) => row.description_scope === 'ROOM');
  const sourceAmenities = sourcePayload.roomAmenities || [];
  const sourceFacilities = sourcePayload.facilities || [];
  const sourcePolicies = sourcePayload.policies || [];

  const generalFields = [
    ['propertyName', 'Property name', sourceGeneral.propertyName ?? propertyName, profile?.property_name],
    ['address', 'Address', sourceGeneral.address, profile?.address],
    ['city', 'City', sourceGeneral.city, profile?.city],
    ['country', 'Country', sourceGeneral.country, profile?.country],
    ['postalCode', 'Postal code', sourceGeneral.postalCode, profile?.postal_code],
    ['propertyType', 'Property type', sourceGeneral.propertyType, profile?.property_type],
    ['starRating', 'Star rating', sourceGeneral.starRating, profile?.star_rating],
    ['phone', 'Phone', sourceGeneral.phone, profile?.phone],
    ['email', 'Email', sourceGeneral.email, profile?.email],
    ['website', 'Website', sourceGeneral.website, profile?.website],
    ['propertyStatus', 'Property status', sourceGeneral.propertyStatus, profile?.property_status],
  ];

  const generalRecords = generalFields
    .filter(([, , otaValue]) => otaValue != null && otaValue !== '')
    .map(([fieldKey, label, otaValue, databaseValue]) => {
      const status = databaseValue == null
        ? 'MISSING'
        : (valuesEqual(otaValue, databaseValue) ? 'VERIFIED' : 'IN_PROGRESS');
      return {
        comparisonId: `property-data-general-${fieldKey}`,
        roomName: propertyName,
        attributeName: label,
        category: 'General information and property status',
        otaValue,
        comparedValues: { 'Booking.com': otaValue, PostgreSQL: databaseValue },
        referenceValue: databaseValue,
        differenceDetected: databaseValue == null
          ? 'The extracted OTA value is missing in the PostgreSQL property profile.'
          : (status === 'VERIFIED'
            ? 'No difference detected between Booking.com extraction and PostgreSQL.'
            : 'The Booking.com extracted value differs from the PostgreSQL property profile.'),
        status,
        alertStatus: null,
        lastChecked: propertyExtraction?.extracted_at || null,
        alertId: null,
      };
    });

  const sourceRooms = sourcePayload.rooms || [];
  const roomStorageRecords = [];
  const roomRecordFields = [
    ['roomName', 'room_name', 'Room name'],
    ['maxGuests', 'max_guests', 'Maximum guests'],
    ['maxAdults', 'max_adults', 'Maximum adults'],
    ['maxChildren', 'max_children', 'Maximum children'],
    ['maxInfants', 'max_infants', 'Maximum infants'],
    ['roomInventory', 'room_inventory', 'Room inventory'],
  ];
  for (const sourceRoom of sourceRooms) {
    const databaseRoom = roomResult.rows.find((room) =>
      (sourceRoom.externalRoomId && String(room.external_room_id) === String(sourceRoom.externalRoomId))
      || valueKey(room.room_name) === valueKey(sourceRoom.roomName)
    );
    if (!databaseRoom) {
      roomStorageRecords.push({
        comparisonId: `property-data-room-${sourceRoom.externalRoomId || sourceRoom.roomName}`,
        roomName: sourceRoom.roomName,
        attributeName: 'Room record',
        category: 'Room details',
        otaValue: sourceRoom.roomName,
        comparedValues: { 'Booking.com': sourceRoom, PostgreSQL: null },
        referenceValue: null,
        differenceDetected: 'The extracted room is missing from PostgreSQL ota_rooms.',
        status: 'MISSING', alertStatus: null,
        lastChecked: propertyExtraction?.extracted_at || null, alertId: null,
      });
      continue;
    }
    for (const [sourceField, databaseField, label] of roomRecordFields) {
      const otaValue = sourceRoom[sourceField];
      if (otaValue == null || otaValue === '') continue;
      const databaseValue = databaseRoom[databaseField];
      const status = databaseValue == null
        ? 'MISSING'
        : (valuesEqual(otaValue, databaseValue) ? 'VERIFIED' : 'IN_PROGRESS');
      if (status !== 'VERIFIED') {
        roomStorageRecords.push({
          comparisonId: `property-data-room-${sourceRoom.externalRoomId || sourceRoom.roomName}-${databaseField}`,
          roomName: sourceRoom.roomName,
          attributeName: label,
          category: 'Room details',
          otaValue,
          comparedValues: { 'Booking.com': otaValue, PostgreSQL: databaseValue },
          referenceValue: databaseValue,
          differenceDetected: databaseValue == null
            ? 'The extracted OTA room value is missing in PostgreSQL.'
            : 'The Booking.com extracted room value differs from PostgreSQL.',
          status, alertStatus: null,
          lastChecked: propertyExtraction?.extracted_at || null, alertId: null,
        });
      }
    }
  }

  const amenityKeys = new Set(dbAmenities.map((row) =>
    `${valueKey(row.category)}|${valueKey(row.amenity_name)}|${valueKey(row.room_name)}`));
  const missingAmenities = sourceAmenities.filter((item) =>
    !amenityKeys.has(`${valueKey(item.category)}|${valueKey(item.amenityName)}|${valueKey(item.roomName)}`));
  const facilityKeys = new Set(dbFacilities.map((row) =>
    `${valueKey(row.category)}|${valueKey(row.facility_name)}`));
  const missingFacilities = sourceFacilities.filter((item) =>
    !facilityKeys.has(`${valueKey(item.category)}|${valueKey(item.facilityName)}`));
  const policyKeys = new Set([...dbPropertyPolicies, ...dbReservationPolicies].map((row) =>
    `${valueKey(row.policy_name)}|${valueKey(row.policy_value)}`));
  const missingPolicies = sourcePolicies.filter((item) =>
    !policyKeys.has(`${valueKey(item.policyName)}|${valueKey(item.policyValue)}`));

  const storageInconsistencyRecords = [
    ...(sourceAmenities.length !== dbAmenities.length ? [{
      comparisonId: 'property-data-amenities-count',
      roomName: propertyName,
      attributeName: 'Amenity record count',
      category: 'Room amenities',
      otaValue: sourceAmenities.length,
      comparedValues: { 'Booking.com': sourceAmenities.length, PostgreSQL: dbAmenities.length },
      referenceValue: dbAmenities.length,
      differenceDetected: `Booking.com extracted ${sourceAmenities.length} amenity records, while PostgreSQL stores ${dbAmenities.length}.`,
      status: 'IN_PROGRESS', alertStatus: null,
      lastChecked: propertyExtraction?.extracted_at || null, alertId: null,
    }] : []),
    ...(sourceFacilities.length !== dbFacilities.length ? [{
      comparisonId: 'property-data-facilities-count',
      roomName: propertyName,
      attributeName: 'Facility record count',
      category: 'Facilities and services',
      otaValue: sourceFacilities.length,
      comparedValues: { 'Booking.com': sourceFacilities.length, PostgreSQL: dbFacilities.length },
      referenceValue: dbFacilities.length,
      differenceDetected: `Booking.com extracted ${sourceFacilities.length} facility records, while PostgreSQL stores ${dbFacilities.length}.`,
      status: 'IN_PROGRESS', alertStatus: null,
      lastChecked: propertyExtraction?.extracted_at || null, alertId: null,
    }] : []),
    ...missingAmenities.map((item) => ({
      comparisonId: `property-data-amenity-${item.category}-${item.amenityName}`,
      roomName: item.roomName || propertyName,
      attributeName: item.amenityName,
      category: 'Room amenities', otaValue: item.amenityName,
      comparedValues: { 'Booking.com': item.amenityName, PostgreSQL: null },
      referenceValue: null,
      differenceDetected: 'The extracted amenity is missing from PostgreSQL room_amenities.',
      status: 'MISSING', alertStatus: null,
      lastChecked: propertyExtraction?.extracted_at || null, alertId: null,
    })),
    ...missingFacilities.map((item) => ({
      comparisonId: `property-data-facility-${item.category}-${item.facilityName}`,
      roomName: propertyName, attributeName: item.facilityName,
      category: 'Facilities and services', otaValue: item.facilityName,
      comparedValues: { 'Booking.com': item.facilityName, PostgreSQL: null },
      referenceValue: null,
      differenceDetected: 'The extracted facility is missing from PostgreSQL property_facilities.',
      status: 'MISSING', alertStatus: null,
      lastChecked: propertyExtraction?.extracted_at || null, alertId: null,
    })),
    ...missingPolicies.map((item) => ({
      comparisonId: `property-data-policy-${item.policyName}-${item.policyValue}`,
      roomName: propertyName, attributeName: item.policyName,
      category: item.policyScope === 'RESERVATION' ? 'Reservation policies' : 'Property policies',
      otaValue: item.policyValue,
      comparedValues: { 'Booking.com': item.policyValue, PostgreSQL: null },
      referenceValue: null,
      differenceDetected: 'The extracted policy is missing from PostgreSQL property_policies.',
      status: 'MISSING', alertStatus: null,
      lastChecked: propertyExtraction?.extracted_at || null, alertId: null,
    })),
  ];

  const records = relevantComparisons
    .map((row) => {
      const otaValues = row.compared_values || {};
      const otaValue = Object.values(otaValues).find((value) => value !== null && value !== undefined) ?? null;
      const status = row.comparison_status === 'MISSING'
        ? 'MISSING'
        : (row.comparison_status === 'MISMATCH' ? 'IN_PROGRESS' : 'VERIFIED');
      return {
        comparisonId: row.comparison_id,
        roomName: row.internal_room_name,
        attributeName: row.attribute_name,
        category: ['room_name', 'max_guests', 'max_adults', 'max_children', 'max_infants', 'room_inventory'].includes(row.attribute_name)
          ? 'Room details'
          : 'General information',
        otaValue,
        comparedValues: otaValues,
        referenceValue: row.reference_value,
        differenceDetected: row.comparison_status === 'MISSING'
          ? 'The reference or OTA value is unavailable for this attribute.'
          : (row.comparison_status === 'MISMATCH'
            ? 'The Booking.com value differs from the approved reference value.'
            : 'No difference detected between the Booking.com value and approved reference.'),
        status,
        alertStatus: row.alert_status || null,
        lastChecked: row.compared_at,
        alertId: row.alert_id || null,
      };
    })
    .concat(generalRecords, roomStorageRecords, storageInconsistencyRecords)
    .sort((a, b) => {
      const rank = { MISSING: 0, IN_PROGRESS: 1, VERIFIED: 2 };
      return rank[a.status] - rank[b.status] || String(a.roomName || '').localeCompare(String(b.roomName || '')) || String(a.attributeName || '').localeCompare(String(b.attributeName || ''));
    });

  const roomDetailsFields = [
    ['room_name', 'Room name'],
    ['max_guests', 'Maximum guests'],
    ['max_adults', 'Maximum adults'],
    ['max_children', 'Maximum children'],
    ['max_infants', 'Maximum infants'],
    ['room_inventory', 'Room inventory'],
  ];

  const generalStatus = generalRecords.some((record) => record.status === 'IN_PROGRESS')
    ? 'IN_PROGRESS'
    : (generalRecords.some((record) => record.status === 'MISSING') ? 'MISSING' : (generalRecords.length ? 'VERIFIED' : (profile ? 'VERIFIED' : 'MISSING')));

  const roomStatus = missing > 0
    ? 'MISSING'
    : (inProgress > 0 ? 'IN_PROGRESS' : (roomResult.rowCount > 0 ? 'VERIFIED' : 'MISSING'));

  const categories = [
    {
      name: 'General information and property status',
      available: Boolean(profile || sourceGeneral.propertyName),
      status: generalStatus,
      itemCount: generalRecords.length,
      details: generalRecords.map((record) => ({
        label: record.attributeName,
        value: record.otaValue,
        databaseValue: record.referenceValue,
        roomName: record.roomName,
      })),
    },
    {
      name: 'Room details',
      available: sourceRooms.length > 0 || roomResult.rowCount > 0,
      status: roomStatus,
      itemCount: sourceRooms.length * roomDetailsFields.length,
      details: sourceRooms.flatMap((sourceRoom) => {
        const databaseRoom = roomResult.rows.find((room) =>
          (sourceRoom.externalRoomId && String(room.external_room_id) === String(sourceRoom.externalRoomId))
          || valueKey(room.room_name) === valueKey(sourceRoom.roomName)
        );
        return roomRecordFields.map(([sourceField, databaseField, label]) => ({
          label: `${sourceRoom.roomName} — ${label}`,
          otaValue: sourceRoom[sourceField] ?? null,
          databaseValue: databaseRoom?.[databaseField] ?? null,
          value: sourceRoom[sourceField] ?? null,
          roomName: sourceRoom.roomName,
        }));
      }),
    },
    {
      name: 'Room amenities',
      available: sourceAmenities.length > 0 || dbAmenities.length > 0,
      status: missingAmenities.length > 0 ? 'MISSING' : (sourceAmenities.length === dbAmenities.length ? 'VERIFIED' : 'IN_PROGRESS'),
      itemCount: dbAmenities.length,
      details: dbAmenities.map((row) => {
        const databaseValue = row.available == null ? (row.raw_text || row.amenity_name) : (row.available ? 'Available' : 'Unavailable');
        const sourceRow = sourceAmenities.find((item) =>
          valueKey(item.category) === valueKey(row.category)
          && valueKey(item.amenityName) === valueKey(row.amenity_name)
          && valueKey(item.roomName) === valueKey(row.room_name)
        );
        return {
          label: `${row.category || 'General'} — ${row.amenity_name}${row.room_name ? ` (${row.room_name})` : ''}`,
          otaValue: sourceRow ? (sourceRow.available ? 'Available' : 'Unavailable') : null,
          databaseValue,
          value: databaseValue,
          roomName: row.room_name || propertyName,
        };
      }),
    },
    {
      name: 'Facilities and services',
      available: sourceFacilities.length > 0 || dbFacilities.length > 0,
      status: missingFacilities.length > 0 ? 'MISSING' : (sourceFacilities.length === dbFacilities.length ? 'VERIFIED' : 'IN_PROGRESS'),
      itemCount: dbFacilities.length,
      details: dbFacilities.map((row) => {
        const databaseValue = row.available == null ? (row.details || 'Extracted, availability not explicitly selected') : (row.available ? 'Available' : 'Unavailable');
        const sourceRow = sourceFacilities.find((item) =>
          valueKey(item.category) === valueKey(row.category)
          && valueKey(item.facilityName) === valueKey(row.facility_name)
        );
        return {
          label: `${row.category || 'General'} — ${row.facility_name}`,
          otaValue: sourceRow ? (sourceRow.available == null ? 'Extracted' : (sourceRow.available ? 'Available' : 'Unavailable')) : null,
          databaseValue,
          value: databaseValue,
          roomName: propertyName,
        };
      }),
    },
    {
      name: 'Photos',
      available: false,
      status: 'NOT_INTEGRATED',
      itemCount: roomResult.rows.filter((room) => room.missing_photo_notice).length,
      details: roomResult.rows.map((room) => ({
        label: `${room.room_name} — Missing photo notice`,
        value: room.missing_photo_notice ? 'Missing photo notice reported by Booking.com' : 'No missing photo notice reported',
        roomName: room.room_name,
      })),
    },
    {
      name: 'Property policies',
      available: sourcePolicies.some((policy) => policy.policyScope !== 'RESERVATION') || dbPropertyPolicies.length > 0,
      status: missingPolicies.some((policy) => policy.policyScope !== 'RESERVATION') ? 'MISSING' : (dbPropertyPolicies.length > 0 ? 'VERIFIED' : 'MISSING'),
      itemCount: dbPropertyPolicies.length,
      details: dbPropertyPolicies.map((row) => {
        const sourceRow = sourcePolicies.find((item) =>
          item.policyScope !== 'RESERVATION'
          && valueKey(item.policyName) === valueKey(row.policy_name)
        );
        return {
          label: `${row.policy_category || 'other'} — ${row.policy_name}`,
          otaValue: sourceRow?.policyValue ?? null,
          databaseValue: row.policy_value,
          value: row.policy_value,
          roomName: propertyName,
        };
      }),
    },
    {
      name: 'Reservation policies',
      available: sourcePolicies.some((policy) => policy.policyScope === 'RESERVATION') || dbReservationPolicies.length > 0,
      status: missingPolicies.some((policy) => policy.policyScope === 'RESERVATION') ? 'MISSING' : (dbReservationPolicies.length > 0 ? 'VERIFIED' : 'MISSING'),
      itemCount: dbReservationPolicies.length,
      details: dbReservationPolicies.map((row) => {
        const sourceRow = sourcePolicies.find((item) =>
          item.policyScope === 'RESERVATION'
          && valueKey(item.policyName) === valueKey(row.policy_name)
        );
        return {
          label: `${row.policy_category || 'other'} — ${row.policy_name}`,
          otaValue: sourceRow?.policyValue ?? null,
          databaseValue: row.policy_value,
          value: row.policy_value,
          roomName: propertyName,
        };
      }),
    },
    {
      name: 'Property description',
      available: propertyDescriptionResult.length > 0,
      status: propertyDescriptionResult.length > 0 ? 'VERIFIED' : 'MISSING',
      itemCount: propertyDescriptionResult.length,
      details: propertyDescriptionResult.map((row) => ({
        label: row.description_title || 'Property description',
        value: row.description_text,
        roomName: propertyName,
      })),
    },
    {
      name: 'Room descriptions',
      available: roomDescriptionRows.length > 0,
      status: roomDescriptionRows.length > 0 ? 'VERIFIED' : 'MISSING',
      itemCount: roomDescriptionRows.length,
      details: roomDescriptionRows.map((row) => ({
        label: `${row.room_name || 'Room'} — ${row.description_title || 'Description'}`,
        value: row.description_text,
        roomName: row.room_name || propertyName,
      })),
    },
  ];

  let monitoringStatus = 'NO_EXTRACTION';
  if (latestExtraction?.extraction_status === 'SUCCESS') monitoringStatus = 'MONITORING';
  if (latestExtraction?.extraction_status === 'PARTIAL') monitoringStatus = 'PARTIAL_EXTRACTION';
  if (latestExtraction?.extraction_status === 'FAILED') monitoringStatus = 'EXTRACTION_FAILED';

  return res.json({
    otaName: 'Booking.com',
    propertyName,
    lastSuccessfulExtraction: successResult.rows[0]?.extracted_at || null,
    latestExtraction,
    monitoringStatus,
    overview: {
      verified,
      inProgress,
      missing,
      totalChecked: relevantComparisons.length,
    },
    categories,
    records,
  });
}));

// ── Dashboard Analytics ─────────────────────────────────────────────────
app.get('/api/dashboard/analytics', asyncRoute(async (req, res) => {
  const ota = String(req.query.ota || 'Booking.com').trim();

  await pool.query(`
    CREATE TABLE IF NOT EXISTS analytics_snapshots (
      snapshot_id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      ota_name TEXT NOT NULL,
      property_id BIGINT REFERENCES properties(property_id),
      captured_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      payload JSONB NOT NULL DEFAULT '{}'::jsonb,
      source_file TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await pool.query(`
    ALTER TABLE analytics_snapshots
      ADD COLUMN IF NOT EXISTS property_id BIGINT REFERENCES properties(property_id),
      ADD COLUMN IF NOT EXISTS source_file TEXT,
      ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  `);
  const otaResult = await pool.query('SELECT ota_id, ota_name FROM ota_sources WHERE ota_name = $1 LIMIT 1', [ota]);
  const otaId = otaResult.rows[0]?.ota_id || null;

  const fallbackCountResult = await pool.query(`
    SELECT a.status, COUNT(*)::integer AS count
      FROM alerts a
     WHERE $1::text IS NULL
        OR a.booking_ota_name = $1
        OR a.other_ota_name = $1
     GROUP BY a.status
  `, [ota]);

  const counts = {};
  for (const row of fallbackCountResult.rows) counts[row.status] = row.count;

  const recentResult = await pool.query(`
    SELECT a.alert_id, a.room_name, a.attribute_name,
           COALESCE(a.reference_value, a.booking_value) AS reference_value,
           COALESCE(a.detected_value, a.other_ota_value) AS detected_value,
           a.status, a.updated_at
      FROM alerts a
     WHERE $1::text IS NULL
        OR a.booking_ota_name = $1
        OR a.other_ota_name = $1
     ORDER BY a.updated_at DESC
     LIMIT 10
  `, [ota]);

  const roomDataResult = otaId
    ? await pool.query(`
        SELECT MAX(extracted_at) AS room_data_at
          FROM extraction_runs
         WHERE ota_id = $1 AND extraction_status = 'SUCCESS'
      `, [otaId])
    : { rows: [{ room_data_at: null }] };

  let snapshot = null;
  if (otaId) {
    const propertyResult = await pool.query(`
      SELECT property_id
        FROM extraction_runs
       WHERE ota_id = $1 AND extraction_status = 'SUCCESS'
       ORDER BY extracted_at DESC
       LIMIT 1
    `, [otaId]);
    const propertyId = propertyResult.rows[0]?.property_id || null;

    const snapshotResult = await pool.query(`
      SELECT snapshot_id, ota_name, captured_at, payload, source_file
        FROM analytics_snapshots
       WHERE ota_name = $1
         AND ($2::bigint IS NULL OR property_id = $2)
       ORDER BY captured_at DESC
       LIMIT 1
    `, [ota, propertyId]);
    snapshot = snapshotResult.rows[0] || null;
  }

  const analyticsFileCandidates = [
    path.resolve(__dirname, '..', 'data', 'extractions', 'booking_analytics.json'),
    path.resolve(__dirname, '..', 'booking_analytics.json'),
  ];
  const analyticsFile = analyticsFileCandidates.find((filePath) => fs.existsSync(filePath));

  if (!snapshot && analyticsFile) {
    try {
      const payload = JSON.parse(fs.readFileSync(analyticsFile, 'utf8'));
      snapshot = {
        snapshot_id: null,
        ota_name: ota,
        captured_at: payload.capturedAt || payload.captured_at || null,
        payload,
        source_file: analyticsFile,
      };

      if (otaId) {
        const propertyResult = await pool.query(`
          SELECT property_id FROM extraction_runs
           WHERE ota_id = $1 AND extraction_status = 'SUCCESS'
           ORDER BY extracted_at DESC LIMIT 1
        `, [otaId]);
        await pool.query(`
          INSERT INTO analytics_snapshots (ota_name, property_id, captured_at, payload, source_file)
          VALUES ($1, $2, $3, $4::jsonb, $5)
        `, [ota, propertyResult.rows[0]?.property_id || null,
          payload.capturedAt || payload.captured_at || new Date().toISOString(),
          JSON.stringify(payload), analyticsFile]);
      }
    } catch (_error) {
      snapshot = null;
    }
  }

  res.json({
    ota,
    snapshot,
    counts,
    recent: recentResult.rows,
    roomDataAt: roomDataResult.rows[0]?.room_data_at || null,
  });
}));

app.post('/api/dashboard/analytics/import', asyncRoute(async (req, res) => {
  const ota = String(req.body?.ota || 'Booking.com').trim();
  const payload = req.body?.payload || req.body;
  if (!payload || typeof payload !== 'object') {
    return res.status(400).json({ error: 'Analytics payload is required.' });
  }

  await pool.query(`
    CREATE TABLE IF NOT EXISTS analytics_snapshots (
      snapshot_id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      ota_name TEXT NOT NULL,
      property_id BIGINT REFERENCES properties(property_id),
      captured_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      payload JSONB NOT NULL DEFAULT '{}'::jsonb,
      source_file TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await pool.query(`
    ALTER TABLE analytics_snapshots
      ADD COLUMN IF NOT EXISTS property_id BIGINT REFERENCES properties(property_id),
      ADD COLUMN IF NOT EXISTS source_file TEXT,
      ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  `);

  const otaResult = await pool.query('SELECT ota_id, ota_name FROM ota_sources WHERE ota_name = $1 LIMIT 1', [ota]);
  const otaId = otaResult.rows[0]?.ota_id || null;
  let propertyId = null;
  if (otaId) {
    const propertyResult = await pool.query(`
      SELECT property_id FROM extraction_runs
       WHERE ota_id = $1 AND extraction_status = 'SUCCESS'
       ORDER BY extracted_at DESC LIMIT 1
    `, [otaId]);
    propertyId = propertyResult.rows[0]?.property_id || null;
  }

  const analyticsFile = path.resolve(__dirname, '..', 'data', 'extractions', 'booking_analytics.json');
  fs.mkdirSync(path.dirname(analyticsFile), { recursive: true });
  fs.writeFileSync(analyticsFile, JSON.stringify(payload, null, 2), 'utf8');
  await pool.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS analytics_snapshots_ota_name_captured_at_key
      ON analytics_snapshots (ota_name, captured_at)
  `);

  const result = await pool.query(`
    INSERT INTO analytics_snapshots (ota_name, property_id, captured_at, payload, source_file)
    VALUES ($1, $2, $3, $4::jsonb, $5)
    ON CONFLICT (ota_name, captured_at)
    DO UPDATE SET
      property_id = EXCLUDED.property_id,
      payload = EXCLUDED.payload,
      source_file = EXCLUDED.source_file
    RETURNING snapshot_id, captured_at
  `, [ota, propertyId, payload.capturedAt || payload.captured_at || new Date().toISOString(), JSON.stringify(payload), analyticsFile]);

  res.json({ message: 'Analytics snapshot imported.', snapshot: result.rows[0] });
}));

// ── Alerts & Authorised Update Workflow ────────────────────────────────────
app.get('/api/alerts', asyncRoute(async (req, res) => {
  const { status, severity, ota, attribute, propertyId, q } = req.query;
  const conditions = [];
  const params = [];

  if (status && status !== 'ALL') {
    if (status === 'ACTIVE') {
      conditions.push(`a.status IN ('OPEN', 'UNDER_REVIEW', 'UPDATE_REQUESTED')`);
    } else {
      params.push(String(status));
      conditions.push(`a.status = $${params.length}`);
    }
  }
  if (severity && severity !== 'ALL') {
    params.push(String(severity));
    conditions.push(`a.severity = $${params.length}`);
  }
  if (ota && ota !== 'ALL') {
    params.push(String(ota));
    conditions.push(`(a.other_ota_name = $${params.length} OR a.booking_ota_name = $${params.length})`);
  }
  if (attribute && attribute !== 'ALL') {
    params.push(String(attribute));
    conditions.push(`a.attribute_name = $${params.length}`);
  }
  if (propertyId && parsePositiveInt(propertyId)) {
    params.push(parsePositiveInt(propertyId));
    conditions.push(`a.property_id = $${params.length}`);
  }
  if (q && String(q).trim()) {
    params.push(`%${String(q).trim()}%`);
    conditions.push(`(a.room_name ILIKE $${params.length} OR a.mismatch_description ILIKE $${params.length} OR a.attribute_name ILIKE $${params.length})`);
  }

  const whereClause = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const result = await pool.query(
    `SELECT a.alert_id, a.property_id, p.property_name, a.canonical_room_id, a.ota_room_id,
            a.room_name, a.attribute_name,
            COALESCE(a.reference_value, a.booking_value) AS reference_value,
            COALESCE(a.detected_value, a.other_ota_value) AS detected_value,
            a.booking_value, a.other_ota_value,
            a.booking_ota_name, a.other_ota_name,
            a.severity, a.mismatch_description, a.notes,
            a.detected_at, a.updated_at, a.status, a.resolved_at,
            (
              SELECT json_build_object(
                'update_id', u.update_id,
                'update_status', u.update_status,
                'requested_value', u.requested_value,
                'ota_platform', u.ota_platform,
                'action_type', u.action_type,
                'initiated_at', u.initiated_at,
                'verified_at', u.verified_at
              )
              FROM update_history u
              WHERE u.alert_id = a.alert_id
              ORDER BY u.initiated_at DESC
              LIMIT 1
            ) AS latest_update
       FROM alerts a
       JOIN properties p ON p.property_id = a.property_id
       ${whereClause}
      ORDER BY
        CASE a.status
          WHEN 'OPEN' THEN 0
          WHEN 'UNDER_REVIEW' THEN 1
          WHEN 'UPDATE_REQUESTED' THEN 2
          WHEN 'RESOLVED' THEN 3
          ELSE 4
        END,
        CASE a.severity
          WHEN 'HIGH' THEN 0
          WHEN 'MEDIUM' THEN 1
          WHEN 'LOW' THEN 2
          ELSE 3
        END,
        a.detected_at DESC`,
    params
  );
  res.json(result.rows);
}));

app.patch('/api/alerts/:id', asyncRoute(async (req, res) => {
  const alertId = parsePositiveInt(req.params.id);
  const { status, notes } = req.body || {};
  if (!alertId) return res.status(400).json({ error: 'Alert id must be a positive integer.' });
  if (status && !ALLOWED_ALERT_STATUSES.includes(status)) {
    return res.status(400).json({ error: 'Invalid alert status.' });
  }

  const result = await pool.query(
    `UPDATE alerts
        SET status = COALESCE($2, status),
            notes = CASE WHEN $3::text IS NOT NULL THEN $3::text ELSE notes END,
            resolved_at = CASE
              WHEN $2 = 'RESOLVED' THEN COALESCE(resolved_at, NOW())
              WHEN $2 IN ('OPEN', 'UNDER_REVIEW', 'UPDATE_REQUESTED') THEN NULL
              ELSE resolved_at
            END,
            updated_at = NOW()
      WHERE alert_id = $1
      RETURNING *`,
    [alertId, status || null, typeof notes === 'string' ? notes.trim() : null]
  );
  if (result.rowCount === 0) return res.status(404).json({ error: 'Alert not found.' });
  res.json(result.rows[0]);
}));

app.post('/api/alerts/:id/request-update', asyncRoute(async (req, res) => {
  const alertId = parsePositiveInt(req.params.id);
  if (!alertId) return res.status(400).json({ error: 'Invalid alert ID.' });

  const {
    requestedValue,
    otaPlatform,
    actionType = 'MANUAL_OTA_UPDATE',
    initiatedBy = 'Property Manager',
    notes = '',
  } = req.body || {};

  if (!['MANUAL_OTA_UPDATE', 'AUTOMATED_UPDATE', 'REFERENCE_ADJUSTMENT'].includes(actionType)) {
    return res.status(400).json({ error: 'Invalid actionType.' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const alertRes = await client.query('SELECT * FROM alerts WHERE alert_id = $1', [alertId]);
    if (alertRes.rowCount === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Alert not found.' });
    }
    const alert = alertRes.rows[0];
    const targetOta = otaPlatform || alert.other_ota_name;
    const prevVal = alert.detected_value ?? alert.other_ota_value;
    const reqVal = requestedValue !== undefined ? requestedValue : (alert.reference_value ?? alert.booking_value);

    const updateStatus = actionType === 'MANUAL_OTA_UPDATE'
      ? 'MANUAL_ACTION_REQUIRED'
      : 'SUBMITTED';

    const updateRes = await client.query(
      `INSERT INTO update_history
         (alert_id, previous_value, requested_value, ota_platform, action_type, update_status, initiated_by, notes)
       VALUES ($1, $2::jsonb, $3::jsonb, $4, $5, $6, $7, $8)
       RETURNING *`,
      [
        alertId,
        JSON.stringify(prevVal),
        JSON.stringify(reqVal),
        targetOta,
        actionType,
        updateStatus,
        String(initiatedBy).slice(0, 100),
        String(notes || `Authorised update initiated for ${targetOta}. Verification requires a subsequent fresh extraction.`).slice(0, 1000),
      ]
    );

    const updatedAlert = await client.query(
      `UPDATE alerts
          SET status = 'UPDATE_REQUESTED',
              updated_at = NOW()
        WHERE alert_id = $1
        RETURNING *`,
      [alertId]
    );

    // If user chose to adjust the Central Reference instead of the OTA listing
    if (actionType === 'REFERENCE_ADJUSTMENT' && alert.canonical_room_id) {
      const colMap = {
        max_guests: 'max_guests',
        max_adults: 'max_adults',
        max_children: 'max_children',
        max_infants: 'max_infants',
        room_inventory: 'room_inventory',
      };
      const col = colMap[alert.attribute_name];
      if (col && Number.isFinite(Number(reqVal))) {
        await client.query(
          `UPDATE canonical_rooms
              SET ${col} = $2, reference_approved = TRUE, approved_by = $3, approved_at = NOW(), updated_at = NOW()
            WHERE canonical_room_id = $1`,
          [alert.canonical_room_id, Number(reqVal), String(initiatedBy).slice(0, 100)]
        );
      }
      await client.query(
        `UPDATE update_history SET update_status = 'VERIFIED', verified_at = NOW() WHERE update_id = $1`,
        [updateRes.rows[0].update_id]
      );
      await client.query(
        `UPDATE alerts SET status = 'RESOLVED', resolved_at = NOW(), updated_at = NOW() WHERE alert_id = $1`,
        [alertId]
      );
    }

    await client.query('COMMIT');
    res.json({
      alert: updatedAlert.rows[0],
      update: updateRes.rows[0],
      message: actionType === 'MANUAL_OTA_UPDATE'
        ? `Manual update requested for ${targetOta}. After editing the OTA Extranet, run verification to resolve.`
        : actionType === 'REFERENCE_ADJUSTMENT'
          ? 'Central Reference updated and verified.'
          : `Update request submitted for ${targetOta}. Verification pending fresh extraction.`,
    });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}));

app.post('/api/alerts/:id/verify', asyncRoute(async (req, res) => {
  const alertId = parsePositiveInt(req.params.id);
  if (!alertId) return res.status(400).json({ error: 'Invalid alert ID.' });
  const confirmVerified = req.body?.confirmVerified === true;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const alertRes = await client.query('SELECT * FROM alerts WHERE alert_id = $1', [alertId]);
    if (alertRes.rowCount === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Alert not found.' });
    }
    const alert = alertRes.rows[0];
    if (!confirmVerified) {
      await client.query('ROLLBACK');
      const comparison = await runComparisons(pool, { triggerVerification: true });
      return res.json({
        verified: comparison.verifiedCount > 0,
        comparison,
        message: comparison.verifiedCount > 0
          ? 'Verification succeeded against latest extraction.'
          : 'Latest extraction still differs from the target value. Update the OTA listing and re-extract before resolving.',
      });
    }

    await client.query(
      `UPDATE update_history
          SET update_status = 'VERIFIED',
              verified_at = NOW()
        WHERE update_id = (
          SELECT update_id FROM update_history WHERE alert_id = $1 ORDER BY initiated_at DESC LIMIT 1
        )`,
      [alertId]
    );
    const updated = await client.query(
      `UPDATE alerts
          SET status = 'RESOLVED',
              resolved_at = NOW(),
              updated_at = NOW(),
              notes = COALESCE(notes || E'\n', '') || 'Manually confirmed verified by operator.'
        WHERE alert_id = $1
        RETURNING *`,
      [alertId]
    );
    await client.query('COMMIT');
    res.json({ verified: true, alert: updated.rows[0] });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}));

// ── Update History ─────────────────────────────────────────────────────────
app.get('/api/updates', asyncRoute(async (_req, res) => {
  const result = await pool.query(`
    SELECT u.update_id, u.alert_id, u.previous_value, u.requested_value,
           u.ota_platform, u.action_type, u.update_status, u.initiated_by,
           u.notes, u.initiated_at, u.verified_at, u.verification_extraction_id,
           a.room_name, a.attribute_name, a.status AS alert_status, a.severity,
           p.property_name
      FROM update_history u
      JOIN alerts a ON a.alert_id = u.alert_id
      JOIN properties p ON p.property_id = a.property_id
     ORDER BY u.initiated_at DESC
     LIMIT 100
  `);
  res.json(result.rows);
}));

// ── Extractions & Scheduler ────────────────────────────────────────────────
app.get('/api/extractions', asyncRoute(async (req, res) => {
  const includeHistory = req.query.history === 'true';
  if (includeHistory) {
    const result = await pool.query(`
      SELECT e.extraction_id, p.property_id, p.property_name, s.ota_id, s.ota_name,
             e.extracted_at, e.extraction_status, e.trigger_type, e.total_rooms_found,
             e.error_message, e.duration_ms, e.source_url, e.created_at
        FROM extraction_runs e
        JOIN properties p ON p.property_id = e.property_id
        JOIN ota_sources s ON s.ota_id = e.ota_id
       ORDER BY e.extracted_at DESC, e.extraction_id DESC
       LIMIT 50
    `);
    return res.json(result.rows);
  }

  const result = await pool.query(`
    SELECT DISTINCT ON (e.property_id, e.ota_id)
           e.extraction_id, p.property_id, p.property_name,
           s.ota_id, s.ota_name, e.extracted_at, e.extraction_status,
           e.trigger_type, e.total_rooms_found, e.duration_ms, e.source_url
      FROM extraction_runs e
      JOIN properties p ON p.property_id = e.property_id
      JOIN ota_sources s ON s.ota_id = e.ota_id
     WHERE e.extraction_status = 'SUCCESS'
     ORDER BY e.property_id, e.ota_id, e.extracted_at DESC, e.extraction_id DESC
  `);
  res.json(result.rows);
}));

app.get('/api/extractions/:id/payload', asyncRoute(async (req, res) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) return res.status(400).json({ error: 'Invalid extraction ID.' });
  const result = await pool.query(
    `SELECT e.extraction_id, e.extracted_at, e.extraction_status, e.trigger_type,
            e.total_rooms_found, e.error_message, e.raw_payload,
            s.ota_name, p.property_name
       FROM extraction_runs e
       JOIN ota_sources s ON s.ota_id = e.ota_id
       JOIN properties p ON p.property_id = e.property_id
      WHERE e.extraction_id = $1`,
    [id]
  );
  if (result.rowCount === 0) return res.status(404).json({ error: 'Extraction run not found.' });
  res.json(result.rows[0]);
}));

app.post('/api/extractions/run', asyncRoute(async (req, res) => {
  try {
    const result = await scheduler.triggerRun('MANUAL', {
      compareAfter: req.body?.compareAfter !== false,
      saveBackup: req.body?.saveBackup === true,
    });
    res.json({
      message: result.ingestion.duplicate
        ? 'Extraction completed — payload unchanged from last run.'
        : `Extracted and ingested ${result.ingestion.roomCount} rooms from Booking.com.`,
      ...result,
    });
  } catch (error) {
    res.status(error.statusCode || 500).json({ error: error.message });
  }
}));

app.post('/api/extractions/import-json', asyncRoute(async (req, res) => {
  const runCompare = req.body?.compareAfter !== false;
  let ingestion;
  if (req.body?.payload && typeof req.body.payload === 'object') {
    ingestion = await ingestPayload(req.body.payload, { triggerType: 'FILE_IMPORT' });
  } else {
    ingestion = await ingestJson(DEFAULT_JSON_PATH, { triggerType: 'FILE_IMPORT' });
  }

  const comparison = runCompare ? await runComparisons(pool, { triggerVerification: true }) : null;
  res.json({
    message: ingestion.duplicate
      ? `JSON payload already ingested (${ingestion.roomCount} rooms).`
      : `Ingested ${ingestion.roomCount} rooms from ${ingestion.otaName}.`,
    ingestion,
    comparison,
  });
}));

app.get('/api/scheduler', (_req, res) => {
  res.json(scheduler.getStatus());
});

app.patch('/api/scheduler', asyncRoute(async (req, res) => {
  const status = await scheduler.updateConfig(req.body || {});
  res.json(status);
}));

// ── Comparison Rules ───────────────────────────────────────────────────────
app.get('/api/rules', asyncRoute(async (_req, res) => {
  const result = await pool.query(
    'SELECT * FROM comparison_rules ORDER BY rule_id'
  );
  res.json(result.rows);
}));

app.patch('/api/rules/:attributeName', asyncRoute(async (req, res) => {
  const attr = String(req.params.attributeName || '').trim();
  const { enabled, severity, alert_on_mismatch, alert_on_missing } = req.body || {};
  if (severity && !ALLOWED_SEVERITIES.includes(severity)) {
    return res.status(400).json({ error: 'Severity must be HIGH, MEDIUM, LOW, or INFO.' });
  }

  const result = await pool.query(
    `UPDATE comparison_rules
        SET enabled = COALESCE($2, enabled),
            severity = COALESCE($3, severity),
            alert_on_mismatch = COALESCE($4, alert_on_mismatch),
            alert_on_missing = COALESCE($5, alert_on_missing),
            updated_at = NOW()
      WHERE attribute_name = $1
      RETURNING *`,
    [
      attr,
      typeof enabled === 'boolean' ? enabled : null,
      severity || null,
      typeof alert_on_mismatch === 'boolean' ? alert_on_mismatch : null,
      typeof alert_on_missing === 'boolean' ? alert_on_missing : null,
    ]
  );
  if (result.rowCount === 0) return res.status(404).json({ error: 'Rule not found.' });
  res.json(result.rows[0]);
}));

// ── Error Handling ─────────────────────────────────────────────────────────
app.use('/api', (_req, res) => res.status(404).json({ error: 'API endpoint not found.' }));
app.use((error, _req, res, _next) => {
  if (error instanceof SyntaxError && error.status === 400 && 'body' in error) {
    return res.status(400).json({ error: 'Request body must be valid JSON.' });
  }
  console.error('API request failed:', error.message);
  res.status(500).json({ error: error.message || 'Request failed. Check the server log for details.' });
});

const port = Number(process.env.PORT || 3000);
const server = app.listen(port, async () => {
  await scheduler.init();
  console.log(`OTA Extranet Monitor listening at http://localhost:${port}`);
});

async function shutdown() {
  scheduler.stop();
  server.close(async () => {
    await pool.end();
    process.exit(0);
  });
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
