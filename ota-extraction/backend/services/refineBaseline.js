const fs = require('node:fs');
const path = require('node:path');
const pool = require('../../database/connection');

const DESC_JSON_PATH = path.resolve(__dirname, '..', '..', 'data', 'extractions', 'booking_public_descriptions.json');

function splitPropertyAndRoomDescriptions(lines, rooms) {
  const idxProp = lines.findIndex((l) => /^Property Description$/i.test(l));
  const idxRoom = lines.findIndex((l) => /^Room Descriptions$/i.test(l));
  const idxFine = lines.findIndex((l) => /^The Fine Print$/i.test(l));

  const propLines = [];
  if (idxProp !== -1) {
    const end = idxRoom !== -1 ? idxRoom : (idxFine !== -1 ? idxFine : lines.length);
    for (let i = idxProp + 1; i < end; i += 1) {
      const l = lines[i];
      if (/^This is the description we use/i.test(l)) continue;
      if (/^Your property description is created/i.test(l)) break;
      if (/^Found a typo|^Tip:|Quick ways to highlight/i.test(l)) break;
      propLines.push(l);
    }
  }

  const roomDescriptions = [];
  if (idxRoom !== -1) {
    const end = idxFine !== -1 ? idxFine : lines.length;
    for (let i = idxRoom + 1; i < end; i += 1) {
      const l = lines[i];
      if (/^These are the descriptions we use/i.test(l)) continue;
      if (/^Request a correction$/i.test(l)) continue;
      if (/^Quick ways to highlight/i.test(l)) break;
      if (l.length < 15) continue;

      // Split "<Room Name> <Description sentence...>"
      const knownPrefixes = [
        'Small Room Shared Bathroom',
        'Standard Queen Room',
        'Two-Bedroom Apartment',
        'One-Bedroom Apartment',
        'Three-Bedroom Suite',
        '3 Bedroom Suite',
        'Deluxe Double Room',
        'Superior Double Room',
        'Deluxe Room',
        'Standard Plus',
        'Premium',
        'Suite',
        'Deluxe',
      ];
      let roomName = null;
      let text = l;
      for (const prefix of knownPrefixes) {
        if (l.startsWith(prefix + ' ')) {
          roomName = prefix;
          text = l.slice(prefix.length).trim();
          break;
        }
      }
      if (!roomName) continue;

      // Map to Extranet room if exact or known synonym
      const normalizedAlias = {
        'Three-Bedroom Suite': '3 Bedroom Suite',
        'Deluxe Room': 'Deluxe',
        'Deluxe Double Room': 'Premium',
        'Superior Double Room': 'Standard Plus',
      };
      const matchName = normalizedAlias[roomName] || roomName;
      const extranetRoom = rooms.find((r) => r.room_name.toLowerCase() === matchName.toLowerCase());

      roomDescriptions.push({
        publicRoomName: roomName,
        matchedExtranetRoomName: extranetRoom?.room_name || null,
        externalRoomId: extranetRoom?.external_room_id || null,
        language: 'en',
        title: roomName,
        text,
      });
    }
  }

  const finePrintLines = [];
  if (idxFine !== -1) {
    for (let i = idxFine + 1; i < lines.length; i += 1) {
      const l = lines[i];
      if (/^Let us know any important details|^Additional Conditions$/i.test(l)) continue;
      if (/^Can't find what you're looking for/i.test(l)) break;
      finePrintLines.push(l);
    }
  }

  return {
    propertyDescription: propLines.join('\n\n').trim(),
    roomDescriptions,
    finePrint: finePrintLines.join('\n\n').trim(),
  };
}

function parseReservationPolicies(lines) {
  const policies = [];
  const patterns = [
    { name: 'Flexible - 3 days (General)', category: 'cancellation' },
    { name: 'Non-refundable (Non Refundable)', category: 'cancellation' },
  ];
  for (const pat of patterns) {
    const idx = lines.findIndex((l) => l === pat.name);
    if (idx === -1) continue;
    const details = [];
    for (let i = idx + 1; i < Math.min(idx + 4, lines.length); i += 1) {
      if (/^Oct \d|^Report from|^\d+$|^US\$|^Edit$|^Delete$/i.test(lines[i])) break;
      details.push(lines[i]);
    }
    policies.push({
      policyScope: 'RESERVATION',
      policyCategory: pat.category,
      policyName: pat.name,
      policyValue: details.join(' '),
    });
  }
  return policies;
}

