-- Centralised Multi-OTA Hotel Management and Consistency Monitoring System
-- Core schema (safe for fresh databases)

CREATE TABLE IF NOT EXISTS properties (
    property_id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    property_name TEXT NOT NULL UNIQUE,
    external_property_code TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS ota_sources (
    ota_id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    ota_name TEXT NOT NULL UNIQUE
);

CREATE TABLE IF NOT EXISTS extraction_runs (
    extraction_id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    property_id BIGINT NOT NULL REFERENCES properties(property_id),
    ota_id BIGINT NOT NULL REFERENCES ota_sources(ota_id),
    extracted_at TIMESTAMPTZ NOT NULL,
    extraction_status TEXT NOT NULL DEFAULT 'SUCCESS' CHECK (
        extraction_status IN ('SUCCESS', 'PARTIAL', 'FAILED', 'RUNNING', 'DUPLICATE')
    ),
    trigger_type TEXT NOT NULL DEFAULT 'MANUAL' CHECK (
        trigger_type IN ('MANUAL', 'SCHEDULED', 'FILE_IMPORT', 'VERIFICATION')
    ),
    total_rooms_found INTEGER NOT NULL DEFAULT 0 CHECK (total_rooms_found >= 0),
    raw_payload JSONB NOT NULL DEFAULT '{}'::jsonb,
    payload_hash CHAR(64) NOT NULL,
    error_message TEXT,
    duration_ms INTEGER,
    source_url TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (property_id, ota_id, payload_hash)
);

CREATE INDEX IF NOT EXISTS extraction_runs_latest_idx
    ON extraction_runs (property_id, ota_id, extracted_at DESC);

CREATE INDEX IF NOT EXISTS extraction_runs_status_idx
    ON extraction_runs (extraction_status, extracted_at DESC);

CREATE TABLE IF NOT EXISTS ota_rooms (
    room_id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    extraction_id BIGINT NOT NULL REFERENCES extraction_runs(extraction_id) ON DELETE CASCADE,
    external_room_id TEXT,
    room_name TEXT NOT NULL,
    max_guests INTEGER CHECK (max_guests IS NULL OR max_guests >= 0),
    max_adults INTEGER CHECK (max_adults IS NULL OR max_adults >= 0),
    max_children INTEGER CHECK (max_children IS NULL OR max_children >= 0),
    max_infants INTEGER CHECK (max_infants IS NULL OR max_infants >= 0),
    room_inventory INTEGER CHECK (room_inventory IS NULL OR room_inventory >= 0),
    missing_photo_notice BOOLEAN NOT NULL DEFAULT FALSE,
    extra_attributes JSONB NOT NULL DEFAULT '{}'::jsonb,
    raw_details JSONB NOT NULL DEFAULT '[]'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (extraction_id, external_room_id)
);

CREATE INDEX IF NOT EXISTS ota_rooms_extraction_idx
    ON ota_rooms (extraction_id);

CREATE INDEX IF NOT EXISTS ota_rooms_external_room_idx
    ON ota_rooms (external_room_id);

CREATE TABLE IF NOT EXISTS canonical_rooms (
    canonical_room_id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    property_id BIGINT NOT NULL REFERENCES properties(property_id),
    internal_room_name TEXT NOT NULL,
    max_guests INTEGER CHECK (max_guests IS NULL OR max_guests >= 0),
    max_adults INTEGER CHECK (max_adults IS NULL OR max_adults >= 0),
    max_children INTEGER CHECK (max_children IS NULL OR max_children >= 0),
    max_infants INTEGER CHECK (max_infants IS NULL OR max_infants >= 0),
    room_inventory INTEGER CHECK (room_inventory IS NULL OR room_inventory >= 0),
    reference_attributes JSONB NOT NULL DEFAULT '{}'::jsonb,
    reference_approved BOOLEAN NOT NULL DEFAULT FALSE,
    approved_by TEXT,
    approved_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (property_id, internal_room_name)
);

CREATE TABLE IF NOT EXISTS room_mappings (
    mapping_id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    canonical_room_id BIGINT NOT NULL REFERENCES canonical_rooms(canonical_room_id) ON DELETE CASCADE,
    room_id BIGINT NOT NULL REFERENCES ota_rooms(room_id) ON DELETE CASCADE,
    mapping_method TEXT NOT NULL CHECK (
        mapping_method IN ('MANUAL', 'NAME_SIMILARITY', 'CAPACITY', 'AUTO')
    ),
    mapping_status TEXT NOT NULL DEFAULT 'MAPPED' CHECK (
        mapping_status IN ('MAPPED', 'NEEDS_REVIEW', 'UNMAPPED')
    ),
    confidence NUMERIC(5, 4) CHECK (
        confidence IS NULL OR (confidence >= 0 AND confidence <= 1)
    ),
    reviewed_by TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (canonical_room_id, room_id)
);

CREATE INDEX IF NOT EXISTS room_mappings_room_idx
    ON room_mappings (room_id);

CREATE UNIQUE INDEX IF NOT EXISTS room_mappings_room_unique_idx
    ON room_mappings (room_id);

CREATE TABLE IF NOT EXISTS comparison_results (
    comparison_id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    canonical_room_id BIGINT REFERENCES canonical_rooms(canonical_room_id) ON DELETE SET NULL,
    attribute_name TEXT NOT NULL,
    compared_values JSONB NOT NULL,
    reference_value JSONB,
    comparison_scope TEXT NOT NULL DEFAULT 'CROSS_OTA',
    comparison_status TEXT NOT NULL CHECK (
        comparison_status IN (
            'MATCH', 'MISMATCH', 'NOT_COMPARABLE', 'NEEDS_MAPPING', 'PENDING', 'MISSING'
        )
    ),
    compared_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS comparison_results_room_time_idx
    ON comparison_results (canonical_room_id, compared_at DESC);

CREATE INDEX IF NOT EXISTS comparison_results_status_idx
    ON comparison_results (comparison_status);

CREATE TABLE IF NOT EXISTS alerts (
    alert_id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    property_id BIGINT NOT NULL REFERENCES properties(property_id),
    canonical_room_id BIGINT REFERENCES canonical_rooms(canonical_room_id) ON DELETE SET NULL,
    ota_room_id BIGINT REFERENCES ota_rooms(room_id) ON DELETE SET NULL,
    comparison_id BIGINT REFERENCES comparison_results(comparison_id) ON DELETE SET NULL,
    room_name TEXT NOT NULL,
    attribute_name TEXT NOT NULL,
    reference_value JSONB,
    detected_value JSONB,
    booking_value JSONB,
    other_ota_value JSONB,
    booking_ota_name TEXT NOT NULL DEFAULT 'Booking.com',
    other_ota_name TEXT NOT NULL,
    severity TEXT NOT NULL DEFAULT 'MEDIUM' CHECK (
        severity IN ('HIGH', 'MEDIUM', 'LOW', 'INFO')
    ),
    mismatch_description TEXT NOT NULL,
    discrepancy_key TEXT NOT NULL,
    notes TEXT,
    detected_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    status TEXT NOT NULL DEFAULT 'OPEN' CHECK (
        status IN ('OPEN', 'UNDER_REVIEW', 'UPDATE_REQUESTED', 'RESOLVED', 'DISMISSED')
    ),
    resolved_at TIMESTAMPTZ
);

CREATE UNIQUE INDEX IF NOT EXISTS alerts_one_open_discrepancy_idx
    ON alerts (discrepancy_key)
    WHERE status IN ('OPEN', 'UNDER_REVIEW', 'UPDATE_REQUESTED');

CREATE INDEX IF NOT EXISTS alerts_status_detected_idx
    ON alerts (status, detected_at DESC);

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

CREATE TABLE IF NOT EXISTS scheduler_settings (
    setting_id INTEGER PRIMARY KEY CHECK (setting_id = 1),
    enabled BOOLEAN NOT NULL DEFAULT TRUE,
    interval_minutes INTEGER NOT NULL DEFAULT 360 CHECK (interval_minutes >= 5),
    inventory_interval_minutes INTEGER NOT NULL DEFAULT 30 CHECK (inventory_interval_minutes >= 5),
    compare_after_extraction BOOLEAN NOT NULL DEFAULT TRUE,
    last_run_at TIMESTAMPTZ,
    next_run_at TIMESTAMPTZ,
    last_status TEXT,
    last_error TEXT,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
