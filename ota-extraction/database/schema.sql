CREATE TABLE IF NOT EXISTS properties (
    property_id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    property_name TEXT NOT NULL UNIQUE,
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
    total_rooms_found INTEGER NOT NULL CHECK (total_rooms_found >= 0),
    raw_payload JSONB NOT NULL,
    payload_hash CHAR(64) NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (property_id, ota_id, payload_hash)
);

CREATE INDEX IF NOT EXISTS extraction_runs_latest_idx
    ON extraction_runs (property_id, ota_id, extracted_at DESC);

CREATE TABLE IF NOT EXISTS ota_rooms (
    room_id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    extraction_id BIGINT NOT NULL REFERENCES extraction_runs(extraction_id),
    external_room_id TEXT,
    room_name TEXT NOT NULL,
    max_guests INTEGER CHECK (max_guests IS NULL OR max_guests >= 0),
    max_adults INTEGER CHECK (max_adults IS NULL OR max_adults >= 0),
    max_children INTEGER CHECK (max_children IS NULL OR max_children >= 0),
    max_infants INTEGER CHECK (max_infants IS NULL OR max_infants >= 0),
    room_inventory INTEGER CHECK (room_inventory IS NULL OR room_inventory >= 0),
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
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (property_id, internal_room_name)
);

CREATE TABLE IF NOT EXISTS room_mappings (
    mapping_id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    canonical_room_id BIGINT NOT NULL REFERENCES canonical_rooms(canonical_room_id),
    room_id BIGINT NOT NULL REFERENCES ota_rooms(room_id),
    mapping_method TEXT NOT NULL CHECK (
        mapping_method IN ('MANUAL', 'NAME_SIMILARITY', 'CAPACITY', 'AUTO')
    ),
    confidence NUMERIC(5, 4) CHECK (
        confidence IS NULL OR (confidence >= 0 AND confidence <= 1)
    ),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (canonical_room_id, room_id)
);

CREATE INDEX IF NOT EXISTS room_mappings_room_idx
    ON room_mappings (room_id);

CREATE TABLE IF NOT EXISTS comparison_results (
    comparison_id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    canonical_room_id BIGINT REFERENCES canonical_rooms(canonical_room_id),
    attribute_name TEXT NOT NULL,
    compared_values JSONB NOT NULL,
    comparison_status TEXT NOT NULL CHECK (
        comparison_status IN (
            'MATCH', 'MISMATCH', 'NOT_COMPARABLE', 'NEEDS_MAPPING', 'PENDING'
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
    canonical_room_id BIGINT REFERENCES canonical_rooms(canonical_room_id),
    comparison_id BIGINT REFERENCES comparison_results(comparison_id),
    room_name TEXT NOT NULL,
    attribute_name TEXT NOT NULL,
    booking_value JSONB,
    other_ota_value JSONB,
    booking_ota_name TEXT NOT NULL DEFAULT 'Booking.com',
    other_ota_name TEXT NOT NULL,
    mismatch_description TEXT NOT NULL,
    discrepancy_key TEXT NOT NULL,
    detected_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'RESOLVED')),
    resolved_at TIMESTAMPTZ
);

CREATE UNIQUE INDEX IF NOT EXISTS alerts_one_open_discrepancy_idx
    ON alerts (discrepancy_key)
    WHERE status = 'OPEN';

CREATE INDEX IF NOT EXISTS alerts_status_detected_idx
    ON alerts (status, detected_at DESC);

CREATE UNIQUE INDEX IF NOT EXISTS room_mappings_room_unique_idx
    ON room_mappings (room_id);
