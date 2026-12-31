const pool = require('./connection');

const DEFAULT_RULES = [
  {
    attribute_name: 'room_name',
    display_label: 'Room Name',
    enabled: false,
    severity: 'LOW',
    alert_on_mismatch: false,
    alert_on_missing: false,
    description: 'OTA display names may differ slightly (e.g. Standard Queen Room vs Queen Standard). Enable only for strict naming checks.',
  },
  {
    attribute_name: 'max_guests',
    display_label: 'Maximum Guests',
    enabled: true,
    severity: 'HIGH',
    alert_on_mismatch: true,
    alert_on_missing: true,
    description: 'Total guest occupancy limit must match across the approved reference and all mapped OTA channels.',
  },
  {
    attribute_name: 'max_adults',
    display_label: 'Maximum Adults',
    enabled: true,
    severity: 'HIGH',
    alert_on_mismatch: true,
    alert_on_missing: true,
    description: 'Adult occupancy limit affects pricing, eligibility, and guest expectations.',
  },
  {
    attribute_name: 'max_children',
    display_label: 'Maximum Children',
    enabled: true,
    severity: 'MEDIUM',
    alert_on_mismatch: true,
    alert_on_missing: false,
    description: 'Child occupancy mismatch can lead to unexpected family booking issues.',
  },
  {
    attribute_name: 'max_infants',
    display_label: 'Maximum Infants',
    enabled: true,
    severity: 'MEDIUM',
    alert_on_mismatch: true,
    alert_on_missing: false,
    description: 'Infant/crib allowance should stay aligned with property policy.',
  },
  {
    attribute_name: 'room_inventory',
    display_label: 'Room Inventory',
    enabled: false,
    severity: 'LOW',
    alert_on_mismatch: false,
    alert_on_missing: false,
    description: 'Inventory often differs legitimately across OTAs due to bookings and channel allocations. Enable when performing audit checks.',
  },
];

