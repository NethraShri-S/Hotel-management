const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');
require('dotenv').config({ path: path.resolve(__dirname, '..', '.env') });

function getStartUrl() {
  if (process.env.BOOKING_EXTRANET_URL) return process.env.BOOKING_EXTRANET_URL;
  // Fall back to the existing working URL configured in room_details.js without printing tokens
  const rd = fs.readFileSync(path.resolve(__dirname, '..', 'room_details.js'), 'utf8');
  const match = rd.match(/const\s+START_URL\s*=\s*['"]([^'"]+)['"]/);
  if (match) return match[1];
  throw new Error('No Booking.com Extranet URL found. Set BOOKING_EXTRANET_URL in .env.');
}

function sanitizeUrl(url) {
  try {
    const u = new URL(url);
    u.searchParams.delete('ses');
    u.searchParams.delete('token');
    return u.toString();
  } catch {
    return String(url || '').replace(/ses=[^&]+/gi, 'ses=[REDACTED]');
  }
}

async function main() {
  const startUrl = getStartUrl();
  const profileDir = path.resolve(__dirname, '..', 'booking-browser-profile');

  console.log('Launching Playwright persistent context...');
  const context = await chromium.launchPersistentContext(profileDir, {
    headless: false,
    viewport: { width: 1440, height: 900 },
  });

  const page = context.pages()[0] || (await context.newPage());
  try {
    console.log('Opening:', sanitizeUrl(startUrl));
    await page.goto(startUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.locator('body').waitFor({ state: 'visible', timeout: 30000 });
    await page.waitForTimeout(4000);

    const curUrl = page.url();
    console.log('Current URL:', sanitizeUrl(curUrl));
    console.log('Page title:', await page.title());

    if (/account\.booking\.com|sign-?in|login/i.test(curUrl)) {
      console.log('LOGIN_REQUIRED: Booking.com session is not active.');
      return;
    }

    // Try clicking Property menu to expand sub-items
    const propBtn = page.locator('li[data-nav-tag="property_details"] button[data-test-id="item-link"]');
    if (await propBtn.first().isVisible().catch(() => false)) {
      await propBtn.first().click();
      await page.waitForTimeout(1500);
    } else {
      const propText = page.getByText(/^Property$/i).first();
      if (await propText.isVisible().catch(() => false)) {
        await propText.click();
        await page.waitForTimeout(1500);
      }
    }

    const navDump = await page.evaluate(() => {
      const items = [];
      document.querySelectorAll('nav a, nav button, li[data-nav-tag] a, li[data-nav-tag] button, [role="navigation"] a, [role="navigation"] button').forEach((el) => {
        const text = (el.innerText || '').trim().replace(/\s+/g, ' ');
        if (!text || text.length > 80) return;
        const href = el.getAttribute('href') || '';
        const li = el.closest('li[data-nav-tag]');
        const navTag = li ? li.getAttribute('data-nav-tag') : el.getAttribute('data-nav-tag');
        items.push({
          text,
          navTag: navTag || '',
          href: href ? href.replace(/ses=[^&]+/gi, 'ses=[REDACTED]') : '',
        });
      });
      return items;
    });

    console.log('\n--- NAV ITEMS FOUND (' + navDump.length + ') ---');
    const seen = new Set();
    for (const item of navDump) {
      const key = `${item.navTag}|${item.text}|${item.href}`;
      if (seen.has(key)) continue;
      seen.add(key);
      console.log(JSON.stringify(item));
    }

    // Also inspect visible body snippet
    const bodySnippet = await page.evaluate(() => (document.body.innerText || '').slice(0, 1200));
    console.log('\n--- BODY SNIPPET ---\n' + bodySnippet);
  } finally {
    await context.close().catch(() => {});
  }
}

main().catch((err) => {
  console.error('Discovery failed:', err.message);
  process.exit(1);
});
