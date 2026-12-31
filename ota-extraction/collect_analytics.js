const fs = require('node:fs');
const path = require('node:path');
require('dotenv').config({ path: path.join(__dirname, '.env') });

const PROFILE_DIR = path.join(__dirname, 'booking-browser-profile');
const OUTPUT_PATH = path.join(__dirname, 'data', 'extractions', 'booking_analytics.json');
const SECTION_DEFINITIONS = [
  {
    key: 'performanceOverview',
    label: 'Performance overview',
    pattern: /performance\s*overview/i,
  },
  { key: 'paceReport', label: 'Pace report', pattern: /pace\s*report/i },
  { key: 'salesStatistics', label: 'Sales statistics', pattern: /sales\s*statistics/i },
  { key: 'bookerInsights', label: 'Booker insights', pattern: /booker\s*insights/i },
  { key: 'bookingWindow', label: 'Booking window', pattern: /booking\s*window/i },
  { key: 'demandInsights', label: 'Demand insights', pattern: /demand\s*insights/i },
];

function parseOverview(text) {
  const num = (value) => Number(value.replace(/,/g, ''));
  const value = '(?:US\\$)?([\\d,.]+)';
  const pair = `\\s+${value}\\s+\\S+%\\s+\\(${value}\\)`;
  return ['Room Nights', 'Room Revenue', 'Average Daily Rate'].map((label) => {
    const match = text.match(new RegExp(`${label}[\\s\\S]*?\\(Last year\\)${pair}${pair}`, 'i'));
    if (!match) return null;
    return {
      label,
      past: num(match[1]),
      pastLastYear: num(match[2]),
      next: num(match[3]),
      nextLastYear: num(match[4]),
    };
  }).filter(Boolean);
}

function normalizeHeader(value) {
  const words = String(value || '').match(/[a-z0-9]+/gi) || [];
  return words.map((word, index) => {
    const normalized = word.toLowerCase();
    return index === 0 ? normalized : normalized[0].toUpperCase() + normalized.slice(1);
  }).join('');
}

function rowsFromTables(tables) {
  return tables.flatMap((table) => {
    const headers = table.headers.map(normalizeHeader);
    if (!headers.length) return [];
    return table.rows.map((values) => Object.fromEntries(
      headers.map((header, index) => [header || `column${index + 1}`, values[index] || ''])
    ));
  });
}

function findField(row, patterns) {
  const key = Object.keys(row).find((candidate) => patterns.some((pattern) => pattern.test(candidate)));
  return key ? row[key] : undefined;
}

function mappedRows(rows, fields) {
  return rows.map((row) => Object.fromEntries(
    Object.entries(fields).map(([field, patterns]) => [field, findField(row, patterns)])
  )).filter((row) => Object.values(row).some((value) => value !== undefined));
}

function mapSectionRows(section, mapping) {
  return mappedRows(rowsFromTables(section?.tables || []), mapping);
}

async function captureVisiblePage(page) {
  return page.evaluate(() => {
    const visible = (element) => {
      const style = window.getComputedStyle(element);
      const bounds = element.getBoundingClientRect();
      return style.visibility !== 'hidden' && style.display !== 'none'
        && bounds.width > 0 && bounds.height > 0;
    };

    const tables = Array.from(document.querySelectorAll('table'))
      .filter(visible)
      .map((table) => {
        const rowElements = Array.from(table.querySelectorAll('tr')).filter(visible);
        const rows = rowElements.map((row) => Array.from(row.querySelectorAll('th, td'))
          .map((cell) => cell.innerText.trim()));
        const headerRowIndex = rowElements.findIndex((row) => row.querySelector('th'));
        const headers = headerRowIndex >= 0 ? rows[headerRowIndex] : [];
        return {
          caption: table.querySelector('caption')?.innerText.trim() || '',
          headers,
          rows: (headerRowIndex >= 0 ? rows.slice(headerRowIndex + 1) : rows).filter((row) => row.length),
        };
      });

    const main = document.querySelector('main') || document.body;
    const text = main.innerText || document.body.innerText || '';
    const headings = Array.from(main.querySelectorAll('h1, h2, h3, h4, [role="heading"]'))
      .filter(visible)
      .map((element) => element.innerText.trim())
      .filter(Boolean);
    const activeTabs = Array.from(main.querySelectorAll('[aria-selected="true"], [aria-current="page"]'))
      .filter(visible)
      .map((element) => element.innerText.trim())
      .filter(Boolean);
    const visualLabels = Array.from(main.querySelectorAll('[aria-label], svg title, [title]'))
      .filter(visible)
      .map((element) => element.getAttribute('aria-label') || element.getAttribute('title') || element.textContent.trim())
      .filter(Boolean);

    return {
      title: document.title,
      url: location.href,
      text,
      headings,
      activeTabs,
      tables,
      visualLabels: [...new Set(visualLabels)],
    };
  });
}

