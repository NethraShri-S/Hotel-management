const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');
require('dotenv').config({ path: path.resolve(__dirname, '..', '.env') });

const pool = require('../database/connection');
const {
  ingestPropertyData,
  ingestPublicDescriptions,
  sanitizeUrl,
} = require('../backend/services/baselineIngestion');

function getStartUrl() {
  if (process.env.BOOKING_EXTRANET_URL) return process.env.BOOKING_EXTRANET_URL;
  const rd = fs.readFileSync(path.resolve(__dirname, '..', 'room_details.js'), 'utf8');
  const match = rd.match(/const\s+START_URL\s*=\s*['"]([^'"]+)['"]/);
  if (match) return match[1];
  throw new Error('Set BOOKING_EXTRANET_URL in .env to run Booking.com extraction.');
}

function getHotelIdFromUrl(url) {
  const m = String(url || '').match(/[?&]hotel_id=(\d+)/i);
  return m ? m[1] : null;
}

function isLoginPage(url) {
  return /account\.booking\.com|sign-?in|\/login/i.test(String(url || ''));
}

async function waitForAuthenticatedExtranet(page, timeoutMs = 300_000) {
  if (!isLoginPage(page.url())) return;
  console.log('\n================================================================');
  console.log('ACTION NEEDED: Please sign in to Booking.com in the browser window.');
  console.log('Waiting up to 5 minutes for admin.booking.com Extranet to load...');
  console.log('================================================================\n');

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await page.waitForTimeout(2000);
    const cur = page.url();
    if (/admin\.booking\.com/i.test(cur) && !isLoginPage(cur)) {
      console.log('Login detected! Extranet loaded:', sanitizeUrl(cur));
      await page.waitForTimeout(3000);
      return;
    }
  }
  throw new Error('Timed out waiting for Booking.com sign-in (5 minutes).');
}

async function expandPropertyMenu(page) {
  const propBtn = page.locator('li[data-nav-tag="property_details"] button[data-test-id="item-link"]');
  if (await propBtn.first().isVisible().catch(() => false)) {
    await propBtn.first().click();
    await page.waitForTimeout(1500);
    return;
  }
  const propText = page.getByText(/^Property$/i).first();
  if (await propText.isVisible().catch(() => false)) {
    await propText.click();
    await page.waitForTimeout(1500);
  }
}

