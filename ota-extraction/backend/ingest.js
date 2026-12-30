const pool = require('../database/connection');
const { DEFAULT_JSON_PATH, ingestJson } = require('./services/jsonIngestion');

async function main() {
  try {
    const result = await ingestJson(process.argv[2] || DEFAULT_JSON_PATH);
    console.log(result.duplicate ? 'Extraction already imported:' : 'Extraction imported:', result);
  } catch (error) {
    console.error('Booking.com JSON ingestion failed:', error.message);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}

main();