async function clickAnalyticsSection(page, definition) {
  const candidates = page.locator('a, button, [role="tab"], [role="link"]')
    .filter({ hasText: definition.pattern });

  for (let index = 0; index < await candidates.count(); index += 1) {
    const candidate = candidates.nth(index);
    if (!await candidate.isVisible().catch(() => false)) continue;
    try {
      await candidate.click({ timeout: 2500 });
      await page.waitForLoadState('domcontentloaded', { timeout: 5000 }).catch(() => {});
      await page.waitForTimeout(1200);
      return true;
    } catch (error) {
      if (index === await candidates.count() - 1) {
        console.warn(`Could not open ${definition.label}: ${error.message}`);
      }
    }
  }
  return false;
}

async function extractAnalyticsSections(page) {
  const sections = {};

  for (const definition of SECTION_DEFINITIONS) {
    await clickAnalyticsSection(page, definition);
    const pageData = await captureVisiblePage(page);
    const hasSection = [...pageData.headings, ...pageData.activeTabs].some((heading) => definition.pattern.test(heading));
    sections[definition.key] = {
      available: hasSection,
      label: definition.label,
      capturedAt: new Date().toISOString(),
      url: pageData.url,
      title: pageData.title,
      text: hasSection ? pageData.text : '',
      tables: hasSection ? pageData.tables : [],
      visualLabels: hasSection ? pageData.visualLabels : [],
    };
  }

  return sections;
}

function createPayload(sections) {
  const overviewText = sections.performanceOverview?.text || '';
  const demandText = sections.demandInsights?.text || '';
  const dataFromMatch = overviewText.match(/data\s+(?:is\s+)?available\s+from\s+([^\n.]+)/i);
  const demand = demandText.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);

  const pace = mapSectionRows(sections.paceReport, {
    month: [/month/, /date/],
    roomNights: [/roomNights/],
    adr: [/averageDailyRate/, /^adr$/],
    roomNightsLastYear: [/roomNightsLastYear/, /lastYearRoomNights/],
    adrLastYear: [/adrLastYear/, /lastYearAdr/],
  });
  const sales = mapSectionRows(sections.salesStatistics, {
    label: [/metric/, /statistic/, /category/],
    value: [/value/, /current/, /sales/],
    lastYear: [/lastYear/, /previousYear/],
  });
  const bookerInsights = mapSectionRows(sections.bookerInsights, {
    country: [/country/, /market/],
    reservations: [/reservations/, /bookings/, /share/],
  });
  const bookingWindow = mapSectionRows(sections.bookingWindow, {
    window: [/bookingWindow/, /window/, /leadTime/],
    reservations: [/reservations/, /bookings/, /share/],
  });

  return {
    ota: 'Booking.com',
    capturedAt: new Date().toISOString(),
    dataFrom: dataFromMatch?.[1]?.trim() || null,
    overview: parseOverview(overviewText),
    pace,
    sales,
    bookerInsights,
    bookingWindow,
    demand,
    sections,
  };
}

async function main() {
  const { chromium } = require('playwright');
  const context = await chromium.launchPersistentContext(PROFILE_DIR, { headless: false });
  const page = context.pages()[0] || await context.newPage();

  try {
    await page.goto(process.env.BOOKING_EXTRANET_URL || 'https://admin.booking.com/', {
      waitUntil: 'domcontentloaded',
      timeout: 60000,
    });
    console.log('Sign in if asked, then open Booking.com Analytics dashboard.');
    await page.waitForFunction(() => {
      const main = document.querySelector('main') || document.body;
      const headings = Array.from(main.querySelectorAll('h1, h2, h3, h4, [role="heading"]'))
        .map((element) => element.innerText || '')
        .join(' ');
      return /performance\s*overview|pace\s*report|sales\s*statistics|booker\s*insights|booking\s*window|demand\s*insights/i
        .test(headings);
    }, null, { timeout: 300000 });
    await page.waitForTimeout(2500);

    const sections = await extractAnalyticsSections(page);
    const data = createPayload(sections);
    const availableSections = Object.values(sections).filter((section) => section.available);
    if (!availableSections.length) {
      throw new Error('No Booking.com analytics sections were visible. Confirm the Analytics dashboard is open and try again.');
    }

    fs.mkdirSync(path.dirname(OUTPUT_PATH), { recursive: true });
    fs.writeFileSync(OUTPUT_PATH, JSON.stringify(data, null, 2), 'utf8');
    console.log(`Saved ${availableSections.length} visible analytics section(s) to ${OUTPUT_PATH}`);
    for (const section of Object.values(sections)) {
      console.log(`${section.available ? 'Captured' : 'Not found'}: ${section.label}`);
    }
  } finally {
    await context.close();
  }
}

module.exports = {
  createPayload,
  mapSectionRows,
  normalizeHeader,
  parseOverview,
};

if (require.main === module) {
  main().catch((error) => {
    console.error(`Analytics extraction failed: ${error.message}`);
    process.exitCode = 1;
  });
}
