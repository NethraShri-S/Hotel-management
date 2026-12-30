const pool = require('./connection');

async function main() {
  try {
    const result = await pool.query(
      'SELECT current_database() AS database_name, current_user AS database_user, NOW() AS checked_at'
    );
    console.log('PostgreSQL connection successful:', result.rows[0]);
  } catch (error) {
    console.error('PostgreSQL connection failed:', error.message);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}

main();
