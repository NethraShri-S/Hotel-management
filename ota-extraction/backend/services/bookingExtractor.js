const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');
const { ingestPayload, recordFailedExtraction, sanitizeSourceUrl } = require('./jsonIngestion');
const { runComparisons } = require('./comparisonEngine');
const pool = require('../../database/connection');

const DEFAULT_PROFILE_DIR = path.resolve(__dirname, '..', '..', 'booking-browser-profile');
const DEFAULT_BACKUP_PATH = path.resolve(__dirname, '..', '..', 'booking_room_details.json');

/**
 * Retains the existing working Playwright navigation flow for Booking.com Extranet:
 *   1. Open configured Extranet URL
 *   2. Click Property menu
 *   3. Click Room details
 *   4. Wait for page elements
 *   5. Extract all room cards grouped by visible headings
 * Returns extracted JSON object directly in memory (no permanent file created unless requested).
 */
async function extractBookingRooms(options = {}) {
  const startUrl = options.startUrl || process.env.BOOKING_EXTRANET_URL;
  const profileDir = options.profileDir || process.env.BOOKING_PROFILE_DIR || DEFAULT_PROFILE_DIR;
  const headless = options.headless ?? (String(process.env.BOOKING_HEADLESS).toLowerCase() === 'true');
  const saveBackup = options.saveBackup ?? (String(process.env.SAVE_EXTRACTION_BACKUP).toLowerCase() === 'true');
  const backupPath = options.backupPath || DEFAULT_BACKUP_PATH;

  if (!startUrl) {
    throw new Error(
      'BOOKING_EXTRANET_URL is not configured in .env. Add your Booking.com Extranet URL to .env to run live Playwright extractions.'
    );
  }

  let context;
  const startedAt = Date.now();

  try {
    context = await chromium.launchPersistentContext(profileDir, {
      headless,
    });

    const page = context.pages()[0] || (await context.newPage());

    await page.goto(startUrl, {
      waitUntil: 'domcontentloaded',
      timeout: 60000,
    });

    await page.locator('body').waitFor({ state: 'visible', timeout: 30000 });
    await page.waitForTimeout(3000);

    // Detect login / session expiry early
    const currentUrl = page.url();
    if (/account\.booking\.com|sign-?in|login/i.test(currentUrl)) {
      throw new Error(
        'Booking.com Extranet session has expired or requires login. Open the browser profile and sign in again.'
      );
    }

    // Prefer the exact nav button discovered during setup, fall back to visible "Property" text
    const propertyNavButton = page.locator(
      'li[data-nav-tag="property_details"] button[data-test-id="item-link"]'
    );
    if (await propertyNavButton.first().isVisible().catch(() => false)) {
      await propertyNavButton.first().click();
    } else {
      const propertyMenu = page.getByText(/Property/i, { exact: false }).first();
      await propertyMenu.waitFor({ state: 'visible', timeout: 15000 });
      await propertyMenu.click();
    }

    await page.waitForTimeout(1000);

    const roomDetailsLink = page.getByText(/Room details/i).first();
    await roomDetailsLink.waitFor({ state: 'visible', timeout: 15000 });
    await roomDetailsLink.click();

    await page.waitForLoadState('domcontentloaded');
    await page.waitForTimeout(4000);

    const roomPageData = await page.evaluate(() => {
      const isVisible = (el) => el.offsetWidth > 0 || el.offsetHeight > 0;
      const mainContent = document.querySelector('main') || document.body;

      const headings = Array.from(mainContent.querySelectorAll('h2, h3, h4')).filter(isVisible);
      const countHeadings = (el) => headings.filter((h) => el.contains(h)).length;

      const rooms = headings.map((heading) => {
        const roomName = heading.innerText.trim();
        let container = heading;
        while (
          container.parentElement &&
          container.parentElement !== mainContent &&
          countHeadings(container.parentElement) === 1
        ) {
          container = container.parentElement;
        }

        const rawLines = container.innerText
          .split('\n')
          .map((line) => line.trim())
          .filter(Boolean);

        const details = [...new Set(rawLines)].filter(
          (line) => line.toLowerCase() !== roomName.toLowerCase()
        );

        return { roomName, details };
      }).filter((room) => room.roomName && room.details.length > 0);

      return {
        ota: 'Booking.com',
        pageTitle: document.title,
        extractedAt: new Date().toISOString(),
        totalRoomsFound: rooms.length,
        rooms,
      };
    });

    const durationMs = Date.now() - startedAt;
    const safeUrl = sanitizeSourceUrl(page.url());

    if (!roomPageData.rooms.length) {
      throw new Error('Room details page loaded, but no room cards could be extracted.');
    }

    if (saveBackup) {
      fs.writeFileSync(backupPath, JSON.stringify(roomPageData, null, 2), 'utf8');
    }

    return {
      payload: roomPageData,
      durationMs,
      sourceUrl: safeUrl,
      backupSaved: saveBackup ? backupPath : null,
    };
  } finally {
    if (context) {
      await context.close().catch(() => {});
    }
  }
}

async function runExtractionPipeline(options = {}) {
  const triggerType = options.triggerType || 'MANUAL';
  const compareAfter = options.compareAfter !== false;
  const startedAt = Date.now();
  const safeUrl = sanitizeSourceUrl(options.startUrl || process.env.BOOKING_EXTRANET_URL || null);

  try {
    const extraction = await extractBookingRooms(options);
    const ingestion = await ingestPayload(extraction.payload, {
      triggerType,
      durationMs: extraction.durationMs,
      sourceUrl: extraction.sourceUrl,
    });

    let comparison = null;
    if (compareAfter) {
      comparison = await runComparisons(pool, {
        triggerVerification: true,
        extractionId: ingestion.extractionId,
      });
    }

    return {
      status: 'SUCCESS',
      extraction,
      ingestion,
      comparison,
    };
  } catch (error) {
    const durationMs = Date.now() - startedAt;
    await recordFailedExtraction({
      propertyName: options.propertyName || 'Miami River Inn',
      otaName: 'Booking.com',
      errorMessage: error.message,
      triggerType,
      durationMs,
      sourceUrl: safeUrl,
    });
    throw error;
  }
}

module.exports = {
  extractBookingRooms,
  runExtractionPipeline,
};