async function collectSidebarLinks(page) {
  await expandPropertyMenu(page);
  const rawLinks = await page.evaluate(() => {
    const out = [];
    document.querySelectorAll('nav a[href], li[data-nav-tag] a[href], [role="navigation"] a[href], a[href*="/extranet_ng/manage/"]').forEach((a) => {
      const text = (a.innerText || '').trim().replace(/\s+/g, ' ');
      const href = a.href || a.getAttribute('href') || '';
      const li = a.closest('li[data-nav-tag]');
      if (!text || !href || text.length > 90) return;
      out.push({
        text,
        href,
        navTag: li ? li.getAttribute('data-nav-tag') : '',
      });
    });
    return out;
  });

  const seen = new Set();
  const unique = [];
  for (const l of rawLinks) {
    const clean = sanitizeUrl(l.href);
    const key = `${l.text.toLowerCase()}|${clean}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push({ ...l, cleanHref: clean });
  }
  return unique;
}

function findLink(links, patterns) {
  for (const p of patterns) {
    const hit = links.find((l) => p.test(l.text) || p.test(l.cleanHref));
    if (hit) return hit;
  }
  return null;
}

async function navigateAndReadSection(page, link, sectionName) {
  console.log(`\n→ Extracting [${sectionName}] from: ${link.text} (${link.cleanHref})`);
  await page.goto(link.href, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.locator('body').waitFor({ state: 'visible', timeout: 30000 });
  await page.waitForTimeout(3500);

  if (isLoginPage(page.url())) {
    throw new Error(`Session expired while navigating to ${sectionName}.`);
  }

  return page.evaluate(() => {
    const main = document.querySelector('main') || document.body;
    const isVisible = (el) => el.offsetWidth > 0 || el.offsetHeight > 0;
    const lines = (main.innerText || '')
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean);

    const sections = [];
    const headings = Array.from(main.querySelectorAll('h1, h2, h3, h4')).filter(isVisible);
    const countHeadings = (el) => headings.filter((h) => el.contains(h)).length;

    headings.forEach((h) => {
      const heading = (h.innerText || '').trim();
      if (!heading || heading.length > 120) return;
      let container = h;
      while (
        container.parentElement &&
        container.parentElement !== main &&
        countHeadings(container.parentElement) === 1
      ) {
        container = container.parentElement;
      }
      const cardLines = [...new Set(
        (container.innerText || '')
          .split('\n')
          .map((l) => l.trim())
          .filter(Boolean)
      )].filter((l) => l.toLowerCase() !== heading.toLowerCase());

      sections.push({ heading, lines: cardLines });
    });

    // Also capture checked checkboxes/radios (useful for amenities, facilities, policies)
    const checkedItems = [];
    main.querySelectorAll('input[type="checkbox"]:checked, input[type="radio"]:checked').forEach((inp) => {
      const label = inp.closest('label')?.innerText
        || (inp.id ? main.querySelector(`label[for="${CSS.escape(inp.id)}"]`)?.innerText : '')
        || inp.getAttribute('aria-label')
        || inp.value
        || '';
      const clean = label.trim().replace(/\s+/g, ' ');
      if (clean && clean.length < 160) checkedItems.push(clean);
    });

    // Capture labelled form values (address, phone, check-in/out times, property type, status)
    const formFields = [];
    main.querySelectorAll('input[type="text"], input[type="email"], input[type="tel"], input[type="url"], input[type="number"], select, textarea').forEach((el) => {
      if (!isVisible(el)) return;
      let value = '';
      if (el.tagName === 'SELECT') {
        value = el.options[el.selectedIndex]?.text?.trim() || el.value || '';
      } else {
        value = (el.value || '').trim();
      }
      if (!value) return;
      const lbl = el.closest('label')?.innerText
        || (el.id ? main.querySelector(`label[for="${CSS.escape(el.id)}"]`)?.innerText : '')
        || el.getAttribute('aria-label')
        || el.getAttribute('name')
        || '';
      const cleanLbl = lbl.trim().replace(/\s+/g, ' ').slice(0, 100);
      if (cleanLbl) formFields.push({ label: cleanLbl, value: value.slice(0, 1000) });
    });

    return {
      pageTitle: document.title,
      lines: [...new Set(lines)].slice(0, 600),
      sections: sections.slice(0, 120),
      checkedItems: [...new Set(checkedItems)],
      formFields,
    };
  });
}

function parseIntMatch(lines, pattern) {
  for (const line of lines) {
    const m = String(line).match(pattern);
    if (m) return Number.parseInt(m[1], 10);
  }
  return null;
}

function parseRoomsFromSection(sectionData) {
  const rooms = [];
  for (const card of sectionData.sections || []) {
    const lines = card.lines || [];
    const idLine = lines.find((l) => /^\(\d{5,}\)$/.test(l));
    if (!idLine && !lines.some((l) => /maximum guests/i.test(l))) continue;

    const extId = idLine ? idLine.match(/\((\d+)\)/)?.[1] : null;
    const sizeLine = lines.find((l) => /(\d+(?:\.\d+)?)\s*(m²|m2|sqm|sq\.?\s*ft\.?|ft²)/i.test(l));
    const sizeMatch = sizeLine ? sizeLine.match(/(\d+(?:\.\d+)?)\s*(m²|m2|sqm|sq\.?\s*ft\.?|ft²)/i) : null;
    const bedLines = lines.filter((l) => /\b(queen|king|twin|double|single|full|sofa|bunk|crib|futon)\s+bed/i.test(l));

    rooms.push({
      externalRoomId: extId,
      roomName: card.heading,
      maxGuests: parseIntMatch(lines, /Maximum guests:\s*(\d+)/i),
      maxAdults: parseIntMatch(lines, /Maximum adults:\s*(\d+)/i),
      maxChildren: parseIntMatch(lines, /Maximum children:\s*(\d+)/i),
      maxInfants: parseIntMatch(lines, /Max\.?\s*infants?:\s*(\d+)/i),
      roomInventory: parseIntMatch(lines, /Number of this type:\s*(\d+)/i),
      roomSizeValue: sizeMatch ? Number.parseFloat(sizeMatch[1]) : null,
      roomSizeUnit: sizeMatch ? sizeMatch[2] : null,
      roomSizeText: sizeMatch ? sizeMatch[0] : null,
      bedTypes: [...new Set(bedLines)],
      missingPhotoNotice: lines.some((l) => /forgot to add a photo/i.test(l)),
      extraAttributes: {
        lines: lines.filter((l) => !/^edit\s+delete/i.test(l)),
      },
      rawDetails: { roomName: card.heading, details: lines },
    });
  }
  return rooms;
}

function parseGeneralInfo(sectionData, hotelId, pageTitleFallback) {
  const fields = sectionData?.formFields || [];
  const findField = (re) => fields.find((f) => re.test(f.label))?.value || null;
  const lines = sectionData?.lines || [];
  const propName = findField(/property name|hotel name/i)
    || String(pageTitleFallback || sectionData?.pageTitle || '').replace(/\s*[·•|].*$/, '').trim()
    || 'Miami River Inn';

  const statusLine = lines.find((l) => /\b(open|bookable|closed|suspended|active)\b/i.test(l) && l.length < 80) || null;
  const starLine = lines.find((l) => /\b[1-5]\s*-?\s*star/i.test(l)) || null;
  const addressLine = findField(/street|address/i) || lines.find((l) => /\b\d{2,5}\s+[A-Za-z].*(st|ave|blvd|rd|dr|way|street|avenue)\b/i.test(l)) || null;

  return {
    propertyId: hotelId,
    propertyName: propName,
    address: addressLine,
    city: findField(/^city/i),
    country: findField(/country/i),
    postalCode: findField(/zip|postal/i),
    propertyType: findField(/property type|type of property/i),
    starRating: findField(/star rating/i) || starLine,
    phone: findField(/phone|telephone/i),
    email: findField(/email/i),
    website: findField(/website/i),
    propertyStatus: findField(/status/i) || statusLine,
    contactDetails: Object.fromEntries(
      fields.filter((f) => /phone|email|contact|name|website/i.test(f.label)).map((f) => [f.label, f.value])
    ),
    sourceUrl: sectionData?.sourceUrl || null,
    rawLines: lines.slice(0, 200),
  };
}

function parseAmenitiesFromSection(sectionData, rooms) {
  const items = [];
  const roomNamesLower = rooms.map((r) => r.roomName.toLowerCase());

  if (sectionData?.checkedItems?.length) {
    for (const label of sectionData.checkedItems) {
      items.push({
        roomName: null,
        externalRoomId: null,
        category: 'General',
        amenityName: label,
        available: true,
        rawText: label,
      });
    }
  }

  for (const sec of sectionData?.sections || []) {
    const matchedRoom = rooms.find((r) => sec.heading.toLowerCase().includes(r.roomName.toLowerCase()));
    for (const line of sec.lines || []) {
      if (line.length < 2 || line.length > 90) continue;
      if (/^(edit|save|cancel|search|select all|deselect|apply to|show more)/i.test(line)) continue;
      if (roomNamesLower.includes(line.toLowerCase())) continue;
      items.push({
        roomName: matchedRoom?.roomName || null,
        externalRoomId: matchedRoom?.externalRoomId || null,
        category: matchedRoom ? 'Room' : sec.heading.slice(0, 60),
        amenityName: line,
        available: true,
        rawText: line,
      });
    }
  }
  // Deduplicate
  const seen = new Set();
  return items.filter((it) => {
    const k = `${it.externalRoomId || ''}|${it.category}|${it.amenityName.toLowerCase()}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

function parseFacilitiesFromSection(sectionData) {
  const facilities = [];
  const add = (category, name, available, details) => {
    if (!name || name.length > 100) return;
    facilities.push({ category, facilityName: name, available, details });
  };

  for (const checked of sectionData?.checkedItems || []) {
    add('Selected Facility', checked, true, null);
  }
  for (const sec of sectionData?.sections || []) {
    for (const line of sec.lines || []) {
      if (line.length < 3 || line.length > 100) continue;
      if (/^(save|cancel|edit|add|yes|no|free|paid)$/i.test(line)) continue;
      add(sec.heading.slice(0, 60), line, null, null);
    }
  }
  const seen = new Set();
  return facilities.filter((f) => {
    const k = `${f.category}|${f.facilityName.toLowerCase()}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

function parsePoliciesFromSection(sectionData, policyScope) {
  const policies = [];
  const classify = (text) => {
    const t = text.toLowerCase();
    if (/check.?in/.test(t)) return 'check_in';
    if (/check.?out/.test(t)) return 'check_out';
    if (/smok/.test(t)) return 'smoking';
    if (/pet/.test(t)) return 'pets';
    if (/age|child|crib|extra bed/.test(t)) return 'age_restriction';
    if (/cancel/.test(t)) return 'cancellation';
    if (/prepay|deposit|payment/.test(t)) return 'prepayment';
    if (/damage/.test(t)) return 'damage_deposit';
    return 'other';
  };

  for (const field of sectionData?.formFields || []) {
    policies.push({
      policyScope,
      policyCategory: classify(field.label),
      policyName: field.label,
      policyValue: field.value,
    });
  }
  for (const sec of sectionData?.sections || []) {
    const joined = (sec.lines || []).slice(0, 12).join(' | ');
    if (!joined) continue;
    policies.push({
      policyScope,
      policyCategory: classify(sec.heading + ' ' + joined),
      policyName: sec.heading,
      policyValue: joined.slice(0, 2000),
    });
  }
  return policies;
}

function parsePublicDescriptions(sectionData, rooms) {
  const propertyDescriptions = [];
  const roomDescriptions = [];
  const lines = sectionData?.lines || [];

  // Detect language labels if shown
  const langMatch = lines.find((l) => /^(english|spanish|french|german|italian|portuguese)/i.test(l));
  const defaultLang = langMatch ? langMatch.slice(0, 20) : 'en';

  for (const sec of sectionData?.sections || []) {
    const fullText = (sec.lines || []).join('\n').trim();
    if (!fullText || fullText.length < 25) continue;
    const matchedRoom = rooms.find((r) => sec.heading.toLowerCase().includes(r.roomName.toLowerCase()));
    if (matchedRoom) {
      roomDescriptions.push({
        externalRoomId: matchedRoom.externalRoomId,
        roomName: matchedRoom.roomName,
        language: defaultLang,
        title: sec.heading,
        text: fullText,
      });
    } else if (/description|about|overview|property|location|what guests|highlights/i.test(sec.heading) || fullText.length > 100) {
      propertyDescriptions.push({
        language: defaultLang,
        title: sec.heading,
        text: fullText,
      });
    }
  }

  // Fallback: if page had rich text without matching sub-headings, preserve entire body as property description
  if (propertyDescriptions.length === 0 && lines.length > 3) {
    propertyDescriptions.push({
      language: defaultLang,
      title: 'View Your Descriptions (Full Text)',
      text: lines.join('\n'),
    });
  }

  return { propertyDescriptions, roomDescriptions, language: defaultLang };
}

async function main() {
  const startUrl = getStartUrl();
  const hotelId = getHotelIdFromUrl(startUrl);
  const profileDir = path.resolve(__dirname, '..', 'booking-browser-profile');
  const startedAt = Date.now();

  const context = await chromium.launchPersistentContext(profileDir, {
    headless: false,
    viewport: null,
    args: ['--start-maximized', '--new-window'],
  });

  const page = context.pages()[0] || (await context.newPage());
  await page.bringToFront().catch(() => {});

  try {
    console.log('Opening Booking.com Extranet:', sanitizeUrl(startUrl));
    await page.goto(startUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.locator('body').waitFor({ state: 'visible', timeout: 30000 });
    await page.waitForTimeout(3000);

    await waitForAuthenticatedExtranet(page);

    const homeTitle = await page.title();
    const links = await collectSidebarLinks(page);
    console.log(`\nDiscovered ${links.length} navigation links:`);
    links.forEach((l) => console.log(`  - ${l.text} → ${l.cleanHref}`));

    // Match each required PDF section (Photos intentionally excluded — paused per PDF p.16)
    const sectionTargets = [
      { key: 'general_info', patterns: [/general info/i, /property info/i, /general_info/i, /property_details/i] },
      { key: 'room_details', patterns: [/^room details$/i, /room details/i, /room_details/i, /manage\/rooms/i] },
      { key: 'room_amenities', patterns: [/room amenities/i, /amenities/i] },
      { key: 'facilities_services', patterns: [/facilities\s*&\s*services/i, /facilities/i] },
      { key: 'property_policies', patterns: [/^policies$/i, /property policies/i, /policies\.html/i] },
      { key: 'reservation_policies', patterns: [/reservation policies/i, /cancellation/i, /policies_cancellation/i] },
    ];

    const descriptionsLink = findLink(links, [
      /view your description/i,
      /descriptions/i,
      /description\.html/i,
    ]);

    const extractedSections = {};
    for (const target of sectionTargets) {
      const link = findLink(links, target.patterns);
      if (!link) {
        console.log(`  [SKIP] No matching link found for [${target.key}]`);
        continue;
      }
      try {
        const data = await navigateAndReadSection(page, link, target.key);
        extractedSections[target.key] = { ...data, sourceUrl: sanitizeUrl(page.url()) };
      } catch (err) {
        console.warn(`  [WARN] Could not extract [${target.key}]: ${err.message}`);
        extractedSections[target.key] = { error: err.message, sourceUrl: link.cleanHref };
      }
    }

    // Parse Dataset 1: PROPERTY_DATA
    const generalInfo = parseGeneralInfo(extractedSections.general_info, hotelId, homeTitle);
    const rooms = extractedSections.room_details ? parseRoomsFromSection(extractedSections.room_details) : [];
    const roomAmenities = extractedSections.room_amenities ? parseAmenitiesFromSection(extractedSections.room_amenities, rooms) : [];
    const facilities = extractedSections.facilities_services ? parseFacilitiesFromSection(extractedSections.facilities_services) : [];
    const propPolicies = extractedSections.property_policies ? parsePoliciesFromSection(extractedSections.property_policies, 'PROPERTY') : [];
    const resPolicies = extractedSections.reservation_policies ? parsePoliciesFromSection(extractedSections.reservation_policies, 'RESERVATION') : [];

    const propertyPayload = {
      ota: 'Booking.com',
      datasetType: 'PROPERTY_DATA',
      externalPropertyId: hotelId,
      propertyName: generalInfo.propertyName,
      sourceUrl: sanitizeUrl(startUrl),
      extractedAt: new Date().toISOString(),
      generalInfo,
      rooms,
      roomAmenities,
      facilities,
      policies: [...propPolicies, ...resPolicies],
      sections: extractedSections,
    };

    // Extract Dataset 2: PUBLIC_DESCRIPTIONS (View Your Descriptions — strictly separate!)
    let descriptionsSection = null;
    if (descriptionsLink) {
      try {
        const data = await navigateAndReadSection(page, descriptionsLink, 'view_your_descriptions');
        descriptionsSection = { ...data, sourceUrl: sanitizeUrl(page.url()) };
      } catch (err) {
        console.warn(`  [WARN] Could not extract [view_your_descriptions]: ${err.message}`);
      }
    } else {
      console.log('  [SKIP] No matching link found for [view_your_descriptions]');
    }

    const parsedDescs = descriptionsSection
      ? parsePublicDescriptions(descriptionsSection, rooms)
      : { propertyDescriptions: [], roomDescriptions: [], language: 'en' };

    const descriptionsPayload = {
      ota: 'Booking.com',
      datasetType: 'PUBLIC_DESCRIPTIONS',
      sourceSection: 'View Your Descriptions',
      externalPropertyId: hotelId,
      propertyName: generalInfo.propertyName,
      sourceUrl: descriptionsSection?.sourceUrl || null,
      language: parsedDescs.language,
      extractedAt: new Date().toISOString(),
      propertyDescriptions: parsedDescs.propertyDescriptions,
      roomDescriptions: parsedDescs.roomDescriptions,
      rawSection: descriptionsSection,
    };

    const durationMs = Date.now() - startedAt;

    // Persist BOTH datasets separately (JSON files + PostgreSQL!)
    const propResult = await ingestPropertyData(propertyPayload, {
      triggerType: 'MANUAL',
      durationMs,
    });
    const descResult = await ingestPublicDescriptions(descriptionsPayload, {
      triggerType: 'MANUAL',
      durationMs,
    });

    console.log('\n================ BASELINE INITIALIZATION COMPLETE ================');
    console.log('PROPERTY_DATA saved to:', propResult.jsonFilePath);
    console.log('  extraction_id:', propResult.extractionId);
    console.log('  rooms:', propResult.roomsInserted);
    console.log('  room_amenities:', propResult.amenitiesInserted);
    console.log('  property_facilities:', propResult.facilitiesInserted);
    console.log('  property_policies:', propResult.policiesInserted);
    console.log('  reference_data baseline rows:', propResult.referenceRows);
    console.log('\nPUBLIC_DESCRIPTIONS (View Your Descriptions) saved SEPARATELY to:', descResult.jsonFilePath);
    console.log('  extraction_id:', descResult.extractionId);
    console.log('  descriptions stored:', descResult.descriptionsInserted);
    console.log('==================================================================\n');
  } finally {
    await pool.end().catch(() => {});
    const keepOpen = String(process.env.KEEP_BROWSER_OPEN ?? 'true').toLowerCase() !== 'false';
    if (keepOpen) {
      console.log('Browser remains open so you can monitor and inspect the pages. Close Chromium or press Ctrl+C when done.');
      await new Promise(() => {});
    } else {
      await context.close().catch(() => {});
    }
  }
}

main().catch((err) => {
  console.error('Baseline extraction failed:', err.message);
  process.exit(1);
});
