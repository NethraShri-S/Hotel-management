const fs = require('node:fs');
const path = require('node:path');
require('dotenv').config({ path: path.join(__dirname, '.env') });

function parseOverview(text) {
  const num = (value) => Number(value.replace(/,/g, ''));
  const value = '(?:US\\$)?([\\d,.]+)';
  const pair = `\\s+${value}\\s+\\S+%\\s+\\(${value}\\)`;
  return ['Room Nights', 'Room Revenue', 'Average Daily Rate'].map((label) => {
    const match = text.match(new RegExp(`${label}[\\s\\S]*?\\(Last year\\)${pair}${pair}`));
    if (!match) throw new Error(`Could not read "${label}" from the page.`);
    return {
      label,
      past: num(match[1]),
      pastLastYear: num(match[2]),
      next: num(match[3]),
      nextLastYear: num(match[4]),
    };
  });
}

async function main() {
  const { chromium } = require('playwright');
  const context = await chromium.launchPersistentContext(
    path.join(__dirname, 'booking-browser-profile'),
    { headless: false }
  );
  const page = context.pages()[0] || await context.newPage();
  const rawDir = path.join(__dirname, 'analytics_raw');
  fs.mkdirSync(rawDir, { recursive: true });
  let responseNumber = 0;

  page.on('response', async (response) => {
    if (!(response.headers()['content-type'] || '').includes('json')) return;
    try {
      fs.writeFileSync(path.join(rawDir, `${++responseNumber}.json`), await response.text());
    } catch (_error) {}
  });

  try {
    await page.goto(process.env.BOOKING_EXTRANET_URL || 'https://admin.booking.com/');
    console.log('Log in if asked. Then open Analytics > Analytics dashboard.');
    await page.getByText('Performance Overview').waitFor({ timeout: 300000 });
    await page.waitForTimeout(8000);

    const data = {
      ota: 'Booking.com',
      capturedAt: new Date().toISOString(),
      overview: parseOverview(await page.locator('body').innerText()),
    };
    fs.writeFileSync(
      path.join(__dirname, 'data', 'extractions', 'booking_analytics.json'),
      JSON.stringify(data, null, 2)
    );
    console.log('Saved data/extractions/booking_analytics.json');
  } finally {
    await context.close();
  }
}

module.exports = { parseOverview };
if (require.main === module) main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
