const path = require('node:path');
const { Pool } = require('pg');
require('dotenv').config({
  path: path.resolve(__dirname, '..', '.env'),
  override: true,
});

const required = ['DB_USER', 'DB_PASSWORD'];
const missing = required.filter((name) => !process.env[name]);

if (missing.length) {
  throw new Error(
    'Missing required database environment variables: ' + missing.join(', ') +
    '. Copy .env.example to .env and fill in the local PostgreSQL credentials.'
  );
}

const pool = new Pool({
  host: process.env.DB_HOST || 'localhost',
  port: Number(process.env.DB_PORT || 5432),
  database: process.env.DB_NAME || 'ota_sync',
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  max: Number(process.env.DB_POOL_MAX || 10),
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 5_000,
});

pool.on('error', (error) => {
  console.error('Unexpected idle PostgreSQL client error:', error.message);
});

module.exports = pool;