async function main() {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Load latest Booking.com rooms for linking
    const roomsRes = await client.query(`
      SELECT r.external_room_id, r.room_name
        FROM ota_rooms r
        JOIN extraction_runs e ON e.extraction_id = r.extraction_id
       WHERE e.dataset_type = 'PROPERTY_DATA'
       ORDER BY r.room_id DESC
       LIMIT 9
    `);
    const rooms = roomsRes.rows;

    // 1. Refine PUBLIC_DESCRIPTIONS from raw_ota_data
    const descRawRes = await client.query(`
      SELECT raw_id, extraction_id, property_id, ota_id, source_url, extracted_at, raw_json
        FROM raw_ota_data
       WHERE dataset_type = 'PUBLIC_DESCRIPTIONS'
         AND section_name = 'view_your_descriptions'
       ORDER BY extracted_at DESC
       LIMIT 1
    `);

    let descStats = { property: 0, rooms: 0, finePrint: 0 };
    if (descRawRes.rowCount > 0) {
      const row = descRawRes.rows[0];
      const rawLines = row.raw_json?.rawSection?.lines || [];
      const parsed = splitPropertyAndRoomDescriptions(rawLines, rooms);

      // Replace noisy single blob with cleanly split property + 9 room + fine print rows
      await client.query(
        'DELETE FROM ota_public_descriptions WHERE extraction_id = $1',
        [row.extraction_id]
      );

      if (parsed.propertyDescription) {
        await client.query(
          `INSERT INTO ota_public_descriptions
             (extraction_id, raw_data_id, property_id, ota_id, description_scope, language,
              description_title, description_text, source_section, raw_json, extracted_at)
           VALUES ($1, $2, $3, $4, 'PROPERTY', 'en', 'Property Description', $5, 'View Your Descriptions', $6::jsonb, $7)`,
          [row.extraction_id, row.raw_id, row.property_id, row.ota_id, parsed.propertyDescription, JSON.stringify({ scope: 'PROPERTY', text: parsed.propertyDescription }), row.extracted_at]
        );
        descStats.property = 1;
      }

      for (const rd of parsed.roomDescriptions) {
        await client.query(
          `INSERT INTO ota_public_descriptions
             (extraction_id, raw_data_id, property_id, ota_id, description_scope, external_room_id,
              room_name, language, description_title, description_text, source_section, raw_json, extracted_at)
           VALUES ($1, $2, $3, $4, 'ROOM', $5, $6, 'en', $7, $8, 'View Your Descriptions', $9::jsonb, $10)`,
          [
            row.extraction_id,
            row.raw_id,
            row.property_id,
            row.ota_id,
            rd.externalRoomId,
            rd.publicRoomName,
            rd.publicRoomName,
            rd.text,
            JSON.stringify(rd),
            row.extracted_at,
          ]
        );
        descStats.rooms += 1;
      }

      if (parsed.finePrint) {
        await client.query(
          `INSERT INTO ota_public_descriptions
             (extraction_id, raw_data_id, property_id, ota_id, description_scope, language,
              description_title, description_text, source_section, raw_json, extracted_at)
           VALUES ($1, $2, $3, $4, 'PROPERTY', 'en', 'The Fine Print', $5, 'View Your Descriptions', $6::jsonb, $7)`,
          [row.extraction_id, row.raw_id, row.property_id, row.ota_id, parsed.finePrint, JSON.stringify({ scope: 'FINE_PRINT', text: parsed.finePrint }), row.extracted_at]
        );
        descStats.finePrint = 1;
      }

      // Sync clean JSON file too
      const cleanJson = {
        ...row.raw_json,
        propertyDescriptions: parsed.propertyDescription
          ? [{ language: 'en', title: 'Property Description', text: parsed.propertyDescription }]
          : [],
        roomDescriptions: parsed.roomDescriptions,
        finePrint: parsed.finePrint || null,
      };
      fs.writeFileSync(DESC_JSON_PATH, JSON.stringify(cleanJson, null, 2), 'utf8');
    }

    // 2. Refine RESERVATION policies from raw_ota_data
    const resRaw = await client.query(`
      SELECT raw_id, extraction_id, property_id, ota_id, raw_json
        FROM raw_ota_data
       WHERE dataset_type = 'PROPERTY_DATA' AND section_name = 'reservation_policies'
       ORDER BY extracted_at DESC LIMIT 1
    `);
    let resPolicyCount = 0;
    if (resRaw.rowCount > 0) {
      const r = resRaw.rows[0];
      const parsedPols = parseReservationPolicies(r.raw_json?.lines || []);
      if (parsedPols.length) {
        await client.query(
          "DELETE FROM property_policies WHERE extraction_id = $1 AND policy_scope = 'RESERVATION'",
          [r.extraction_id]
        );
        for (const p of parsedPols) {
          await client.query(
            `INSERT INTO property_policies
               (extraction_id, raw_data_id, property_id, ota_id, policy_scope, policy_category, policy_name, policy_value, raw_json)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)`,
            [r.extraction_id, r.raw_id, r.property_id, r.ota_id, p.policyScope, p.policyCategory, p.policyName, p.policyValue, JSON.stringify(p)]
          );
          resPolicyCount += 1;
        }
      }
    }

    // 3. Save exact GPS coordinates from general_info raw JSONB into property_profiles
    const giRaw = await client.query(`
      SELECT extraction_id, raw_json FROM raw_ota_data
       WHERE dataset_type = 'PROPERTY_DATA' AND section_name = 'general_info'
       ORDER BY extracted_at DESC LIMIT 1
    `);
    if (giRaw.rowCount > 0) {
      const lines = giRaw.rows[0].raw_json?.lines || [];
      const coordLine = lines.find((l) => /-?\d{1,3}\.\d+,\s*-?\d{1,3}\.\d+/.test(l));
      const m = coordLine ? coordLine.match(/(-?\d{1,3}\.\d+),\s*(-?\d{1,3}\.\d+)/) : null;
      if (m) {
        await client.query(
          `UPDATE property_profiles
              SET contact_details = contact_details || jsonb_build_object('coordinates', $2::text)
            WHERE extraction_id = $1`,
          [giRaw.rows[0].extraction_id, `${m[1]}, ${m[2]}`]
        );
      }
    }

    await client.query('COMMIT');
    console.log('Refinement complete:', { descStats, reservationPoliciesParsed: resPolicyCount });
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
