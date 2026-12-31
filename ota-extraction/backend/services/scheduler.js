const pool = require('../../database/connection');
const { runExtractionPipeline } = require('./bookingExtractor');

class ExtractionScheduler {
  constructor() {
    this.timer = null;
    this.isRunning = false;
    this.config = {
      enabled: true,
      interval_minutes: 360,
      inventory_interval_minutes: 30,
      compare_after_extraction: true,
      last_run_at: null,
      next_run_at: null,
      last_status: null,
      last_error: null,
    };
  }

  async init() {
    try {
      await this.loadConfig();
      this.scheduleNext();
    } catch (error) {
      console.error('Scheduler initialization failed:', error.message);
    }
  }

  async loadConfig() {
    const res = await pool.query('SELECT * FROM scheduler_settings WHERE setting_id = 1');
    if (res.rowCount > 0) {
      this.config = res.rows[0];
    }
    return this.config;
  }

  clearTimer() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  scheduleNext() {
    this.clearTimer();
    if (!this.config.enabled) {
      pool.query('UPDATE scheduler_settings SET next_run_at = NULL, updated_at = NOW() WHERE setting_id = 1')
        .catch(() => {});
      this.config.next_run_at = null;
      return;
    }

    const intervalMs = Math.max(5, Number(this.config.interval_minutes || 360)) * 60 * 1000;
    const nextRun = new Date(Date.now() + intervalMs);
    this.config.next_run_at = nextRun.toISOString();

    pool.query(
      'UPDATE scheduler_settings SET next_run_at = $1, updated_at = NOW() WHERE setting_id = 1',
      [this.config.next_run_at]
    ).catch(() => {});

    // Use unref() so Node can exit cleanly on shutdown
    this.timer = setTimeout(() => {
      this.triggerRun('SCHEDULED').catch((err) => {
        console.error('Scheduled extraction error:', err.message);
      });
    }, intervalMs);
    if (this.timer.unref) this.timer.unref();
  }

  async updateConfig({ enabled, intervalMinutes, inventoryIntervalMinutes, compareAfterExtraction }) {
    const nextEnabled = typeof enabled === 'boolean' ? enabled : this.config.enabled;
    const nextInterval = intervalMinutes !== undefined
      ? Math.max(5, Math.min(10080, Math.round(Number(intervalMinutes))))
      : this.config.interval_minutes;
    const nextInvInterval = inventoryIntervalMinutes !== undefined
      ? Math.max(5, Math.min(1440, Math.round(Number(inventoryIntervalMinutes))))
      : this.config.inventory_interval_minutes;
    const nextCompare = typeof compareAfterExtraction === 'boolean'
      ? compareAfterExtraction
      : this.config.compare_after_extraction;

    const res = await pool.query(
      `UPDATE scheduler_settings
          SET enabled = $1,
              interval_minutes = $2,
              inventory_interval_minutes = $3,
              compare_after_extraction = $4,
              updated_at = NOW()
        WHERE setting_id = 1
        RETURNING *`,
      [nextEnabled, nextInterval, nextInvInterval, nextCompare]
    );
    this.config = res.rows[0];
    this.scheduleNext();
    return this.getStatus();
  }

  async triggerRun(triggerType = 'MANUAL', options = {}) {
    if (this.isRunning) {
      const error = new Error('An extraction run is already in progress. Overlapping runs are prevented.');
      error.statusCode = 409;
      throw error;
    }

    this.isRunning = true;
    const startedAt = new Date().toISOString();

    try {
      const result = await runExtractionPipeline({
        triggerType,
        compareAfter: options.compareAfter ?? this.config.compare_after_extraction,
        saveBackup: options.saveBackup === true,
        headless: options.headless,
      });

      const res = await pool.query(
        `UPDATE scheduler_settings
            SET last_run_at = $1,
                last_status = 'SUCCESS',
                last_error = NULL,
                updated_at = NOW()
          WHERE setting_id = 1
          RETURNING *`,
        [startedAt]
      );
      this.config = res.rows[0];
      return result;
    } catch (error) {
      const res = await pool.query(
        `UPDATE scheduler_settings
            SET last_run_at = $1,
                last_status = 'FAILED',
                last_error = $2,
                updated_at = NOW()
          WHERE setting_id = 1
          RETURNING *`,
        [startedAt, String(error.message).slice(0, 500)]
      );
      if (res.rows[0]) this.config = res.rows[0];
      throw error;
    } finally {
      this.isRunning = false;
      this.scheduleNext();
    }
  }

  getStatus() {
    return {
      enabled: Boolean(this.config.enabled),
      intervalMinutes: Number(this.config.interval_minutes),
      inventoryIntervalMinutes: Number(this.config.inventory_interval_minutes),
      compareAfterExtraction: Boolean(this.config.compare_after_extraction),
      lastRunAt: this.config.last_run_at,
      nextRunAt: this.config.next_run_at,
      lastStatus: this.config.last_status,
      lastError: this.config.last_error,
      isRunning: this.isRunning,
      bookingConfigured: Boolean(process.env.BOOKING_EXTRANET_URL),
    };
  }

  stop() {
    this.clearTimer();
  }
}

const scheduler = new ExtractionScheduler();
module.exports = { scheduler };
