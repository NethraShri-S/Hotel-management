const pool = require('./connection');

async function runBaselineSchema(client) {
  // 1. Extend ota_rooms with room size & bed types from PDF p.1
  await client.query(`
    ALTER TABLE ota_rooms
      ADD COLUMN IF NOT EXISTS room_size_value NUMERIC(10, 2),
      ADD COLUMN IF NOT EXISTS room_size_unit TEXT,
      ADD COLUMN IF NOT EXISTS room_size_text TEXT,
      ADD COLUMN IF NOT EXISTS bed_types JSONB NOT NULL DEFAULT '[]'::jsonb;
  `);

  // 2. Extend extraction_runs with dataset_type so PROPERTY_DATA and PUBLIC_DESCRIPTIONS stay separated
  await client.query(`
    ALTER TABLE extraction_runs
      ADD COLUMN IF NOT EXISTS dataset_type TEXT NOT NULL DEFAULT 'PROPERTY_DATA',
      ADD COLUMN IF NOT EXISTS section_name TEXT NOT NULL DEFAULT 'all';
  `);

  // 3. Complete raw JSONB extraction records (PDF p.4 & p.11)
  await client.query(`
    CREATE TABLE IF NOT EXISTS raw_ota_data (
      raw_id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      extraction_id BIGINT REFERENCES extraction_runs(extraction_id) ON DELETE CASCADE,
      property_id BIGINT NOT NULL REFERENCES properties(property_id),
      ota_id BIGINT NOT NULL REFERENCES ota_sources(ota_id),
      dataset_type TEXT NOT NULL CHECK (dataset_type IN ('PROPERTY_DATA', 'PUBLIC_DESCRIPTIONS')),
      section_name TEXT NOT NULL,
      source_url TEXT,
      raw_json JSONB NOT NULL,
      payload_hash CHAR(64) NOT NULL,
      extracted_at TIMESTAMPTZ NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (property_id, ota_id, dataset_type, section_name, payload_hash)
    );
    CREATE INDEX IF NOT EXISTS raw_ota_data_lookup_idx
      ON raw_ota_data (property_id, ota_id, dataset_type, section_name, extracted_at DESC);
    CREATE INDEX IF NOT EXISTS raw_ota_data_json_gin_idx
      ON raw_ota_data USING GIN (raw_json);
  `);

  // 4. General information & property status (PDF p.1)
  await client.query(`
    CREATE TABLE IF NOT EXISTS property_profiles (
      profile_id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      extraction_id BIGINT REFERENCES extraction_runs(extraction_id) ON DELETE CASCADE,
      raw_data_id BIGINT REFERENCES raw_ota_data(raw_id) ON DELETE SET NULL,
      property_id BIGINT NOT NULL REFERENCES properties(property_id),
      ota_id BIGINT NOT NULL REFERENCES ota_sources(ota_id),
      external_property_id TEXT,
      property_name TEXT,
      address TEXT,
      city TEXT,
      country TEXT,
      postal_code TEXT,
      property_type TEXT,
      star_rating TEXT,
      phone TEXT,
      email TEXT,
      website TEXT,
      property_status TEXT,
      contact_details JSONB NOT NULL DEFAULT '{}'::jsonb,
      raw_details JSONB NOT NULL DEFAULT '{}'::jsonb,
      extracted_at TIMESTAMPTZ NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS property_profiles_latest_idx
      ON property_profiles (property_id, ota_id, extracted_at DESC);
  `);

  // 5. Room amenities linked to ota_rooms (PDF p.1)
  await client.query(`
    CREATE TABLE IF NOT EXISTS room_amenities (
      amenity_id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      extraction_id BIGINT REFERENCES extraction_runs(extraction_id) ON DELETE CASCADE,
      raw_data_id BIGINT REFERENCES raw_ota_data(raw_id) ON DELETE SET NULL,
      room_id BIGINT REFERENCES ota_rooms(room_id) ON DELETE SET NULL,
      property_id BIGINT NOT NULL REFERENCES properties(property_id),
      ota_id BIGINT NOT NULL REFERENCES ota_sources(ota_id),
      external_room_id TEXT,
      room_name TEXT,
      category TEXT NOT NULL DEFAULT 'General',
      amenity_name TEXT NOT NULL,
      available BOOLEAN,
      raw_text TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS room_amenities_room_idx
      ON room_amenities (property_id, ota_id, room_name);
    CREATE INDEX IF NOT EXISTS room_amenities_extraction_idx
      ON room_amenities (extraction_id);
  `);

  // 6. Property facilities & services (PDF p.1)
  await client.query(`
    CREATE TABLE IF NOT EXISTS property_facilities (
      facility_id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      extraction_id BIGINT REFERENCES extraction_runs(extraction_id) ON DELETE CASCADE,
      raw_data_id BIGINT REFERENCES raw_ota_data(raw_id) ON DELETE SET NULL,
      property_id BIGINT NOT NULL REFERENCES properties(property_id),
      ota_id BIGINT NOT NULL REFERENCES ota_sources(ota_id),
      category TEXT NOT NULL DEFAULT 'General',
      facility_name TEXT NOT NULL,
      available BOOLEAN,
      details TEXT,
      raw_json JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS property_facilities_lookup_idx
      ON property_facilities (property_id, ota_id, category);
  `);

  // 7. Property policies & reservation policies (PDF p.1)
  await client.query(`
    CREATE TABLE IF NOT EXISTS property_policies (
      policy_id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      extraction_id BIGINT REFERENCES extraction_runs(extraction_id) ON DELETE CASCADE,
      raw_data_id BIGINT REFERENCES raw_ota_data(raw_id) ON DELETE SET NULL,
      property_id BIGINT NOT NULL REFERENCES properties(property_id),
      ota_id BIGINT NOT NULL REFERENCES ota_sources(ota_id),
      policy_scope TEXT NOT NULL CHECK (policy_scope IN ('PROPERTY', 'RESERVATION')),
      policy_category TEXT NOT NULL DEFAULT 'other',
      policy_name TEXT NOT NULL,
      policy_value TEXT,
      raw_json JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS property_policies_lookup_idx
      ON property_policies (property_id, ota_id, policy_scope);
  `);

  // 8. Public guest-facing descriptions — strictly SEPARATE from property data (PDF p.1-2)
  await client.query(`
    CREATE TABLE IF NOT EXISTS ota_public_descriptions (
      description_id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      extraction_id BIGINT REFERENCES extraction_runs(extraction_id) ON DELETE CASCADE,
      raw_data_id BIGINT REFERENCES raw_ota_data(raw_id) ON DELETE SET NULL,
      property_id BIGINT NOT NULL REFERENCES properties(property_id),
      ota_id BIGINT NOT NULL REFERENCES ota_sources(ota_id),
      description_scope TEXT NOT NULL CHECK (description_scope IN ('PROPERTY', 'ROOM')),
      external_room_id TEXT,
      room_name TEXT,
      language TEXT NOT NULL DEFAULT 'en',
      description_title TEXT,
      description_text TEXT NOT NULL,
      source_section TEXT NOT NULL DEFAULT 'View Your Descriptions',
      raw_json JSONB NOT NULL DEFAULT '{}'::jsonb,
      extracted_at TIMESTAMPTZ NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS ota_public_descriptions_lookup_idx
      ON ota_public_descriptions (property_id, ota_id, description_scope, extracted_at DESC);
  `);

  // 9. Reference baseline table (PDF p.5 & p.12)
  await client.query(`
    CREATE TABLE IF NOT EXISTS reference_data (
      reference_id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      property_id BIGINT NOT NULL REFERENCES properties(property_id),
      dataset_type TEXT NOT NULL CHECK (dataset_type IN ('PROPERTY_DATA', 'PUBLIC_DESCRIPTIONS')),
      entity_scope TEXT NOT NULL CHECK (
        entity_scope IN ('PROPERTY', 'ROOM', 'FACILITY', 'AMENITY', 'POLICY', 'DESCRIPTION')
      ),
      entity_key TEXT NOT NULL,
      attribute_name TEXT NOT NULL,
      reference_value JSONB,
      source_ota TEXT NOT NULL DEFAULT 'Booking.com',
      source_extraction_id BIGINT REFERENCES extraction_runs(extraction_id) ON DELETE SET NULL,
      version INTEGER NOT NULL DEFAULT 1,
      approved BOOLEAN NOT NULL DEFAULT FALSE,
      approved_by TEXT,
      approved_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (property_id, dataset_type, entity_scope, entity_key, attribute_name, version)
    );
    CREATE INDEX IF NOT EXISTS reference_data_lookup_idx
      ON reference_data (property_id, dataset_type, entity_scope, approved);
  `);
}

async function initBaselineSchema() {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await runBaselineSchema(client);
    await client.query('COMMIT');
    console.log('Module 1 & 2 baseline schema initialized successfully.');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

if (require.main === module) {
  initBaselineSchema()
    .catch((err) => {
      console.error('Baseline schema init failed:', err.message);
      process.exitCode = 1;
    })
    .finally(() => pool.end());
}

module.exports = { initBaselineSchema, runBaselineSchema };