async function runMigrations(client) {
  // Properties
  await client.query(`
    ALTER TABLE properties
      ADD COLUMN IF NOT EXISTS external_property_code TEXT;
  `);

  // Extraction runs
  await client.query(`
    ALTER TABLE extraction_runs
      ADD COLUMN IF NOT EXISTS extraction_status TEXT NOT NULL DEFAULT 'SUCCESS',
      ADD COLUMN IF NOT EXISTS trigger_type TEXT NOT NULL DEFAULT 'MANUAL',
      ADD COLUMN IF NOT EXISTS error_message TEXT,
      ADD COLUMN IF NOT EXISTS duration_ms INTEGER,
      ADD COLUMN IF NOT EXISTS source_url TEXT;
  `);

  // OTA rooms
  await client.query(`
    ALTER TABLE ota_rooms
      ADD COLUMN IF NOT EXISTS missing_photo_notice BOOLEAN NOT NULL DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS extra_attributes JSONB NOT NULL DEFAULT '{}'::jsonb;
  `);

  // Backfill missing_photo_notice from existing raw_details
  await client.query(`
    UPDATE ota_rooms
       SET missing_photo_notice = TRUE
     WHERE missing_photo_notice = FALSE
       AND raw_details::text ILIKE '%Forgot to add a photo%';
  `);

  // Canonical rooms (Centralised reference)
  await client.query(`
    ALTER TABLE canonical_rooms
      ADD COLUMN IF NOT EXISTS max_guests INTEGER,
      ADD COLUMN IF NOT EXISTS max_adults INTEGER,
      ADD COLUMN IF NOT EXISTS max_children INTEGER,
      ADD COLUMN IF NOT EXISTS max_infants INTEGER,
      ADD COLUMN IF NOT EXISTS room_inventory INTEGER,
      ADD COLUMN IF NOT EXISTS reference_attributes JSONB NOT NULL DEFAULT '{}'::jsonb,
      ADD COLUMN IF NOT EXISTS reference_approved BOOLEAN NOT NULL DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS approved_by TEXT,
      ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
  `);

  // Room mappings
  await client.query(`
    ALTER TABLE room_mappings
      ADD COLUMN IF NOT EXISTS mapping_status TEXT NOT NULL DEFAULT 'MAPPED',
      ADD COLUMN IF NOT EXISTS reviewed_by TEXT,
      ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
  `);

  // Comparison results
  await client.query(`
    ALTER TABLE comparison_results
      ADD COLUMN IF NOT EXISTS reference_value JSONB,
      ADD COLUMN IF NOT EXISTS comparison_scope TEXT NOT NULL DEFAULT 'CROSS_OTA';
  `);

  await client.query(`
    ALTER TABLE comparison_results
      DROP CONSTRAINT IF EXISTS comparison_results_comparison_status_check;
    ALTER TABLE comparison_results
      ADD CONSTRAINT comparison_results_comparison_status_check CHECK (
        comparison_status IN (
          'MATCH', 'MISMATCH', 'NOT_COMPARABLE', 'NEEDS_MAPPING', 'PENDING', 'MISSING'
        )
      );
  `);

  // Alerts
  await client.query(`
    ALTER TABLE alerts
      ADD COLUMN IF NOT EXISTS ota_room_id BIGINT REFERENCES ota_rooms(room_id) ON DELETE SET NULL,
      ADD COLUMN IF NOT EXISTS severity TEXT NOT NULL DEFAULT 'MEDIUM',
      ADD COLUMN IF NOT EXISTS reference_value JSONB,
      ADD COLUMN IF NOT EXISTS detected_value JSONB,
      ADD COLUMN IF NOT EXISTS notes TEXT,
      ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
  `);

  await client.query(`
    ALTER TABLE alerts
      DROP CONSTRAINT IF EXISTS alerts_status_check;
    ALTER TABLE alerts
      ADD CONSTRAINT alerts_status_check CHECK (
        status IN ('OPEN', 'UNDER_REVIEW', 'UPDATE_REQUESTED', 'RESOLVED', 'DISMISSED')
      );
  `);

  await client.query(`
    ALTER TABLE alerts
      DROP CONSTRAINT IF EXISTS alerts_severity_check;
    ALTER TABLE alerts
      ADD CONSTRAINT alerts_severity_check CHECK (
        severity IN ('HIGH', 'MEDIUM', 'LOW', 'INFO')
      );
  `);

  await client.query(`
    DROP INDEX IF EXISTS alerts_one_open_discrepancy_idx;
    CREATE UNIQUE INDEX IF NOT EXISTS alerts_one_open_discrepancy_idx
      ON alerts (discrepancy_key)
      WHERE status IN ('OPEN', 'UNDER_REVIEW', 'UPDATE_REQUESTED');
  `);

  // Update history table
  await client.query(`
    CREATE TABLE IF NOT EXISTS update_history (
      update_id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      alert_id BIGINT NOT NULL REFERENCES alerts(alert_id) ON DELETE CASCADE,
      previous_value JSONB,
      requested_value JSONB,
      ota_platform TEXT NOT NULL,
      action_type TEXT NOT NULL DEFAULT 'MANUAL_OTA_UPDATE' CHECK (
        action_type IN ('MANUAL_OTA_UPDATE', 'AUTOMATED_UPDATE', 'REFERENCE_ADJUSTMENT')
      ),
      update_status TEXT NOT NULL DEFAULT 'PENDING_APPROVAL' CHECK (
        update_status IN (
          'PENDING_APPROVAL', 'SUBMITTED', 'MANUAL_ACTION_REQUIRED',
          'SUCCESS', 'VERIFIED', 'FAILED'
        )
      ),
      initiated_by TEXT NOT NULL DEFAULT 'Dashboard User',
      notes TEXT,
      verification_extraction_id BIGINT REFERENCES extraction_runs(extraction_id) ON DELETE SET NULL,
      initiated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      verified_at TIMESTAMPTZ
    );
    CREATE INDEX IF NOT EXISTS update_history_alert_idx
      ON update_history (alert_id, initiated_at DESC);
  `);

  // Comparison rules table
  await client.query(`
    CREATE TABLE IF NOT EXISTS comparison_rules (
      rule_id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      attribute_name TEXT NOT NULL UNIQUE,
      display_label TEXT NOT NULL,
      enabled BOOLEAN NOT NULL DEFAULT TRUE,
      severity TEXT NOT NULL DEFAULT 'MEDIUM' CHECK (
        severity IN ('HIGH', 'MEDIUM', 'LOW', 'INFO')
      ),
      alert_on_mismatch BOOLEAN NOT NULL DEFAULT TRUE,
      alert_on_missing BOOLEAN NOT NULL DEFAULT FALSE,
      description TEXT,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  for (const rule of DEFAULT_RULES) {
    await client.query(
      `INSERT INTO comparison_rules
        (attribute_name, display_label, enabled, severity, alert_on_mismatch, alert_on_missing, description)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (attribute_name) DO NOTHING`,
      [
        rule.attribute_name,
        rule.display_label,
        rule.enabled,
        rule.severity,
        rule.alert_on_mismatch,
        rule.alert_on_missing,
        rule.description,
      ]
    );
  }

  // Scheduler settings table
  await client.query(`
    CREATE TABLE IF NOT EXISTS scheduler_settings (
      setting_id INTEGER PRIMARY KEY CHECK (setting_id = 1),
      enabled BOOLEAN NOT NULL DEFAULT TRUE,
      interval_minutes INTEGER NOT NULL DEFAULT 60 CHECK (interval_minutes >= 5),
      inventory_interval_minutes INTEGER NOT NULL DEFAULT 30 CHECK (inventory_interval_minutes >= 5),
      compare_after_extraction BOOLEAN NOT NULL DEFAULT TRUE,
      last_run_at TIMESTAMPTZ,
      next_run_at TIMESTAMPTZ,
      last_status TEXT,
      last_error TEXT,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    INSERT INTO scheduler_settings (setting_id, enabled, interval_minutes, next_run_at)
    VALUES (1, TRUE, 60, NOW() + INTERVAL '1 hour')
    ON CONFLICT (setting_id) DO NOTHING;

    UPDATE scheduler_settings
       SET interval_minutes = 60,
           next_run_at = CASE
             WHEN enabled THEN COALESCE(next_run_at, NOW() + INTERVAL '1 hour')
             ELSE NULL
           END,
           updated_at = NOW()
     WHERE setting_id = 1;
  `);

  // Ensure severity is populated on existing alerts based on comparison_rules
  await client.query(`
    UPDATE alerts a
       SET severity = r.severity
      FROM comparison_rules r
     WHERE a.attribute_name = r.attribute_name
       AND (a.severity IS NULL OR a.severity = 'MEDIUM')
       AND r.severity <> 'MEDIUM';
  `);
}

async function migrate() {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await runMigrations(client);
    await client.query('COMMIT');
    console.log('Database migrations applied cleanly.');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

if (require.main === module) {
  migrate()
    .catch((error) => {
      console.error('Migration failed:', error.message);
      process.exitCode = 1;
    })
    .finally(() => pool.end());
}

module.exports = { migrate, runMigrations };
