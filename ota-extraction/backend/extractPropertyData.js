const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');

const PROJECT_DIR = path.resolve(__dirname, '..');
const PROFILE_DIR = path.join(PROJECT_DIR, 'booking-property-profile');
const OUTPUT_PATH = path.join(PROJECT_DIR, 'booking_property_data.json');
const START_URL = 'https://admin.booking.com/hotel/hoteladmin/extranet_ng/manage/home.html?hotel_id=4690834&lang=xu';

const PROPERTY_SECTIONS = [
  { tag: 'general_info', key: 'generalInformation', label: 'General info & property status' },
  { tag: 'rooms', key: 'roomDetails', label: 'Room details' },
  { tag: 'amenities', key: 'roomAmenities', label: 'Room amenities' },
  { tag: 'facilities', key: 'facilitiesAndServices', label: 'Facilities & services' },
  { tag: 'photos', key: 'photoReferences', label: 'Photos (text metadata only)' },
  { tag: 'property_policies', key: 'propertyPolicies', label: 'Property policies' },
  { tag: 'reservation_policies', key: 'reservationPolicies', label: 'Reservation policies' },
  { tag: 'change_request', key: 'guestFacingDescriptions', label: 'View Your Descriptions' },
];

async function captureVisibleSection(page, section) {
  const root = page.locator('body');
  await root.waitFor({ state: 'visible', timeout: 25_000 });
  await page.waitForFunction(() => {
    return Boolean(document.body && document.body.innerText.trim());
  }, null, { timeout: 25_000 });

  return root.evaluate((container, includePhotoRefs) => {
    const candidate = container.querySelector('#main-content') ||
      container.querySelector('main') ||
      container.querySelector('[role="main"]') ||
      container;
    const visible = (element) => {
      const style = getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
    };
    const clean = (value) => String(value || '').replace(/\s+/g, ' ').trim();
    const headings = Array.from(candidate.querySelectorAll('h1, h2, h3, h4, [role="heading"]'))
      .filter(visible)
      .map((element) => clean(element.innerText))
      .filter(Boolean);
    const fields = Array.from(candidate.querySelectorAll('input, textarea, select'))
      .filter(visible)
      .filter((element) => element.type !== 'password' && element.type !== 'hidden')
      .map((element) => {
        const label = clean([
          ...(element.labels || []),
        ].map((item) => item.innerText).join(' ')) ||
          clean(element.getAttribute('aria-label')) ||
          clean(element.getAttribute('placeholder')) ||
          clean(element.closest('label')?.innerText);
        let value = element.value;
        if (element.tagName === 'SELECT') {
          value = Array.from(element.selectedOptions).map((option) => clean(option.innerText));
        } else if (element.type === 'checkbox' || element.type === 'radio') {
          value = element.checked;
        }
        return { label: label || null, controlType: element.type || element.tagName.toLowerCase(), value };
      });
    const tables = Array.from(candidate.querySelectorAll('table'))
      .filter(visible)
      .map((table) => Array.from(table.querySelectorAll('tr'))
        .filter(visible)
        .map((row) => Array.from(row.querySelectorAll('th, td')).map((cell) => clean(cell.innerText))));
    const definitions = Array.from(candidate.querySelectorAll('dl'))
      .filter(visible)
      .map((list) => {
        const entries = [];
        let key = null;
        for (const element of list.querySelectorAll('dt, dd')) {
          if (element.tagName === 'DT') key = clean(element.innerText);
          else if (key) entries.push({ label: key, value: clean(element.innerText) });
        }
        return entries;
      })
      .flat();
    const photoReferences = includePhotoRefs
      ? Array.from(candidate.querySelectorAll('img'))
        .filter(visible)
        .map((image) => {
          let sourcePath = null;
          try { sourcePath = new URL(image.currentSrc || image.src, location.href).pathname; } catch {}
          return {
            alt: clean(image.alt) || null,
            caption: clean(image.closest('figure')?.querySelector('figcaption')?.innerText) || null,
            sourcePath,
          };
        })
      : [];

    return {
      pageTitle: document.title,
      pagePath: location.pathname,
      headings,
      fields,
      tables,
      definitions,
      photoReferences,
      visibleText: clean(candidate.innerText),
    };
  }, section.key === 'photoReferences');
}

