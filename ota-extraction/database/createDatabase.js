const path = require('node:path');
const { Pool } = require('pg');
require('dotenv').config({ path: path.resolve(__dirname, '..', '.env') });

const databaseName = process.env.DB_NAME || 'ota_sync';
const pool = new Pool({
  host: process.env.DB_HOST || 'localhost',
  port: Number(process.env.DB_PORT || 5432),
  database: 'postgres',
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  connectionTimeoutMillis: 5_000,
});

async function main() {
  if (!process.env.DB_USER || !process.env.DB_PASSWORD) {
    throw new Error('DB_USER and DB_PASSWORD must be set in .env.');
  }

  const client = await pool.connect();
  try {
    const existing = await client.query(
      'SELECT 1 FROM pg_database WHERE datname = $1',
      [databaseName]
    );

    if (existing.rowCount > 0) {
      console.log('Database already exists: ' + databaseName);
      return;
    }

    const safeIdentifier = '"' + databaseName.replace(/"/g, '""') + '"';
    await client.query('CREATE DATABASE ' + safeIdentifier);
    console.log('Created database: ' + databaseName);
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch(async (error) => {
  console.error('Database creation failed:', error.message);
  await pool.end();
  process.exitCode = 1;
});
