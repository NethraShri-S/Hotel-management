/* Centralised Multi-OTA Hotel Management Dashboard (Booking.com Extranet Style) */
const $ = (s) => document.querySelector(s);
const $$ = (s) => Array.from(document.querySelectorAll(s));

const state = {
  activeTab: 'home',
  summary: null,
  properties: [],
  otas: [],
  roomsData: { rooms: [], canonicalRooms: [] },
  references: [],
  matrix: { otas: [], rooms: [] },
  comparisons: [],
  alerts: [],
  updates: [],
  extractionsHistory: [],
  scheduler: null,
  rules: [],
  health: null,
  roomsView: 'cards',
  cmpMode: 'matrix',
  alertsTab: 'alerts',
};

const ATTR_LABELS = {
  room_name: 'Room Name',
  max_guests: 'Max Guests',
  max_adults: 'Max Adults',
  max_children: 'Max Children',
  max_infants: 'Max Infants',
  room_inventory: 'Room Inventory',
  room_mapping: 'Room Mapping',
};

function esc(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function fmtDate(value) {
  if (!value) return 'Never';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString(undefined, {
    month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
  });
}

function fmtDuration(ms) {
  if (ms == null) return '—';
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function fmtVal(val) {
  if (val === null || val === undefined || val === '') return '—';
  if (typeof val === 'object') return JSON.stringify(val);
  return String(val);
}

function otaBadgeClass(otaName) {
  const n = String(otaName || '').toLowerCase();
  if (n.includes('booking')) return 'badge-booking';
  if (n.includes('demo')) return 'badge-demo';
  return 'badge-ota';
}

function toast(message, type = 'info') {
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = message;
  $('#toastContainer').appendChild(el);
  setTimeout(() => el.remove(), 4200);
}

async function api(url, options = {}) {
  const res = await fetch(url, {
    ...options,
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

function openModal(id) { $(`#${id}`).classList.add('open'); }
function closeModal(id) { $(`#${id}`).classList.remove('open'); }

function switchTab(tab) {
  state.activeTab = tab;
  $$('.nav-tab').forEach((btn) => btn.classList.toggle('active', btn.dataset.tab === tab));
  $$('.view-section').forEach((sec) => sec.classList.toggle('active', sec.id === `view-${tab}`));
  if (window.location.hash !== `#${tab}`) {
    history.replaceState(null, '', `#${tab}`);
  }
}

// ── Data Loading ──────────────────────────────────────────────────────────
async function loadAllData() {
  try {
    const [
      health, summary, properties, otas, roomsData,
      references, matrix, comparisons, alerts, updates,
      extractionsHistory, scheduler, rules,
    ] = await Promise.all([
      api('/api/health'),
      api('/api/dashboard/summary'),
      api('/api/properties'),
      api('/api/otas'),
      api('/api/rooms'),
      api('/api/reference'),
      api('/api/comparisons/matrix'),
      api('/api/comparisons'),
      api('/api/alerts'),
      api('/api/updates'),
      api('/api/extractions?history=true'),
      api('/api/scheduler'),
      api('/api/rules'),
    ]);

    Object.assign(state, {
      health, summary, properties, otas, roomsData,
      references, matrix, comparisons, alerts, updates,
      extractionsHistory, scheduler, rules,
    });

    $('#dbStatusPill').classList.remove('error');
    $('#dbStatusPill').classList.add('connected');
    $('#dbStatusText').textContent = `PostgreSQL: ${health.database}`;

    populateFilterDropdowns();
    renderAll();
  } catch (error) {
    $('#dbStatusPill').classList.remove('connected');
    $('#dbStatusPill').classList.add('error');
    $('#dbStatusText').textContent = 'DB unavailable';
    toast(error.message, 'error');
  }
}

function populateFilterDropdowns() {
  const otaNames = [...new Set(state.otas.map((o) => o.ota_name))];
  ['#roomFilterOta', '#alertFilterOta'].forEach((sel) => {
    const el = $(sel);
    const prev = el.value;
    el.innerHTML = '<option value="ALL">All OTAs</option>' +
      otaNames.map((name) => `<option value="${esc(name)}">${esc(name)}</option>`).join('');
    if ([...el.options].some((o) => o.value === prev)) el.value = prev;
  });
}

function renderAll() {
  renderHeader();
  renderHome();
  renderRoomsView();
  renderComparisonView();
  renderAlertsView();
  renderMappingView();
  renderExtractionsView();
  renderRulesView();
}

// ── Header ────────────────────────────────────────────────────────────────
function renderHeader() {
  const primaryProp = state.properties[0]?.property_name || 'No property';
  $('#headerPropertyName').textContent = primaryProp;
  $('#homeWelcomeTitle').textContent = `${primaryProp} · Overview`;

  const openAlerts = Number(state.summary?.open_alerts || 0);
  const badge = $('#navAlertBadge');
  badge.textContent = openAlerts;
  badge.style.display = openAlerts > 0 ? 'inline-flex' : 'none';

  const unmappedCount = state.roomsData.rooms.filter((r) => !r.canonical_room_id).length;
  const mapBadge = $('#navMappingBadge');
  mapBadge.textContent = unmappedCount;
  mapBadge.style.display = unmappedCount > 0 ? 'inline-flex' : 'none';
}

// ── View 1: Home ──────────────────────────────────────────────────────────
function renderHome() {
  const s = state.summary || {};
  $('#kpiProperties').textContent = s.total_properties ?? 0;
  $('#kpiOtasFoot').textContent = `${s.connected_otas ?? 0} connected OTA platform(s)`;
  $('#kpiRooms').textContent = s.total_room_types ?? 0;
  $('#kpiRoomUnitsFoot').textContent = `${s.total_room_units ?? 0} total room units across latest runs`;
  $('#kpiMatched').textContent = s.matched_attributes ?? 0;
  $('#kpiComparisonsFoot').textContent = `${s.total_comparisons ?? 0} total comparisons performed`;
  $('#kpiOpenAlerts').textContent = s.open_alerts ?? 0;
  $('#kpiMismatchesFoot').textContent = `${s.mismatches ?? 0} detected inconsistenc${Number(s.mismatches) === 1 ? 'y' : 'ies'}`;

  $('#miniOtas').textContent = s.connected_otas ?? 0;
  $('#miniMismatches').textContent = s.mismatches ?? 0;
  $('#miniResolved').textContent = s.resolved_alerts ?? 0;
  $('#miniRefs').textContent = `${s.approved_references ?? 0}/${s.total_canonical_rooms ?? 0}`;
  $('#miniFailed').textContent = s.failed_extractions ?? 0;
  $('#miniLastRun').textContent = fmtDate(s.last_successful_extraction);
  $('#miniNextRun').textContent = s.scheduler_enabled ? fmtDate(s.next_scheduled_extraction) : 'Paused';

  // Baseline approval banner
  const unapproved = Number(s.total_canonical_rooms || 0) > 0 && Number(s.approved_references || 0) < Number(s.total_canonical_rooms || 0);
  $('#baselineCallout').style.display = unapproved ? 'flex' : 'none';

  // Health score
  const matched = Number(s.matched_attributes || 0);
  const mismatched = Number(s.mismatches || 0);
  const missing = Number(s.missing_attributes || 0);
  const denom = matched + mismatched + missing;
  const pct = denom > 0 ? Math.round((matched / denom) * 100) : (Number(s.total_room_types || 0) > 0 ? 100 : 0);

  $('#healthScoreVal').textContent = denom > 0 ? `${pct}%` : '—';
  const fill = $('#healthProgressFill');
  fill.style.width = `${denom > 0 ? pct : 0}%`;
  fill.className = `progress-fill ${pct >= 90 ? '' : pct >= 70 ? 'warn' : 'bad'}`;

  if (denom === 0) {
    $('#healthScoreTitle').textContent = 'Baseline review pending';
    $('#healthScoreDesc').textContent = 'Approve Booking.com rooms as your Centralised Reference or connect a second OTA to compute consistency score.';
  } else if (mismatched === 0 && missing === 0) {
    $('#healthScoreTitle').textContent = 'All comparable attributes aligned';
    $('#healthScoreDesc').textContent = `${matched} of ${denom} checked attributes match across your approved reference and mapped OTAs.`;
  } else {
    $('#healthScoreTitle').textContent = `${mismatched + missing} attribute issue(s) need attention`;
    $('#healthScoreDesc').textContent = `${matched} matching, ${mismatched} mismatched, and ${missing} missing attribute checks detected.`;
  }

  // Home OTA table
  $('#homeOtaRows').innerHTML = state.otas.length
    ? state.otas.map((ota) => `
        <tr>
          <td><span class="badge ${otaBadgeClass(ota.ota_name)}">${esc(ota.ota_name)}</span></td>
          <td><strong>${ota.total_rooms_found ?? 0}</strong></td>
          <td><span class="badge badge-${esc(ota.extraction_status || 'PENDING')}">${esc(ota.extraction_status || 'NONE')}</span></td>
          <td class="text-muted">${esc(fmtDate(ota.extracted_at))}</td>
        </tr>`).join('')
    : '<tr><td colspan="4" class="empty-cell">No OTA sources connected yet.</td></tr>';

  // Inventory chart (Booking.com rooms)
  const bookingRooms = state.roomsData.rooms
    .filter((r) => String(r.ota_name).toLowerCase() === 'booking.com')
    .sort((a, b) => (b.room_inventory || 0) - (a.room_inventory || 0));
  const maxInv = Math.max(1, ...bookingRooms.map((r) => Number(r.room_inventory || 0)));

  $('#inventoryChart').innerHTML = bookingRooms.length
    ? bookingRooms.map((r) => {
        const inv = Number(r.room_inventory || 0);
        const w = Math.round((inv / maxInv) * 100);
        return `<div class="chart-row">
          <div class="chart-name" title="${esc(r.room_name)}">${esc(r.room_name)}</div>
          <div class="chart-track"><div class="chart-bar" style="width:${w}%;"></div></div>
          <div class="chart-val">${inv} units</div>
        </div>`;
      }).join('')
    : '<p class="empty-state">No Booking.com room inventory found.</p>';

  // Home Alerts snapshot
  const activeAlerts = state.alerts
    .filter((a) => ['OPEN', 'UNDER_REVIEW', 'UPDATE_REQUESTED'].includes(a.status))
    .slice(0, 3);
  $('#homeAlertsList').innerHTML = activeAlerts.length
    ? activeAlerts.map((a) => `
        <div class="alert-item severity-${esc(a.severity)}">
          <div class="alert-head">
            <div>
              <h3>${esc(a.room_name)} · ${esc(ATTR_LABELS[a.attribute_name] || a.attribute_name)}</h3>
              <div class="alert-meta">${esc(a.booking_ota_name)}: <b>${esc(fmtVal(a.reference_value))}</b> vs ${esc(a.other_ota_name)}: <b style="color:var(--red);">${esc(fmtVal(a.detected_value))}</b></div>
            </div>
            <div class="alert-badges">
              <span class="badge badge-${esc(a.severity)}">${esc(a.severity)}</span>
              <span class="badge badge-${esc(a.status)}">${esc(a.status.replaceAll('_', ' '))}</span>
            </div>
          </div>
        </div>`).join('')
    : '<p class="empty-state">No active unresolved alerts. Everything looks consistent!</p>';
}

// ── View 2: Rooms & Reference ─────────────────────────────────────────────
function renderRoomsView() {
  $('#roomsViewCardsBtn').classList.toggle('active', state.roomsView === 'cards');
  $('#roomsViewTableBtn').classList.toggle('active', state.roomsView === 'table');
  $('#roomsViewRefBtn').classList.toggle('active', state.roomsView === 'ref');

  $('#roomsFilterCard').style.display = state.roomsView === 'ref' ? 'none' : 'block';
  $('#roomsCardsPane').style.display = state.roomsView === 'cards' ? 'grid' : 'none';
  $('#roomsTablePane').style.display = state.roomsView === 'table' ? 'block' : 'none';
  $('#roomsRefPane').style.display = state.roomsView === 'ref' ? 'block' : 'none';

  const otaFilter = $('#roomFilterOta').value;
  const search = $('#roomFilterSearch').value.trim().toLowerCase();
  const filtered = state.roomsData.rooms.filter((r) => {
    if (otaFilter !== 'ALL' && r.ota_name !== otaFilter) return false;
    if (search && !(`${r.room_name} ${r.external_room_id || ''} ${r.ota_name}`.toLowerCase().includes(search))) return false;
    return true;
  });
  $('#roomFilterCount').textContent = `${filtered.length} room record(s)`;

  // Cards view
  $('#roomsCardsPane').innerHTML = filtered.length
    ? filtered.map((r) => `
        <article class="room-card">
          <div class="room-card-top">
            <div>
              <h3>${esc(r.room_name)}</h3>
              <span class="room-id-tag">ID: ${esc(r.external_room_id || 'N/A')} · ${esc(r.property_name)}</span>
            </div>
            <span class="badge ${otaBadgeClass(r.ota_name)}">${esc(r.ota_name)}</span>
          </div>
          ${r.missing_photo_notice ? '<div><span class="badge badge-photo-warn">📷 Missing photo notice on OTA</span></div>' : ''}
          <div class="room-specs">
            <div class="room-spec-item"><span>Max guests</span><strong>${esc(r.max_guests ?? '—')}</strong></div>
            <div class="room-spec-item"><span>Inventory</span><strong>${esc(r.room_inventory ?? '—')}</strong></div>
            <div class="room-spec-item"><span>Max adults</span><strong>${esc(r.max_adults ?? '—')}</strong></div>
            <div class="room-spec-item"><span>Max children</span><strong>${esc(r.max_children ?? '—')}</strong></div>
            <div class="room-spec-item"><span>Max infants</span><strong>${esc(r.max_infants ?? '—')}</strong></div>
            <div class="room-spec-item"><span>Ref status</span><strong>${r.reference_approved ? '✓ Approved' : 'Draft'}</strong></div>
          </div>
          <div class="room-card-footer">
            <span class="text-muted">${esc(r.internal_room_name ? `Mapped: ${r.internal_room_name}` : 'Unmapped')}</span>
            <button class="btn btn-ghost btn-sm view-raw-room-btn" data-room-id="${esc(r.room_id)}" type="button">{ } JSONB</button>
          </div>
        </article>`).join('')
    : '<div class="empty-state" style="grid-column:1/-1;">No rooms match the current filter.</div>';

  // Table view
  $('#roomsTableBody').innerHTML = filtered.length
    ? filtered.map((r) => `
        <tr>
          <td><span class="badge ${otaBadgeClass(r.ota_name)}">${esc(r.ota_name)}</span></td>
          <td class="mono">${esc(r.external_room_id || '—')}</td>
          <td><strong>${esc(r.room_name)}</strong></td>
          <td>${esc(r.max_guests ?? '—')}</td>
          <td>${esc(r.max_adults ?? '—')}</td>
          <td>${esc(r.max_children ?? '—')}</td>
          <td>${esc(r.max_infants ?? '—')}</td>
          <td><strong>${esc(r.room_inventory ?? '—')}</strong></td>
          <td>${r.missing_photo_notice ? '<span class="badge badge-photo-warn">Add photos</span>' : '<span class="text-muted">OK</span>'}</td>
          <td><button class="btn btn-ghost btn-sm view-raw-room-btn" data-room-id="${esc(r.room_id)}" type="button">Inspect</button></td>
        </tr>`).join('')
    : '<tr><td colspan="10" class="empty-cell">No matching rooms.</td></tr>';

  // Reference baseline table
  $('#referenceTableBody').innerHTML = state.references.length
    ? state.references.map((ref) => `
        <tr>
          <td><strong>${esc(ref.internal_room_name)}</strong><div class="text-muted">${esc(ref.property_name)}</div></td>
          <td><span class="badge badge-${ref.reference_approved ? 'APPROVED' : 'DRAFT'}">${ref.reference_approved ? 'APPROVED' : 'DRAFT'}</span></td>
          <td>${esc(ref.max_guests ?? '—')}</td>
          <td>${esc(ref.max_adults ?? '—')}</td>
          <td>${esc(ref.max_children ?? '—')}</td>
          <td>${esc(ref.max_infants ?? '—')}</td>
          <td>${esc(ref.room_inventory ?? '—')}</td>
          <td>${(ref.mapped_otas || []).map((m) => `<span class="badge ${otaBadgeClass(m.ota_name)}" style="margin:2px;">${esc(m.ota_name)}</span>`).join('')}</td>
          <td class="text-muted">${ref.approved_by ? `${esc(ref.approved_by)}<br>${esc(fmtDate(ref.approved_at))}` : '—'}</td>
          <td><button class="btn btn-secondary btn-sm edit-ref-btn" data-ref-id="${esc(ref.canonical_room_id)}" type="button">Edit / Approve</button></td>
        </tr>`).join('')
    : '<tr><td colspan="10" class="empty-cell">No centralised reference rooms yet. Run a comparison or approve baseline first.</td></tr>';
}

// ── View 3: OTA Comparison Matrix ─────────────────────────────────────────
function renderComparisonView() {
  $('#cmpModeMatrixBtn').classList.toggle('active', state.cmpMode === 'matrix');
  $('#cmpModeLogBtn').classList.toggle('active', state.cmpMode === 'log');
  $('#cmpMatrixWrap').style.display = state.cmpMode === 'matrix' ? 'block' : 'none';
  $('#cmpLogWrap').style.display = state.cmpMode === 'log' ? 'block' : 'none';

  const statusFilter = $('#cmpFilterStatus').value;
  const attrFilter = $('#cmpFilterAttr').value;
  const search = $('#cmpFilterSearch').value.trim().toLowerCase();

  // Matrix view
  const otas = state.matrix.otas || [];
  $('#cmpMatrixHead').innerHTML = `<tr>
    <th>Room</th>
    <th>Attribute</th>
    <th>Centralised Reference</th>
    ${otas.map((o) => `<th>${esc(o)}</th>`).join('')}
    <th>Result</th>
  </tr>`;

  const matrixRows = [];
  for (const room of state.matrix.rooms || []) {
    if (search && !room.internalRoomName.toLowerCase().includes(search)) continue;
    for (const [attr, data] of Object.entries(room.attributes || {})) {
      if (attrFilter !== 'ALL' && attr !== attrFilter) continue;
      if (statusFilter !== 'ALL' && data.status !== statusFilter) continue;
      matrixRows.push(`<tr>
        <td><strong>${esc(room.internalRoomName)}</strong>${room.referenceApproved ? '' : ' <span class="badge badge-DRAFT" style="font-size:10px;">Unapproved ref</span>'}</td>
        <td>${esc(ATTR_LABELS[attr] || attr)}</td>
        <td class="matrix-cell-ref">${esc(fmtVal(data.referenceValue))}</td>
        ${otas.map((o) => {
          const val = data.values?.[o];
          const cls = data.status === 'MISMATCH' && val != null && data.referenceValue != null && String(val) !== String(data.referenceValue)
            ? 'matrix-cell-mismatch'
            : data.status === 'MATCH' ? 'matrix-cell-match' : '';
          return `<td class="${cls}">${esc(fmtVal(val))}</td>`;
        }).join('')}
        <td><span class="badge badge-${esc(data.status)}">${esc(data.status.replaceAll('_', ' '))}</span></td>
      </tr>`);
    }
  }
  $('#cmpMatrixBody').innerHTML = matrixRows.length
    ? matrixRows.join('')
    : `<tr><td colspan="${4 + otas.length}" class="empty-cell">No comparison records match the current filters.</td></tr>`;

  // Detailed log view
  const logRows = state.comparisons.filter((row) => {
    if (statusFilter !== 'ALL' && row.comparison_status !== statusFilter) return false;
    if (attrFilter !== 'ALL' && row.attribute_name !== attrFilter) return false;
    if (search && !String(row.room_name || '').toLowerCase().includes(search)) return false;
    return true;
  });

  $('#cmpLogBody').innerHTML = logRows.length
    ? logRows.map((row) => `
        <tr>
          <td><strong>${esc(row.room_name || 'Mapping review')}</strong></td>
          <td>${esc(ATTR_LABELS[row.attribute_name] || row.attribute_name)}</td>
          <td class="mono">${esc(fmtVal(row.reference_value))}</td>
          <td>${Object.entries(row.compared_values || {}).map(([k, v]) =>
            `<span class="badge ${otaBadgeClass(k)}" style="margin:2px;">${esc(k)}: ${esc(fmtVal(v))}</span>`
          ).join('')}</td>
          <td class="text-muted">${esc(row.comparison_scope || 'CROSS_OTA')}</td>
          <td><span class="badge badge-${esc(row.comparison_status)}">${esc(row.comparison_status.replaceAll('_', ' '))}</span></td>
          <td class="text-muted">${esc(fmtDate(row.compared_at))}</td>
        </tr>`).join('')
    : '<tr><td colspan="7" class="empty-cell">No comparison entries found.</td></tr>';
}

// ── View 4: Alerts & Updates ──────────────────────────────────────────────
function renderAlertsView() {
  $('#alertsTabBtn').classList.toggle('active', state.alertsTab === 'alerts');
  $('#updatesTabBtn').classList.toggle('active', state.alertsTab === 'updates');
  $('#alertsPane').style.display = state.alertsTab === 'alerts' ? 'block' : 'none';
  $('#updatesPane').style.display = state.alertsTab === 'updates' ? 'block' : 'none';

  const st = $('#alertFilterStatus').value;
  const sev = $('#alertFilterSeverity').value;
  const ota = $('#alertFilterOta').value;
  const attr = $('#alertFilterAttr').value;
  const q = $('#alertFilterSearch').value.trim().toLowerCase();

  const filtered = state.alerts.filter((a) => {
    if (st === 'ACTIVE' && !['OPEN', 'UNDER_REVIEW', 'UPDATE_REQUESTED'].includes(a.status)) return false;
    if (st !== 'ALL' && st !== 'ACTIVE' && a.status !== st) return false;
    if (sev !== 'ALL' && a.severity !== sev) return false;
    if (ota !== 'ALL' && a.other_ota_name !== ota && a.booking_ota_name !== ota) return false;
    if (attr !== 'ALL' && a.attribute_name !== attr) return false;
    if (q && !(`${a.room_name} ${a.attribute_name} ${a.mismatch_description}`.toLowerCase().includes(q))) return false;
    return true;
  });

  $('#alertsList').innerHTML = filtered.length
    ? filtered.map((a) => {
        const active = ['OPEN', 'UNDER_REVIEW', 'UPDATE_REQUESTED'].includes(a.status);
        return `<article class="alert-item severity-${esc(a.severity)} status-${esc(a.status)}">
          <div class="alert-head">
            <div>
              <h3>${esc(a.room_name)} · ${esc(ATTR_LABELS[a.attribute_name] || a.attribute_name)}</h3>
              <div class="alert-meta">${esc(a.property_name)} · Detected ${esc(fmtDate(a.detected_at))}${a.resolved_at ? ` · Resolved ${esc(fmtDate(a.resolved_at))}` : ''}</div>
            </div>
            <div class="alert-badges">
              <span class="badge badge-${esc(a.severity)}">${esc(a.severity)}</span>
              <span class="badge badge-${esc(a.status)}">${esc(a.status.replaceAll('_', ' '))}</span>
            </div>
          </div>
          <div class="diff-strip">
            <div class="diff-box"><span>${esc(a.booking_ota_name)}</span><strong>${esc(fmtVal(a.reference_value))}</strong></div>
            <span class="diff-arrow">≠</span>
            <div class="diff-box detected"><span>${esc(a.other_ota_name)}</span><strong>${esc(fmtVal(a.detected_value))}</strong></div>
            <div style="flex:1;min-width:180px;color:var(--ink-secondary);font-size:12.5px;">${esc(a.mismatch_description)}</div>
          </div>
          ${a.latest_update ? `<div class="text-muted">Latest update: <span class="badge badge-${esc(a.latest_update.update_status)}">${esc(a.latest_update.update_status.replaceAll('_', ' '))}</span> · Requested: <b>${esc(fmtVal(a.latest_update.requested_value))}</b> on ${esc(a.latest_update.ota_platform)} (${esc(fmtDate(a.latest_update.initiated_at))})</div>` : ''}
          ${a.notes ? `<div class="text-muted" style="white-space:pre-line;">Notes: ${esc(a.notes)}</div>` : ''}
          <div class="alert-actions">
            ${a.status === 'OPEN' ? `<button class="btn btn-ghost btn-sm alert-status-btn" data-id="${esc(a.alert_id)}" data-status="UNDER_REVIEW" type="button">Mark under review</button>` : ''}
            ${active ? `<button class="btn btn-primary btn-sm alert-update-btn" data-id="${esc(a.alert_id)}" type="button">Request authorised update</button>` : ''}
            ${a.status === 'UPDATE_REQUESTED' ? `<button class="btn btn-success btn-sm alert-verify-btn" data-id="${esc(a.alert_id)}" type="button">Verify update</button>` : ''}
            ${active ? `<button class="btn btn-danger-outline btn-sm alert-status-btn" data-id="${esc(a.alert_id)}" data-status="DISMISSED" type="button">Dismiss</button>` : ''}
            ${!active ? `<button class="btn btn-ghost btn-sm alert-status-btn" data-id="${esc(a.alert_id)}" data-status="OPEN" type="button">Reopen alert</button>` : ''}
          </div>
        </article>`;
      }).join('')
    : '<p class="empty-state">No alerts match the selected filters.</p>';

  // Updates History table
  $('#updatesTableBody').innerHTML = state.updates.length
    ? state.updates.map((u) => `
        <tr>
          <td class="mono">#${esc(u.update_id)}</td>
          <td><strong>${esc(u.room_name)}</strong><div class="text-muted">${esc(ATTR_LABELS[u.attribute_name] || u.attribute_name)}</div></td>
          <td><span class="badge ${otaBadgeClass(u.ota_platform)}">${esc(u.ota_platform)}</span></td>
          <td class="mono">${esc(fmtVal(u.previous_value))}</td>
          <td class="mono"><strong>${esc(fmtVal(u.requested_value))}</strong></td>
          <td class="text-muted">${esc(u.action_type.replaceAll('_', ' '))}</td>
          <td><span class="badge badge-${esc(u.update_status)}">${esc(u.update_status.replaceAll('_', ' '))}</span></td>
          <td class="text-muted">${esc(fmtDate(u.initiated_at))}<br>${esc(u.initiated_by)}</td>
          <td class="text-muted">${u.verified_at ? esc(fmtDate(u.verified_at)) : 'Pending'}</td>
        </tr>`).join('')
    : '<tr><td colspan="9" class="empty-cell">No update requests have been recorded yet.</td></tr>';
}

// ── View 5: Room Mapping ──────────────────────────────────────────────────
function renderMappingView() {
  const unmapped = state.roomsData.rooms.filter((r) => !r.canonical_room_id);
  const mapped = state.roomsData.rooms.filter((r) => Boolean(r.canonical_room_id));

  $('#unmappedCountBadge').textContent = `${unmapped.length} unmapped`;

  $('#unmappedList').innerHTML = unmapped.length
    ? unmapped.map((room) => {
        const opts = state.roomsData.canonicalRooms
          .filter((c) => String(c.property_id) === String(room.property_id))
          .map((c) => `<option value="${esc(c.canonical_room_id)}">${esc(c.internal_room_name)}</option>`)
          .join('');
        const sug = room.mappingSuggestion;
        return `<article class="mapping-card unmapped">
          <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:10px;flex-wrap:wrap;">
            <div>
              <strong>${esc(room.room_name)}</strong> <span class="badge ${otaBadgeClass(room.ota_name)}">${esc(room.ota_name)}</span>
              <div class="text-muted">${esc(room.property_name)} · Max guests: ${esc(room.max_guests ?? '—')} · ${sug ? `Suggested: <b>${esc(sug.internalRoomName)}</b> (${Math.round(sug.confidence * 100)}% score)` : 'No close suggestion'}</div>
            </div>
            <span class="badge badge-NEEDS_MAPPING">NEEDS MAPPING</span>
          </div>
          <form class="mapping-form" data-room-id="${esc(room.room_id)}">
            <div class="field">
              <label>Link to existing internal room</label>
              <select name="canonicalRoomId" class="map-select">
                <option value="">— Create new identity —</option>${opts}
              </select>
            </div>
            <div class="field">
              <label>Or new internal room name</label>
              <input name="internalRoomName" placeholder="Enter internal room name">
            </div>
            <button class="btn btn-primary btn-sm" type="submit">Save mapping</button>
          </form>
        </article>`;
      }).join('')
    : '<p class="empty-state">All extracted OTA rooms are mapped to an internal room identity!</p>';

  $('#mappedTableBody').innerHTML = mapped.length
    ? mapped.map((r) => {
        const conf = Math.round(Number(r.confidence || 0) * 100);
        return `<tr>
          <td><strong>${esc(r.internal_room_name)}</strong></td>
          <td><span class="badge ${otaBadgeClass(r.ota_name)}">${esc(r.ota_name)}</span></td>
          <td>${esc(r.room_name)}</td>
          <td class="mono">${esc(r.external_room_id || '—')}</td>
          <td><span class="badge badge-NOT_COMPARABLE">${esc(r.mapping_method || 'AUTO')}</span></td>
          <td><span class="conf-bar"><span class="conf-fill" style="width:${conf}%;"></span></span>${conf}%</td>
          <td><span class="badge badge-${esc(r.mapping_status || 'MAPPED')}">${esc(r.mapping_status || 'MAPPED')}</span></td>
          <td><button class="btn btn-ghost btn-sm unlink-map-btn" data-room-id="${esc(r.room_id)}" type="button">Unlink</button></td>
        </tr>`;
      }).join('')
    : '<tr><td colspan="8" class="empty-cell">No active mappings yet.</td></tr>';
}

// ── View 6: Extractions & Scheduler ───────────────────────────────────────
function renderExtractionsView() {
  const sc = state.scheduler;
  if (sc) {
    $('#schedEnabledToggle').checked = Boolean(sc.enabled);
    const intervalSel = $('#schedIntervalSelect');
    if ([...intervalSel.options].some((o) => Number(o.value) === Number(sc.intervalMinutes))) {
      intervalSel.value = String(sc.intervalMinutes);
    }
    $('#schedCompareAfterCheck').checked = Boolean(sc.compareAfterExtraction);
    $('#schedTimingText').innerHTML = sc.isRunning
      ? '<strong style="color:var(--bk-blue);">Extraction currently running (overlap lock active)…</strong>'
      : `Last run: <b>${esc(fmtDate(sc.lastRunAt))}</b>${sc.lastStatus ? ` (${esc(sc.lastStatus)})` : ''} · Next: <b>${sc.enabled ? esc(fmtDate(sc.nextRunAt)) : 'Paused'}</b>`;
  }

  $('#extractionHistoryBody').innerHTML = state.extractionsHistory.length
    ? state.extractionsHistory.map((e) => `
        <tr>
          <td class="mono">#${esc(e.extraction_id)}</td>
          <td>${esc(e.property_name)}</td>
          <td><span class="badge ${otaBadgeClass(e.ota_name)}">${esc(e.ota_name)}</span></td>
          <td class="text-muted">${esc(e.trigger_type || 'MANUAL')}</td>
          <td><span class="badge badge-${esc(e.extraction_status || 'SUCCESS')}">${esc(e.extraction_status || 'SUCCESS')}</span></td>
          <td><strong>${e.total_rooms_found ?? 0}</strong></td>
          <td class="mono">${esc(fmtDuration(e.duration_ms))}</td>
          <td class="text-muted">${esc(fmtDate(e.extracted_at))}</td>
          <td>
            <button class="btn btn-ghost btn-sm view-payload-btn" data-id="${esc(e.extraction_id)}" type="button">JSONB</button>
            ${e.error_message ? `<div class="text-muted" style="color:var(--red);max-width:220px;margin-top:3px;">${esc(e.error_message)}</div>` : ''}
          </td>
        </tr>`).join('')
    : '<tr><td colspan="9" class="empty-cell">No extraction history recorded.</td></tr>';
}

// ── View 7: Rules & Settings ──────────────────────────────────────────────
function renderRulesView() {
  $('#rulesTableBody').innerHTML = state.rules.map((r) => `
    <tr data-attr="${esc(r.attribute_name)}">
      <td><strong>${esc(r.display_label)}</strong><div class="mono">${esc(r.attribute_name)}</div></td>
      <td><label class="switch"><input type="checkbox" class="rule-toggle" data-field="enabled" ${r.enabled ? 'checked' : ''}><span class="slider"></span></label></td>
      <td><input type="checkbox" class="rule-check" data-field="alert_on_mismatch" ${r.alert_on_mismatch ? 'checked' : ''}></td>
      <td><input type="checkbox" class="rule-check" data-field="alert_on_missing" ${r.alert_on_missing ? 'checked' : ''}></td>
      <td>
        <select class="rule-severity" data-field="severity" style="padding:5px 8px;border:1px solid var(--border-strong);border-radius:6px;">
          ${['HIGH', 'MEDIUM', 'LOW', 'INFO'].map((s) => `<option value="${s}" ${r.severity === s ? 'selected' : ''}>${s}</option>`).join('')}
        </select>
      </td>
      <td class="text-muted" style="max-width:340px;">${esc(r.description || '')}</td>
    </tr>`).join('');

  const h = state.health?.envConfigured || {};
  $('#settingsHealthBody').innerHTML = `
    <div class="grid-even">
      <div style="display:grid;gap:8px;">
        <div><strong>PostgreSQL Database:</strong> <span class="badge badge-SUCCESS">${esc(state.health?.database || 'ota_sync')} connected</span></div>
        <div><strong>DB Credentials via .env:</strong> <span class="badge badge-${h.databaseConfigured ? 'SUCCESS' : 'FAILED'}">${h.databaseConfigured ? 'Configured (hidden)' : 'Missing'}</span></div>
        <div><strong>Booking.com Extranet URL (.env):</strong> <span class="badge badge-${h.bookingExtranetUrl ? 'SUCCESS' : 'PENDING'}">${h.bookingExtranetUrl ? 'Configured' : 'Set BOOKING_EXTRANET_URL in .env for live runs'}</span></div>
        <div><strong>Saved JSON Backup Present:</strong> <span class="badge badge-${h.backupFilePresent ? 'SUCCESS' : 'NOT_COMPARABLE'}">${h.backupFilePresent ? 'booking_room_details.json found' : 'Not found'}</span></div>
      </div>
      <div class="text-muted" style="line-height:1.6;">
        <strong>Security &amp; Data Integrity Notes:</strong><br>
        • Credentials stay in environment variables (excluded via <code>.gitignore</code>).<br>
        • Session tokens (<code>ses=</code>) are stripped before storing extraction URLs.<br>
        • Failed extraction runs are logged without overwriting last known good data.<br>
        • Authorised updates never modify OTA listings without explicit operator confirmation.
      </div>
    </div>`;
}

// ── Actions ───────────────────────────────────────────────────────────────
async function runComparison() {
  const btn = $('#cmpRunBtn');
  const hBtn = $('#headerRunCompareBtn');
  btn.disabled = hBtn.disabled = true;
  try {
    const res = await api('/api/comparisons/run', {
      method: 'POST',
      body: JSON.stringify({ compareInventory: $('#compareInventoryCheck').checked }),
    });
    toast(`Comparison complete: ${res.matchCount} matched, ${res.mismatchCount} mismatch(es), ${res.newAlertsCount} new alert(s).`, 'success');
    await loadAllData();
  } catch (e) {
    toast(e.message, 'error');
  } finally {
    btn.disabled = hBtn.disabled = false;
  }
}

async function runLiveExtraction() {
  const b1 = $('#headerRunExtractBtn');
  const b2 = $('#runLiveExtractBtn');
  b1.disabled = b2.disabled = true;
  toast('Starting Playwright extraction from Booking.com…', 'info');
  try {
    const res = await api('/api/extractions/run', { method: 'POST', body: JSON.stringify({}) });
    toast(res.message, 'success');
    await loadAllData();
  } catch (e) {
    toast(`Extraction stopped: ${e.message}`, 'error');
    await loadAllData();
  } finally {
    b1.disabled = b2.disabled = false;
  }
}

async function approveBaseline() {
  try {
    const res = await api('/api/reference/approve-baseline', {
      method: 'POST',
      body: JSON.stringify({ approvedBy: 'Property Manager' }),
    });
    toast(res.message, 'success');
    await loadAllData();
  } catch (e) {
    toast(e.message, 'error');
  }
}

// ── Event Wiring ──────────────────────────────────────────────────────────
function wireEvents() {
  // Navigation tabs
  $$('.nav-tab').forEach((btn) => btn.addEventListener('click', () => switchTab(btn.dataset.tab)));
  document.body.addEventListener('click', (e) => {
    const goto = e.target.closest('[data-goto]');
    if (goto) switchTab(goto.dataset.goto);

    const close = e.target.closest('[data-close-modal]');
    if (close) closeModal(close.dataset.closeModal);
  });

  // Backdrop click closes modal
  $$('.modal-backdrop').forEach((m) => {
    m.addEventListener('click', (e) => { if (e.target === m) closeModal(m.id); });
  });

  // Header actions
  $('#headerRefreshBtn').addEventListener('click', async () => { await loadAllData(); toast('Dashboard refreshed.', 'success'); });
  $('#headerRunCompareBtn').addEventListener('click', runComparison);
  $('#cmpRunBtn').addEventListener('click', runComparison);
  $('#headerRunExtractBtn').addEventListener('click', runLiveExtraction);
  $('#runLiveExtractBtn').addEventListener('click', runLiveExtraction);

  // Baseline approval buttons
  $('#homeApproveBaselineBtn').addEventListener('click', approveBaseline);
  $('#calloutApproveBtn').addEventListener('click', () => { state.roomsView = 'ref'; switchTab('rooms'); renderRoomsView(); });
  $('#roomsApproveBaselineBtn').addEventListener('click', approveBaseline);
  $('#refApproveAllBtn').addEventListener('click', approveBaseline);
  $('#homeGoAlertsBtn').addEventListener('click', () => switchTab('alerts'));

  // Rooms sub-views & filters
  $('#roomsViewCardsBtn').addEventListener('click', () => { state.roomsView = 'cards'; renderRoomsView(); });
  $('#roomsViewTableBtn').addEventListener('click', () => { state.roomsView = 'table'; renderRoomsView(); });
  $('#roomsViewRefBtn').addEventListener('click', () => { state.roomsView = 'ref'; renderRoomsView(); });
  $('#roomFilterOta').addEventListener('change', renderRoomsView);
  $('#roomFilterSearch').addEventListener('input', renderRoomsView);

  // Comparison sub-views & filters
  $('#cmpModeMatrixBtn').addEventListener('click', () => { state.cmpMode = 'matrix'; renderComparisonView(); });
  $('#cmpModeLogBtn').addEventListener('click', () => { state.cmpMode = 'log'; renderComparisonView(); });
  $('#cmpFilterStatus').addEventListener('change', renderComparisonView);
  $('#cmpFilterAttr').addEventListener('change', renderComparisonView);
  $('#cmpFilterSearch').addEventListener('input', renderComparisonView);

  // Alerts sub-views & filters
  $('#alertsTabBtn').addEventListener('click', () => { state.alertsTab = 'alerts'; renderAlertsView(); });
  $('#updatesTabBtn').addEventListener('click', () => { state.alertsTab = 'updates'; renderAlertsView(); });
  ['#alertFilterStatus', '#alertFilterSeverity', '#alertFilterOta', '#alertFilterAttr'].forEach((id) =>
    $(id).addEventListener('change', renderAlertsView)
  );
  $('#alertFilterSearch').addEventListener('input', renderAlertsView);

  // Import saved JSON backup
  $('#importBackupJsonBtn').addEventListener('click', async () => {
    try {
      const res = await api('/api/extractions/import-json', { method: 'POST', body: JSON.stringify({ compareAfter: true }) });
      toast(res.message, 'success');
      await loadAllData();
    } catch (e) {
      toast(e.message, 'error');
    }
  });

  // Save scheduler
  $('#saveSchedulerBtn').addEventListener('click', async () => {
    try {
      await api('/api/scheduler', {
        method: 'PATCH',
        body: JSON.stringify({
          enabled: $('#schedEnabledToggle').checked,
          intervalMinutes: Number($('#schedIntervalSelect').value),
          compareAfterExtraction: $('#schedCompareAfterCheck').checked,
        }),
      });
      toast('Scheduler configuration saved.', 'success');
      await loadAllData();
    } catch (e) {
      toast(e.message, 'error');
    }
  });

  // Copy JSON button
  $('#copyJsonBtn').addEventListener('click', async () => {
    await navigator.clipboard.writeText($('#jsonModalContent').textContent).catch(() => {});
    toast('Copied JSON payload to clipboard.', 'success');
  });

  // Dynamic click handlers
  document.body.addEventListener('click', async (e) => {
    // Raw room JSONB viewer
    const rawBtn = e.target.closest('.view-raw-room-btn');
    if (rawBtn) {
      try {
        const data = await api(`/api/rooms/${rawBtn.dataset.roomId}/raw`);
        $('#jsonModalTitle').textContent = `Room Raw JSONB · ${data.room_name} (${data.ota_name})`;
        $('#jsonModalContent').textContent = JSON.stringify(data, null, 2);
        openModal('jsonModal');
      } catch (err) { toast(err.message, 'error'); }
      return;
    }

    // Raw extraction payload viewer
    const payBtn = e.target.closest('.view-payload-btn');
    if (payBtn) {
      try {
        const data = await api(`/api/extractions/${payBtn.dataset.id}/payload`);
        $('#jsonModalTitle').textContent = `Extraction #${data.extraction_id} Raw Payload · ${data.ota_name}`;
        $('#jsonModalContent').textContent = JSON.stringify(data.raw_payload, null, 2);
        openModal('jsonModal');
      } catch (err) { toast(err.message, 'error'); }
      return;
    }

    // Edit reference room modal
    const refBtn = e.target.closest('.edit-ref-btn');
    if (refBtn) {
      const ref = state.references.find((r) => String(r.canonical_room_id) === refBtn.dataset.refId);
      if (!ref) return;
      $('#refId').value = ref.canonical_room_id;
      $('#refName').value = ref.internal_room_name;
      $('#refGuests').value = ref.max_guests ?? '';
      $('#refAdults').value = ref.max_adults ?? '';
      $('#refChildren').value = ref.max_children ?? '';
      $('#refInfants').value = ref.max_infants ?? '';
      $('#refInventory').value = ref.room_inventory ?? '';
      $('#refApprovedBy').value = ref.approved_by || 'Property Manager';
      $('#refApprovedCheck').checked = Boolean(ref.reference_approved);
      openModal('refModal');
      return;
    }

    // Alert status quick buttons
    const stBtn = e.target.closest('.alert-status-btn');
    if (stBtn) {
      try {
        await api(`/api/alerts/${stBtn.dataset.id}`, {
          method: 'PATCH',
          body: JSON.stringify({ status: stBtn.dataset.status }),
        });
        toast(`Alert updated to ${stBtn.dataset.status.replaceAll('_', ' ')}.`, 'success');
        await loadAllData();
      } catch (err) { toast(err.message, 'error'); }
      return;
    }

    // Request authorised update modal
    const updBtn = e.target.closest('.alert-update-btn');
    if (updBtn) {
      const alert = state.alerts.find((a) => String(a.alert_id) === updBtn.dataset.id);
      if (!alert) return;
      $('#updAlertId').value = alert.alert_id;
      $('#updRequestedValue').value = fmtVal(alert.reference_value) === '—' ? '' : fmtVal(alert.reference_value);
      $('#updNotes').value = '';
      $('#updConfirmCheck').checked = false;
      $('#updDiffSummary').innerHTML = `
        <div class="diff-box"><span>${esc(alert.booking_ota_name)}</span><strong>${esc(fmtVal(alert.reference_value))}</strong></div>
        <span class="diff-arrow">→</span>
        <div class="diff-box detected"><span>${esc(alert.other_ota_name)}</span><strong>${esc(fmtVal(alert.detected_value))}</strong></div>
        <div style="flex:1;"><strong>${esc(alert.room_name)}</strong><div class="text-muted">${esc(ATTR_LABELS[alert.attribute_name] || alert.attribute_name)}</div></div>`;
      openModal('updateModal');
      return;
    }

    // Verify alert update
    const verBtn = e.target.closest('.alert-verify-btn');
    if (verBtn) {
      try {
        const res = await api(`/api/alerts/${verBtn.dataset.id}/verify`, {
          method: 'POST',
          body: JSON.stringify({ confirmVerified: false }),
        });
        toast(res.message, res.verified ? 'success' : 'info');
        await loadAllData();
      } catch (err) { toast(err.message, 'error'); }
      return;
    }

    // Unlink mapping
    const unlinkBtn = e.target.closest('.unlink-map-btn');
    if (unlinkBtn) {
      try {
        await api(`/api/rooms/map/${unlinkBtn.dataset.roomId}`, { method: 'DELETE' });
        toast('Room mapping unlinked for review.', 'info');
        await loadAllData();
      } catch (err) { toast(err.message, 'error'); }
    }
  });

  // Update form submit
  $('#updateForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const alertId = $('#updAlertId').value;
    const rawReq = $('#updRequestedValue').value.trim();
    const requestedValue = rawReq !== '' && !Number.isNaN(Number(rawReq)) ? Number(rawReq) : rawReq;
    try {
      const res = await api(`/api/alerts/${alertId}/request-update`, {
        method: 'POST',
        body: JSON.stringify({
          actionType: $('#updActionType').value,
          requestedValue,
          initiatedBy: $('#updInitiatedBy').value.trim(),
          notes: $('#updNotes').value.trim(),
        }),
      });
      closeModal('updateModal');
      toast(res.message, 'success');
      await loadAllData();
    } catch (err) { toast(err.message, 'error'); }
  });

  // Reference room form submit
  $('#refForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const id = $('#refId').value;
    try {
      await api(`/api/reference/${id}`, {
        method: 'PATCH',
        body: JSON.stringify({
          internalRoomName: $('#refName').value.trim(),
          maxGuests: $('#refGuests').value,
          maxAdults: $('#refAdults').value,
          maxChildren: $('#refChildren').value,
          maxInfants: $('#refInfants').value,
          roomInventory: $('#refInventory').value,
          approvedBy: $('#refApprovedBy').value.trim(),
          referenceApproved: $('#refApprovedCheck').checked,
        }),
      });
      closeModal('refModal');
      toast('Reference room saved and re-compared.', 'success');
      await loadAllData();
    } catch (err) { toast(err.message, 'error'); }
  });

  // Mapping form submit
  $('#unmappedList').addEventListener('submit', async (e) => {
    const form = e.target.closest('.mapping-form');
    if (!form) return;
    e.preventDefault();
    const fd = new FormData(form);
    const body = { roomId: Number(form.dataset.roomId) };
    if (fd.get('canonicalRoomId')) body.canonicalRoomId = Number(fd.get('canonicalRoomId'));
    else body.internalRoomName = String(fd.get('internalRoomName') || '').trim();
    try {
      await api('/api/rooms/map', { method: 'POST', body: JSON.stringify(body) });
      toast('Room mapping saved.', 'success');
      await loadAllData();
    } catch (err) { toast(err.message, 'error'); }
  });

  // Rules live update
  $('#rulesTableBody').addEventListener('change', async (e) => {
    const row = e.target.closest('tr[data-attr]');
    if (!row) return;
    const field = e.target.dataset.field;
    if (!field) return;
    const value = e.target.type === 'checkbox' ? e.target.checked : e.target.value;
    try {
      await api(`/api/rules/${row.dataset.attr}`, {
        method: 'PATCH',
        body: JSON.stringify({ [field]: value }),
      });
      toast(`Rule "${row.dataset.attr}" updated.`, 'success');
    } catch (err) { toast(err.message, 'error'); }
  });

  // Honor initial URL hash
  const initial = window.location.hash.replace('#', '');
  if (['home', 'rooms', 'comparison', 'alerts', 'mapping', 'extractions', 'rules'].includes(initial)) {
    switchTab(initial);
  }
}

wireEvents();
loadAllData();
