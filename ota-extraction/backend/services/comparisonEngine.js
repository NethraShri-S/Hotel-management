const crypto = require('node:crypto');

const ATTRIBUTE_FIELDS = [
  ['room_name', 'room_name'],
  ['max_guests', 'max_guests'],
  ['max_adults', 'max_adults'],
  ['max_children', 'max_children'],
  ['max_infants', 'max_infants'],
  ['room_inventory', 'room_inventory'],
];

async function loadRules(client) {
  const res = await client.query(
    `SELECT attribute_name, display_label, enabled, severity, alert_on_mismatch, alert_on_missing
       FROM comparison_rules`
  );
  const map = new Map();
  for (const row of res.rows) {
    map.set(row.attribute_name, row);
  }
  return map;
}

async function latestRooms(client, propertyId) {
  const result = await client.query(
    `WITH latest AS (
       SELECT DISTINCT ON (e.ota_id) e.ota_id, e.extraction_id, s.ota_name
         FROM extraction_runs e
         JOIN ota_sources s ON s.ota_id = e.ota_id
        WHERE e.property_id = $1
          AND e.extraction_status = 'SUCCESS'
        ORDER BY e.ota_id, e.extracted_at DESC, e.extraction_id DESC
     )
     SELECT r.room_id, r.room_name, r.external_room_id, r.max_guests, r.max_adults,
            r.max_children, r.max_infants, r.room_inventory, r.missing_photo_notice,
            l.ota_id, l.ota_name, c.canonical_room_id, c.internal_room_name,
            c.max_guests AS ref_max_guests, c.max_adults AS ref_max_adults,
            c.max_children AS ref_max_children, c.max_infants AS ref_max_infants,
            c.room_inventory AS ref_room_inventory, c.reference_approved
       FROM latest l
       JOIN ota_rooms r ON r.extraction_id = l.extraction_id
       LEFT JOIN room_mappings m ON m.room_id = r.room_id
       LEFT JOIN canonical_rooms c ON c.canonical_room_id = m.canonical_room_id
      ORDER BY l.ota_name, r.room_name, r.room_id`,
    [propertyId]
  );

  return result.rows;
}

async function syncBookingBaseline(client, propertyId, extractionId = null) {
  const result = await client.query(
    `WITH latest_booking AS (
       SELECT e.extraction_id
         FROM extraction_runs e
         JOIN ota_sources s ON s.ota_id = e.ota_id
        WHERE e.property_id = $1
          AND lower(s.ota_name) = lower('Booking.com')
          AND e.extraction_status = 'SUCCESS'
          AND ($2::bigint IS NULL OR e.extraction_id = $2::bigint)
        ORDER BY e.extracted_at DESC, e.extraction_id DESC
        LIMIT 1
     )
     SELECT r.room_id, r.room_name, r.max_guests, r.max_adults,
            r.max_children, r.max_infants, r.room_inventory,
            r.external_room_id, r.extra_attributes
       FROM latest_booking l
       JOIN ota_rooms r ON r.extraction_id = l.extraction_id
      WHERE r.room_name IS NOT NULL`,
    [propertyId, extractionId]
  );

  for (const room of result.rows) {
    const canonicalResult = await client.query(
      `INSERT INTO canonical_rooms
         (property_id, internal_room_name, max_guests, max_adults,
          max_children, max_infants, room_inventory, reference_attributes,
          reference_approved, approved_by, approved_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, TRUE,
               'Booking.com extraction', NOW(), NOW())
       ON CONFLICT (property_id, internal_room_name) DO UPDATE SET
         max_guests = EXCLUDED.max_guests,
         max_adults = EXCLUDED.max_adults,
         max_children = EXCLUDED.max_children,
         max_infants = EXCLUDED.max_infants,
         room_inventory = EXCLUDED.room_inventory,
         reference_attributes = EXCLUDED.reference_attributes,
         reference_approved = TRUE,
         approved_by = EXCLUDED.approved_by,
         approved_at = EXCLUDED.approved_at,
         updated_at = EXCLUDED.updated_at
       RETURNING canonical_room_id`,
      [
        propertyId,
        room.room_name,
        room.max_guests,
        room.max_adults,
        room.max_children,
        room.max_infants,
        room.room_inventory,
        JSON.stringify({
          source: 'Booking.com',
          externalRoomId: room.external_room_id,
          ...(room.extra_attributes || {}),
        }),
      ]
    );

    await client.query(
      `INSERT INTO room_mappings (canonical_room_id, room_id, mapping_method, mapping_status, confidence)
       VALUES ($1, $2, 'AUTO', 'MAPPED', 1)
       ON CONFLICT (room_id) DO UPDATE SET
         canonical_room_id = EXCLUDED.canonical_room_id,
         mapping_method = EXCLUDED.mapping_method,
         mapping_status = EXCLUDED.mapping_status,
         confidence = EXCLUDED.confidence,
         updated_at = NOW()`,
      [canonicalResult.rows[0].canonical_room_id, room.room_id]
    );
  }
}