async function main() {
  const context = await chromium.launchPersistentContext(PROFILE_DIR, {
    headless: false,
    executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  });
  const page = context.pages()[0] || await context.newPage();

  try {
    await page.goto(START_URL, { waitUntil: 'domcontentloaded', timeout: 60_000 });
    if (page.url().includes('/sign-in')) {
      throw new Error('The Playwright profile is signed out. Complete sign-in manually, then rerun this command.');
    }

    const propertyButton = page.locator(
      'li[data-nav-tag="property_details"] button[data-test-id="item-link"]'
    );
    await propertyButton.waitFor({ state: 'visible', timeout: 20_000 });
    await propertyButton.click();
    await page.locator(
      'li[data-nav-tag="property_details"] .ext-navigation-top-item__submenu li[data-nav-tag="rooms"] a[data-tid="item-link"]'
    ).waitFor({ state: 'attached', timeout: 20_000 });

    const sectionLinks = await page.locator(
      'li[data-nav-tag="property_details"] .ext-navigation-top-item__submenu li[data-nav-tag] a[data-tid="item-link"]'
    ).evaluateAll((anchors) => anchors.map((anchor) => ({
      tag: anchor.parentElement?.getAttribute('data-nav-tag'),
      href: anchor.href,
      label: anchor.innerText.trim(),
    })));

    const byTag = new Map(sectionLinks.map((link) => [link.tag, link]));
    const missing = PROPERTY_SECTIONS.filter((section) => !byTag.has(section.tag));
    if (missing.length) {
      throw new Error('Property navigation items were missing: ' + missing.map((section) => section.label).join(', '));
    }

    const sections = {};
    for (const section of PROPERTY_SECTIONS) {
      const observedLink = byTag.get(section.tag);
      await page.goto(observedLink.href, { waitUntil: 'domcontentloaded', timeout: 60_000 });
      sections[section.key] = {
        navigationLabel: observedLink.label,
        ...(await captureVisibleSection(page, section)),
      };
      console.log('Captured ' + section.label + ': ' + sections[section.key].visibleText.length + ' visible text characters.');
    }

    const roomSourcePath = path.join(PROJECT_DIR, 'booking_room_details.json');
    const roomSource = JSON.parse(fs.readFileSync(roomSourcePath, 'utf8'));
    const propertyName = sections.generalInformation.pageTitle
      .replace(/\s*[·|]\s*Booking\.com\s*$/i, '')
      .replace(/\s*[·|]\s*$/, '')
      .trim();
    const startUrl = new URL(START_URL);
    const payload = {
      ota: 'Booking.com',
      propertyId: startUrl.searchParams.get('hotel_id'),
      propertyName,
      pageTitle: sections.generalInformation.pageTitle,
      extractedAt: new Date().toISOString(),
      extractionStatus: 'COMPLETE',
      imageBytesDownloaded: false,
      totalRoomsFound: roomSource.rooms.length,
      rooms: roomSource.rooms,
      sections,
    };

    fs.writeFileSync(OUTPUT_PATH, JSON.stringify(payload, null, 2), 'utf8');
    console.log('Saved complete property extraction to ' + OUTPUT_PATH);
    console.log('Property: ' + payload.propertyName + ' (' + payload.propertyId + ')');
    console.log('Captured sections: ' + Object.keys(sections).join(', '));
    await context.close();
  } catch (error) {
    const screenshotPath = path.join(PROFILE_DIR, 'property-extraction-error.png');
    await page.screenshot({
      path: screenshotPath,
      clip: { x: 0, y: 0, width: 1200, height: 200 },
    }).catch(() => {});
    console.error('Property extraction stopped:', error.message);
    console.error('Browser left open for inspection. Screenshot: ' + screenshotPath);
    process.exitCode = 1;
  }
}

main();