async function ensureBookingCanonicalMappings(client, propertyId) {
  await syncBookingBaseline(client, propertyId);
}

async function saveComparison(client, canonicalRoomId, attributeName, values, status, referenceValue, scope) {
  const result = await client.query(
    `INSERT INTO comparison_results
       (canonical_room_id, attribute_name, compared_values, reference_value, comparison_scope, comparison_status)
     VALUES ($1, $2, $3::jsonb, $4::jsonb, $5, $6)
     RETURNING comparison_id`,
    [
      canonicalRoomId,
      attributeName,
      JSON.stringify(values),
      referenceValue === undefined ? null : JSON.stringify(referenceValue),
      scope,
      status,
    ]
  );
  return result.rows[0].comparison_id;
}

function makeDiscrepancyKey(parts) {
  return crypto.createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

function valuesEqual(a, b) {
  if (a === null || a === undefined || b === null || b === undefined) return false;
  if (typeof a === 'number' && typeof b === 'number') return a === b;
  return String(a).trim().toLowerCase() === String(b).trim().toLowerCase();
}

async function createAlertIfNew(client, {
  propertyId,
  canonicalRoom,
  otaRoomId = null,
  comparisonId,
  attributeName,
  referenceValue,
  detectedValue,
  primaryOtaName,
  otherOtaName,
  severity,
  description,
  discrepancyKey,
}) {
  const res = await client.query(
    `INSERT INTO alerts
       (property_id, canonical_room_id, ota_room_id, comparison_id, room_name, attribute_name,
        reference_value, detected_value, booking_value, other_ota_value,
        booking_ota_name, other_ota_name, severity, mismatch_description, discrepancy_key)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9::jsonb, $10::jsonb, $11, $12, $13, $14, $15)
     ON CONFLICT (discrepancy_key) WHERE status IN ('OPEN', 'UNDER_REVIEW', 'UPDATE_REQUESTED')
     DO NOTHING
     RETURNING alert_id`,
    [
      propertyId,
      canonicalRoom.canonical_room_id,
      otaRoomId,
      comparisonId,
      canonicalRoom.internal_room_name,
      attributeName,
      referenceValue === undefined ? null : JSON.stringify(referenceValue),
      detectedValue === undefined ? null : JSON.stringify(detectedValue),
      referenceValue === undefined ? null : JSON.stringify(referenceValue),
      detectedValue === undefined ? null : JSON.stringify(detectedValue),
      primaryOtaName,
      otherOtaName,
      severity || 'MEDIUM',
      description,
      discrepancyKey,
    ]
  );
  return res.rowCount > 0;
}

async function autoVerifyUpdatedAlerts(client, propertyId, canonicalRoom, attributeName, values, refValue, extractionId) {
  const pendingAlerts = await client.query(
    `SELECT a.alert_id, a.other_ota_name, a.booking_ota_name, u.update_id, u.requested_value
       FROM alerts a
       LEFT JOIN LATERAL (
         SELECT update_id, requested_value
           FROM update_history
          WHERE alert_id = a.alert_id
            AND update_status IN ('SUBMITTED', 'MANUAL_ACTION_REQUIRED', 'SUCCESS', 'PENDING_APPROVAL')
          ORDER BY initiated_at DESC
          LIMIT 1
       ) u ON TRUE
      WHERE a.property_id = $1
        AND a.canonical_room_id = $2
        AND a.attribute_name = $3
        AND a.status = 'UPDATE_REQUESTED'`,
    [propertyId, canonicalRoom.canonical_room_id, attributeName]
  );

  let verifiedCount = 0;
  for (const row of pendingAlerts.rows) {
    const otaVal = values[row.other_ota_name];
    const targetVal = row.requested_value !== null && row.requested_value !== undefined
      ? row.requested_value
      : refValue;

    if (otaVal !== undefined && otaVal !== null && targetVal !== undefined && targetVal !== null && valuesEqual(otaVal, targetVal)) {
      await client.query(
        `UPDATE alerts
            SET status = 'RESOLVED',
                resolved_at = NOW(),
                updated_at = NOW(),
                notes = COALESCE(notes || E'\n', '') || 'Auto-verified after fresh extraction matched target value (' || $2::text || ').'
          WHERE alert_id = $1`,
        [row.alert_id, String(targetVal)]
      );
      if (row.update_id) {
        await client.query(
          `UPDATE update_history
              SET update_status = 'VERIFIED',
                  verified_at = NOW(),
                  verification_extraction_id = $2
            WHERE update_id = $1`,
          [row.update_id, extractionId || null]
        );
      }
      verifiedCount += 1;
    }
  }
  return verifiedCount;
}

async function runForProperty(client, propertyId, rules, options = {}) {
  await ensureBookingCanonicalMappings(client, propertyId);
  const rooms = await latestRooms(client, propertyId);
  const groups = new Map();

  for (const room of rooms) {
    if (!room.canonical_room_id) continue;
    const key = String(room.canonical_room_id);
    if (!groups.has(key)) {
      groups.set(key, {
        canonicalRoomId: room.canonical_room_id,
        internalRoomName: room.internal_room_name,
        referenceApproved: Boolean(room.reference_approved),
        reference: {
          room_name: room.internal_room_name,
          max_guests: room.ref_max_guests,
          max_adults: room.ref_max_adults,
          max_children: room.ref_max_children,
          max_infants: room.ref_max_infants,
          room_inventory: room.ref_room_inventory,
        },
        rooms: [],
      });
    }
    groups.get(key).rooms.push(room);
  }

  let comparisonCount = 0;
  let matchCount = 0;
  let mismatchCount = 0;
  let missingCount = 0;
  let needsMappingCount = 0;
  let newAlertsCount = 0;
  let verifiedCount = 0;

  // Record unmapped non-Booking rooms
  for (const room of rooms) {
    if (room.canonical_room_id || room.ota_name.toLowerCase() === 'booking.com') continue;
    await saveComparison(
      client,
      null,
      'room_mapping',
      { ota: room.ota_name, roomId: room.room_id, roomName: room.room_name },
      'NEEDS_MAPPING',
      null,
      'CROSS_OTA'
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

    for (const [attributeName, fieldName] of ATTRIBUTE_FIELDS) {
      const rule = rules.get(attributeName) || {
        enabled: attributeName !== 'room_inventory' && attributeName !== 'room_name',
        severity: 'MEDIUM',
        alert_on_mismatch: attributeName !== 'room_inventory' && attributeName !== 'room_name',
        alert_on_missing: false,
      };

      const isInventoryOverride = attributeName === 'room_inventory' && options.compareInventory === true;
      const isEnabled = rule.enabled || isInventoryOverride;

      const values = {};
      for (const [otaName, room] of sources) {
        values[otaName] = room[fieldName] ?? null;
      }

      const rawRefVal = group.reference[fieldName];
      const hasApprovedRef = group.referenceApproved && rawRefVal !== null && rawRefVal !== undefined;
      const scope = hasApprovedRef ? (sources.size >= 2 ? 'BOTH' : 'REFERENCE') : 'CROSS_OTA';

      let status;
      const valueEntries = Object.entries(values);
      const nonNullEntries = valueEntries.filter(([, v]) => v !== null && v !== undefined);
      const nullEntries = valueEntries.filter(([, v]) => v === null || v === undefined);

      if (!isEnabled) {
        status = 'NOT_COMPARABLE';
      } else if (hasApprovedRef) {
        if (nonNullEntries.length === 0) {
          status = 'MISSING';
        } else if (nullEntries.length > 0 && rule.alert_on_missing) {
          status = 'MISSING';
        } else if (nonNullEntries.some(([, v]) => !valuesEqual(v, rawRefVal))) {
          status = 'MISMATCH';
        } else if (nullEntries.length > 0) {
          status = 'MISSING';
        } else {
          status = 'MATCH';
        }
      } else if (sources.size < 2) {
        status = 'PENDING';
      } else if (nullEntries.length > 0) {
        status = rule.alert_on_missing ? 'MISSING' : 'NOT_COMPARABLE';
      } else {
        const firstVal = nonNullEntries[0][1];
        const allEqual = nonNullEntries.every(([, v]) => valuesEqual(v, firstVal));
        status = allEqual ? 'MATCH' : 'MISMATCH';
      }

      const comparisonId = await saveComparison(
        client,
        group.canonicalRoomId,
        attributeName,
        values,
        status,
        hasApprovedRef ? rawRefVal : null,
        scope
      );
      comparisonCount += 1;

      if (status === 'MATCH') matchCount += 1;
      if (status === 'MISSING') missingCount += 1;

      // Auto-verify alerts in UPDATE_REQUESTED status if resolved
      if (options.triggerVerification !== false) {
        verifiedCount += await autoVerifyUpdatedAlerts(
          client,
          propertyId,
          canonicalRoom,
          attributeName,
          values,
          hasApprovedRef ? rawRefVal : null,
          options.extractionId || null
        );
      }

      const shouldAlertMismatch = status === 'MISMATCH' && (rule.alert_on_mismatch || isInventoryOverride);
      const shouldAlertMissing = status === 'MISSING' && rule.alert_on_missing;

      if (shouldAlertMismatch) {
        mismatchCount += 1;
        if (hasApprovedRef) {
          for (const [otaName, val] of nonNullEntries) {
            if (!valuesEqual(val, rawRefVal)) {
              const roomRec = sources.get(otaName);
              const created = await createAlertIfNew(client, {
                propertyId,
                canonicalRoom,
                otaRoomId: roomRec?.room_id || null,
                comparisonId,
                attributeName,
                referenceValue: rawRefVal,
                detectedValue: val,
                primaryOtaName: 'Central Reference',
                otherOtaName: otaName,
                severity: rule.severity,
                description: `Central Reference expects ${JSON.stringify(rawRefVal)} while ${otaName} reports ${JSON.stringify(val)}.`,
                discrepancyKey: makeDiscrepancyKey([
                  propertyId,
                  group.canonicalRoomId,
                  attributeName,
                  'REF',
                  rawRefVal,
                  otaName,
                  val,
                ]),
              });
              if (created) newAlertsCount += 1;
            }
          }
        } else {
          for (let i = 0; i < nonNullEntries.length; i += 1) {
            for (let j = i + 1; j < nonNullEntries.length; j += 1) {
              const [firstOta, firstVal] = nonNullEntries[i];
              const [secondOta, secondVal] = nonNullEntries[j];
              if (!valuesEqual(firstVal, secondVal)) {
                const roomRec = sources.get(secondOta);
                const created = await createAlertIfNew(client, {
                  propertyId,
                  canonicalRoom,
                  otaRoomId: roomRec?.room_id || null,
                  comparisonId,
                  attributeName,
                  referenceValue: firstVal,
                  detectedValue: secondVal,
                  primaryOtaName: firstOta,
                  otherOtaName: secondOta,
                  severity: rule.severity,
                  description: `${firstOta} reports ${JSON.stringify(firstVal)} while ${secondOta} reports ${JSON.stringify(secondVal)}.`,
                  discrepancyKey: makeDiscrepancyKey([
                    propertyId,
                    group.canonicalRoomId,
                    attributeName,
                    firstOta,
                    firstVal,
                    secondOta,
                    secondVal,
                  ]),
                });
                if (created) newAlertsCount += 1;
              }
            }
          }
        }
      } else if (status === 'MISMATCH') {
        mismatchCount += 1;
      }

      if (shouldAlertMissing) {
        for (const [otaName] of nullEntries) {
          const roomRec = sources.get(otaName);
          const created = await createAlertIfNew(client, {
            propertyId,
            canonicalRoom,
            otaRoomId: roomRec?.room_id || null,
            comparisonId,
            attributeName,
            referenceValue: hasApprovedRef ? rawRefVal : null,
            detectedValue: null,
            primaryOtaName: hasApprovedRef ? 'Central Reference' : 'Expected Schema',
            otherOtaName: otaName,
            severity: rule.severity,
            description: `${otaName} is missing attribute "${attributeName}".`,
            discrepancyKey: makeDiscrepancyKey([
              propertyId,
              group.canonicalRoomId,
              attributeName,
              'MISSING',
              otaName,
            ]),
          });
          if (created) newAlertsCount += 1;
        }
      }
    }
  }

  return {
    comparisonCount,
    matchCount,
    mismatchCount,
    missingCount,
    needsMappingCount,
    newAlertsCount,
    verifiedCount,
  };
}

async function runComparisons(pool, options = {}) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const rules = await loadRules(client);
    const properties = await client.query('SELECT property_id FROM properties ORDER BY property_id');
    const totals = {
      comparisonCount: 0,
      matchCount: 0,
      mismatchCount: 0,
      missingCount: 0,
      needsMappingCount: 0,
      newAlertsCount: 0,
      verifiedCount: 0,
    };

    for (const property of properties.rows) {
      const result = await runForProperty(client, property.property_id, rules, options);
      totals.comparisonCount += result.comparisonCount;
      totals.matchCount += result.matchCount;
      totals.mismatchCount += result.mismatchCount;
      totals.missingCount += result.missingCount;
      totals.needsMappingCount += result.needsMappingCount;
      totals.newAlertsCount += result.newAlertsCount;
      totals.verifiedCount += result.verifiedCount;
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

module.exports = { runComparisons, syncBookingBaseline };
