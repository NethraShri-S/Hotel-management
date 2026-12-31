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
  bookingConsistency: null,
  bookingCategory: 'ALL',
  selectedBookingMismatchCategory: null,
  expandedOta: 'Booking.com',
  expandedCategory: null,
  alertMode: 'ota-list',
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
  if (tab === 'alerts') renderBookingAlertsLanding();
  if (tab === 'analytics') renderAnalyticsView();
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
      extractionsHistory, scheduler, rules, bookingConsistency, analyticsData,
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
      api('/api/booking-com/consistency'),
      api('/api/dashboard/analytics?ota=Booking.com'),
    ]);

    Object.assign(state, {
      health, summary, properties, otas, roomsData,
      references, matrix, comparisons, alerts, updates,
      extractionsHistory, scheduler, rules, bookingConsistency, analyticsData,
    });

    const propertyName = properties[0]?.property_name || 'Miami River Inn';
    $('#headerPropertyName').textContent = propertyName;
    $('#loginHotelName').textContent = propertyName;

    populateFilterDropdowns();
    renderAll();
  } catch (error) {
    state.bookingConsistency = {
      otaName: 'Booking.com',
      propertyName: null,
      lastSuccessfulExtraction: null,
      latestExtraction: null,
      monitoringStatus: 'NOT_CONFIGURED',
      overview: { verified: 0, inProgress: 0, missing: 0, totalChecked: 0 },
      categories: [
        { name: 'General information and property status', available: false, status: 'MISSING', itemCount: 0, details: [] },
        { name: 'Room details', available: false, status: 'MISSING', itemCount: 0, details: [] },
        { name: 'Room amenities', available: false, status: 'MISSING', itemCount: 0, details: [] },
        { name: 'Facilities and services', available: false, status: 'MISSING', itemCount: 0, details: [] },
        { name: 'Photos', available: false, status: 'MISSING', itemCount: 0, details: [] },
        { name: 'Property policies', available: false, status: 'MISSING', itemCount: 0, details: [] },
        { name: 'Reservation policies', available: false, status: 'MISSING', itemCount: 0, details: [] },
        { name: 'Property description', available: false, status: 'MISSING', itemCount: 0, details: [] },
        { name: 'Room descriptions', available: false, status: 'MISSING', itemCount: 0, details: [] },
      ],
      records: [],
    };
    renderBookingConsistencyView();
    toast(error.message, 'error');
  }
}

function populateFilterDropdowns() {
  const otaNames = [...new Set(state.otas.map((o) => o.ota_name))];
  const allOtaNames = [...new Set([...otaNames, 'Booking.com', 'Agoda', 'Expedia'])];
  ['#roomFilterOta'].forEach((sel) => {
    const el = $(sel);
    const prev = el.value;
    el.innerHTML = '<option value="ALL">All OTAs</option>' +
      allOtaNames.map((name) => `<option value="${esc(name)}">${esc(name)}</option>`).join('');
    if ([...el.options].some((o) => o.value === prev)) el.value = prev;
  });
  const analyticsOtaFilter = $('#analyticsOtaFilter');
  if (analyticsOtaFilter) {
    const analyticsOtas = [...new Set(['Booking.com', 'Agoda', 'Expedia', ...otaNames])];
    analyticsOtaFilter.innerHTML = analyticsOtas
      .map((name) => `<option value="${esc(name)}">${esc(name)}</option>`).join('');
    const preferredOta = state.analyticsData?.ota || 'Booking.com';
    analyticsOtaFilter.value = analyticsOtas.includes(preferredOta) ? preferredOta : analyticsOtas[0];
  }
}

function analyticsUnavailable(element, message = 'Not available from the connected data source yet.') {
  element.innerHTML = `<div class="analytics-empty">${esc(message)}</div>`;
}

function formatAnalyticsDate(value) {
  if (!value) return 'Never';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '—' : date.toLocaleString();
}

function formatAnalyticsValue(metric, value) {
  if (value == null || value === '') return '—';
  return /revenue|rate/i.test(metric)
    ? `US$${Number(value).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
    : Number(value).toLocaleString('en-US');
}

async function renderAnalyticsView() {
  try {
    const ota = $('#analyticsOtaFilter')?.value || 'Booking.com';
    const result = state.analyticsData?.ota === ota
      ? state.analyticsData
      : await api(`/api/dashboard/analytics?ota=${encodeURIComponent(ota)}`);
    state.analyticsData = result;
    const payload = result.snapshot?.payload || null;
    if (!payload) {
      $('#analyticsMeta').textContent = `No analytics report is available for ${ota}.`;
      $('#analyticsKpis').innerHTML = '';
      $('#analyticsPerformance').innerHTML = '<div class="analytics-empty">No performance data is available for this OTA.</div>';
      $('#analyticsBookerSummary').textContent = '';
      $('#analyticsBookerInsights').innerHTML = '';
      $('#analyticsBookingWindowSummary').textContent = '';
      $('#analyticsBookingWindow').innerHTML = '';
      $('#analyticsDemand').innerHTML = '';
      return;
    }

    $('#analyticsLoadError').textContent = '';
    $('#analyticsMeta').textContent = [
      `Report pulled: ${formatAnalyticsDate(payload?.capturedAt || result.snapshot?.captured_at)}`,
      payload?.dataFrom ? `Data available starting ${payload.dataFrom}` : '',
    ].join(' · ');

    const overview = Array.isArray(payload?.overview) ? payload.overview : [];
    $('#analyticsKpis').innerHTML = overview.map((metric) => {
      const change = Number(metric.pastChangePercent);
      const trend = change > 0 ? 'up' : change < 0 ? 'down' : 'flat';
      return `<article class="analytics-kpi-card">
        <div class="analytics-kpi-label">${esc(metric.label)}</div>
        <strong class="analytics-kpi-value">${esc(formatAnalyticsValue(metric.label, metric.past))}</strong>
        <span class="analytics-kpi-change ${trend}">${change > 0 ? '+' : ''}${esc(change)}% vs last year</span>
      </article>`;
    }).join('');

    const periods = [
      { key: 'past', lastYearKey: 'pastLastYear', changeKey: 'pastChangePercent', title: 'Past 365 days' },
      { key: 'next', lastYearKey: 'nextLastYear', changeKey: 'nextChangePercent', title: 'Next 365 days' },
    ];
    $('#analyticsPerformance').innerHTML = overview.map((metric) => {
      const comparisons = periods.map((period) => {
        const current = Number(metric[period.key]);
        const lastYear = Number(metric[period.lastYearKey]);
        const change = Number(metric[period.changeKey]);
        const max = Math.max(current, lastYear, 1);
        return `<div class="analytics-chart-period">
          <strong>${esc(period.title)} <span class="analytics-period-change">${change > 0 ? '+' : ''}${esc(change)}%</span></strong>
          <div class="analytics-bar-row"><span>Reported</span><div class="analytics-bar-track"><i class="current" style="width:${current / max * 100}%"></i></div><b>${esc(formatAnalyticsValue(metric.label, current))}</b></div>
          <div class="analytics-bar-row"><span>Last year</span><div class="analytics-bar-track"><i class="previous" style="width:${lastYear / max * 100}%"></i></div><b>${esc(formatAnalyticsValue(metric.label, lastYear))}</b></div>
        </div>`;
      }).join('');
      return `<article class="analytics-chart-metric"><h3>${esc(metric.label)}</h3><div class="analytics-chart-periods">${comparisons}</div></article>`;
    }).join('');

    const booker = payload?.bookerInsights || {};
    $('#analyticsBookerSummary').textContent = booker.bookedRooms
      ? `${booker.bookedRooms} booked rooms · ${booker.asOf}`
      : '';
    $('#analyticsBookerInsights').innerHTML = (booker.countries || [])
      .map((country) => `<span class="analytics-chip">${esc(country)}</span>`).join('');

    const bookingWindow = payload?.bookingWindow || {};
    $('#analyticsBookingWindowSummary').textContent = bookingWindow.bookedRooms
      ? `${bookingWindow.bookedRooms} booked rooms · ${bookingWindow.asOf}`
      : '';
    $('#analyticsBookingWindow').innerHTML = (bookingWindow.periods || [])
      .map((period) => `<span class="analytics-chip">${esc(period)}</span>`).join('');
    $('#analyticsDemand').innerHTML = (payload?.demand || [])
      .map((insight) => `<div class="analytics-insight">${esc(insight)}</div>`).join('');
  } catch (error) {
    $('#analyticsLoadError').textContent = `Analytics could not load: ${error.message}`;
  }
}

function renderAll() {
  renderHeader();
  renderHome();
  renderRoomsView();
  renderComparisonView();
  renderBookingAlertsLanding();
  renderAnalyticsView();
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

  renderOtaOverviewCards();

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
    $('#healthScoreDesc').textContent = 'Review the inconsistent attribute values against the approved centralised reference.';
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

// ── View 4: Alerts & Inconsistency ─────────────────────────────────────────
function renderBookingAlertsLanding() {
  const data = state.bookingConsistency;
  $('#bookingOtaLanding').style.display = state.alertMode === 'ota-list' ? 'block' : 'none';
  $('#bookingAlertDetail').style.display = state.alertMode === 'booking-detail' ? 'block' : 'none';

  if (!data) return;
  renderOtaOverviewCards();
  renderOtaAlertLanding();
  const bookingLandingProperty = $('#bookingLandingProperty');
  if (bookingLandingProperty) bookingLandingProperty.textContent = data.propertyName || 'Property unavailable';
  const openCount = Number(data.overview?.inProgress || 0) + Number(data.overview?.missing || 0);
  const bookingLandingCount = $('#bookingLandingCount');
  if (bookingLandingCount) bookingLandingCount.textContent = `${openCount} open item${openCount === 1 ? '' : 's'}`;
  if (state.alertMode === 'booking-detail') {
    renderOtaPlatformSections();
    renderBookingConsistencyView();
  }
}

function renderOtaAlertLanding() {
  const container = $('#bookingOtaListContainer');
  if (!container) return;
  const configured = (state.otas || []).map((ota) => ota.ota_name);
  const otaNames = ['Booking.com', 'Agoda', 'Expedia'];
  const openCount = Number(state.bookingConsistency?.overview?.inProgress || 0)
    + Number(state.bookingConsistency?.overview?.missing || 0);

  container.innerHTML = otaNames.map((otaName) => {
    const connected = configured.some((name) => String(name).toLowerCase() === otaName.toLowerCase());
    const count = otaName === 'Booking.com' ? openCount : 0;
    return `<button class="booking-ota-entry ota-alert-entry ${connected ? '' : 'ota-alert-entry-muted'}" type="button" data-alert-ota="${esc(otaName)}" ${connected ? '' : 'disabled'}>
      <span class="ota-mark">${esc(otaInitial(otaName))}</span>
      <span class="booking-ota-entry-text">
        <strong>${esc(otaName)}</strong>
        <small>${connected ? esc(state.bookingConsistency?.propertyName || 'Property unavailable') : 'Not integrated'}</small>
      </span>
      <span class="booking-ota-count">${connected ? `${count} open item${count === 1 ? '' : 's'}` : 'Not available'}</span>
    </button>`;
  }).join('');

  $$('.ota-alert-entry[data-alert-ota="Booking.com"]').forEach((button) => {
    button.addEventListener('click', () => {
      state.alertMode = 'booking-detail';
      state.expandedOta = 'Booking.com';
      state.selectedBookingMismatchCategory = null;
      history.replaceState(null, '', '#alerts/booking-com');
      renderBookingAlertsLanding();
    });
  });
}

function bookingStatusLabel(status) {
  if (status === 'IN_PROGRESS') return 'In progress';
  if (status === 'MISSING') return 'Missing';
  if (status === 'NOT_INTEGRATED') return 'Not integrated';
  if (status === 'VERIFIED') return 'Verified';
  return status;
}

function otaStatusCounts(otaName) {
  if (otaName !== 'Booking.com' || !state.bookingConsistency) {
    return { verified: 0, mismatches: 0, missing: 0, updateRequired: 0, notIntegrated: 1 };
  }
  const categories = state.bookingConsistency.categories || [];
  return {
    verified: categories.filter((item) => item.status === 'VERIFIED').length,
    mismatches: (state.bookingConsistency.records || []).filter((item) => item.status === 'IN_PROGRESS').length,
    missing: categories.filter((item) => item.status === 'MISSING').length,
    updateRequired: (state.bookingConsistency.records || []).filter((item) => item.status === 'IN_PROGRESS').length,
    notIntegrated: 0,
  };
}

function otaInitial(otaName) {
  const name = String(otaName || '').toLowerCase();
  if (name.includes('booking')) return 'B';
  if (name.includes('agoda')) return 'A';
  if (name.includes('expedia')) return 'E';
  return String(otaName || 'OTA').trim().charAt(0).toUpperCase();
}

function renderOtaOverviewCards() {
  const container = $('#otaOverviewCards');
  if (!container) return;
  const configured = (state.otas || []).map((ota) => ota.ota_name);
  const desired = ['Booking.com', 'Agoda', 'Expedia'];
  const otaNames = [...new Set([...configured, ...desired])];

  container.innerHTML = otaNames.map((otaName) => {
    const counts = otaStatusCounts(otaName);
    const configuredOta = configured.some((name) => String(name).toLowerCase() === otaName.toLowerCase());
    const statusText = configuredOta ? 'Connected' : 'Not integrated';
    return `<button class="ota-overview-card ${configuredOta ? 'connected' : 'not-integrated'}" type="button" data-ota-card="${esc(otaName)}">
      <span class="ota-card-head">
        <span class="ota-card-mark">${esc(otaInitial(otaName))}</span>
        <span><strong>${esc(otaName)}</strong><small>${esc(statusText)}</small></span>
      </span>
      <span class="ota-card-counts">
        <span><strong>${counts.verified}</strong><small>Verified</small></span>
        <span><strong>${counts.mismatches}</strong><small>Mismatch</small></span>
        <span><strong>${counts.missing}</strong><small>Missing</small></span>
      </span>
    </button>`;
  }).join('');

  $$('.ota-overview-card').forEach((card) => card.addEventListener('click', () => {
    state.expandedOta = card.dataset.otaCard;
    state.activeTab = 'alerts';
    switchTab('alerts');
    renderOtaPlatformSections();
  }));
}

function renderOtaPlatformSections() {
  const container = $('#otaPlatformSections');
  if (!container) return;
  const configured = (state.otas || []).map((ota) => ota.ota_name);
  const desired = state.alertMode === 'booking-detail'
    ? ['Booking.com']
    : [...new Set(['Booking.com', 'Agoda', 'Expedia', ...configured])];

  container.innerHTML = desired.map((otaName) => {
    const isConfigured = configured.some((name) => String(name).toLowerCase() === otaName.toLowerCase());
    const expanded = otaName === 'Booking.com' ? true : state.expandedOta === otaName;
    const data = otaName === 'Booking.com' ? state.bookingConsistency : null;

    let issueCategories = [];
    if (isConfigured && data && otaName === 'Booking.com') {
      const recordsByCategory = new Map();
      for (const record of data.records || []) {
        if (!['IN_PROGRESS', 'MISSING'].includes(record.status)) continue;
        const categoryName = record.category || 'Other information';
        if (!recordsByCategory.has(categoryName)) recordsByCategory.set(categoryName, []);
        recordsByCategory.get(categoryName).push(record);
      }

      issueCategories = (data.categories || [])
        .filter((category) => !['Property Page Score', 'VAT/Tax/Charges', 'VAT', 'Tax'].includes(category.name))
        .map((category) => ({
          ...category,
          issueRecords: recordsByCategory.get(category.name) || [],
        }))
        .filter((category) => category.status === 'MISSING' || recordsByCategory.has(category.name)
          || ['Photos', 'General information and property status', 'Property policies', 'Reservation policies', 'Facilities and services', 'Room details', 'Room amenities'].includes(category.name))
        .filter((category) => category.status !== 'NOT_INTEGRATED');
    }

    const moduleNames = otaName === 'Booking.com'
      ? [
          'General information and property status',
          'Property policies',
          'Reservation policies',
          'Facilities and services',
          'Room details',
          'Room amenities',
          'Photos',
        ]
      : [];

    if (otaName === 'Booking.com') {
      issueCategories = moduleNames.map((name) => {
        const found = issueCategories.find((category) => category.name === name);
        if (found) return found;
        return { name, status: 'VERIFIED', itemCount: 0, details: [], issueRecords: [] };
      });
    }

    const mismatchCount = issueCategories.filter((category) =>
      category.status === 'MISSING' || category.status === 'IN_PROGRESS' || (category.issueRecords || []).length > 0
    ).length;
    const categoryRows = isConfigured
      ? (issueCategories.length
          ? issueCategories.map((category) => {
              const hasMismatch = category.status === 'MISSING'
                || category.status === 'IN_PROGRESS'
                || (category.issueRecords || []).length > 0;

              return `<div class="ota-category-row-wrap">
                <button class="ota-category-row ota-module-row ${hasMismatch ? 'ota-module-mismatch' : ''}" type="button"
                  data-mismatch-category="${esc(category.name)}" ${hasMismatch ? '' : 'disabled'}>
                  <span class="module-name-wrap">
                    ${hasMismatch
                      ? '<span class="module-status-icon mismatch-icon" aria-label="Mismatch">×</span>'
                      : '<span class="module-status-icon verified-icon" aria-label="No mismatch">✓</span>'}
                    <span>${esc(category.name === 'General information and property status' ? 'General info & property status' : category.name)}</span>
                  </span>
                  <span class="ota-category-actions">
                    ${hasMismatch
                      ? `<span class="ota-status-text ota-status-mismatch">Mismatch</span>`
                      : `<span class="ota-status-text ota-status-ok">No mismatch</span>`}
                  </span>
                </button>
              </div>`;
            }).join('')
          : `<div class="ota-no-inconsistencies"><strong>No inconsistencies</strong><p>No mismatches or missing information is recorded for this OTA.</p></div>`)
      : `<div class="ota-not-integrated"><span>Not integrated</span><p>There is no extracted data or comparison source for ${esc(otaName)} yet.</p></div>`;

    return `<article class="ota-platform-card ${expanded ? 'expanded' : ''}">
      <button class="ota-platform-toggle" type="button" data-ota-toggle="${esc(otaName)}">
        <span class="ota-card-mark">${esc(otaInitial(otaName))}</span>
        <span class="ota-platform-name">
          <strong>${esc(otaName)}</strong>
          <small>${isConfigured ? `${mismatchCount} mismatch${mismatchCount === 1 ? '' : 'es'}` : 'Not integrated'}</small>
        </span>
        <span class="ota-platform-chevron" aria-label="${mismatchCount} mismatch${mismatchCount === 1 ? '' : 'es'}">${mismatchCount}</span>
      </button>
      ${expanded ? `<div class="ota-platform-body">${categoryRows}</div>` : ''}
    </article>`;
  }).join('');

  $$('.ota-platform-toggle').forEach((button) => button.addEventListener('click', () => {
    if (button.dataset.otaToggle === 'Booking.com') {
      state.expandedOta = 'Booking.com';
    } else {
      state.expandedOta = state.expandedOta === button.dataset.otaToggle ? null : button.dataset.otaToggle;
    }
    renderOtaPlatformSections();
  }));
  $$('.ota-module-mismatch[data-mismatch-category]').forEach((button) => {
    button.addEventListener('click', () => {
      state.selectedBookingMismatchCategory = button.dataset.mismatchCategory;
      renderBookingMismatchCards();
      $('#bookingMismatchCards')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    });
  });
}

function renderBookingMismatchCards() {
  const container = $('#bookingMismatchCards');
  const data = state.bookingConsistency;
  if (!container || !data) return;

  const selectedCategory = state.selectedBookingMismatchCategory;
  if (!selectedCategory) {
    container.style.display = 'none';
    container.innerHTML = '';
    return;
  }

  let records = (data.records || []).filter((record) =>
    record.category === selectedCategory
      && (record.status === 'IN_PROGRESS' || record.status === 'MISSING')
  );

  if (!records.length) {
    const category = (data.categories || []).find((item) => item.name === selectedCategory);
    if (category) {
      records = (category.details || [])
        .filter((detail) => {
          const otaValue = detail.otaValue ?? detail.value;
          const databaseValue = detail.databaseValue;
          return otaValue == null || databaseValue == null
            || String(otaValue).trim() !== String(databaseValue).trim();
        })
        .map((detail, index) => ({
        comparisonId: `category-detail-${index}`,
        roomName: detail.roomName || data.propertyName,
        attributeName: detail.label,
        status: 'MISSING',
        otaValue: detail.otaValue ?? detail.value,
        referenceValue: detail.databaseValue ?? detail.value,
      }));

      if (!records.length && category.status === 'MISSING') {
        records = [{
          comparisonId: `category-missing-${selectedCategory}`,
          roomName: data.propertyName,
          attributeName: `${selectedCategory} data`,
          status: 'MISSING',
          otaValue: 'No extracted value',
          referenceValue: 'No central value',
        }];
      }
    }
  }

  if (!records.length) {
    container.style.display = 'none';
    container.innerHTML = '';
    return;
  }

  container.style.display = 'grid';
  container.innerHTML = records.map((record) => {
    const otaValue = record.comparedValues?.['Booking.com'] ?? record.otaValue;
    const centralValue = record.comparedValues?.PostgreSQL ?? record.referenceValue;
    const attributeLabel = ATTR_LABELS[record.attributeName] || record.attributeName || 'Mismatch';
    const roomName = record.roomName || 'Property';

    return `<div class="booking-mismatch-card" data-booking-mismatch="${esc(record.comparisonId)}">
      <span class="booking-mismatch-main">
        <strong>${esc(roomName)} · ${esc(attributeLabel)}</strong>
        <span>Central Reference: ${esc(fmtVal(centralValue))} vs Booking.com: <b>${esc(fmtVal(otaValue))}</b></span>
      </span>
      <button class="booking-update-button" type="button" disabled aria-disabled="true">Update</button>
    </div>`;
  }).join('');
}

function renderBookingConsistencyView() {
  const data = state.bookingConsistency;
  if (!data) return;

  // Strict OTA detail mode renders only module status rows.
  const propertyName = $('#bookingPropertyName');
  if (propertyName) propertyName.textContent = data.propertyName || 'Property unavailable';
  const strictStatusEl = $('#bookingMonitoringStatus');
  if (strictStatusEl) {
    strictStatusEl.className = 'monitoring-status';
    const labels = { MONITORING: 'Monitoring', PARTIAL_EXTRACTION: 'Partial extraction', EXTRACTION_FAILED: 'Extraction failed', NO_EXTRACTION: 'No successful extraction', NOT_CONFIGURED: 'Not configured' };
    strictStatusEl.textContent = labels[data.monitoringStatus] || data.monitoringStatus;
  }
  renderBookingMismatchCards();
  return;

  $('#bookingPropertyName').textContent = data.propertyName || 'Property unavailable';
  $('#bookingLastExtraction').textContent = fmtDate(data.lastSuccessfulExtraction);
  $('#bookingVerifiedCount').textContent = data.overview.verified;
  $('#bookingInProgressCount').textContent = data.overview.inProgress;

  const mismatchBanner = $('#bookingMismatchBanner');
  const mismatchRecords = (data.records || []).filter((record) => record.status === 'IN_PROGRESS');
  if (mismatchRecords.length) {
    mismatchBanner.style.display = 'flex';
    mismatchBanner.innerHTML = mismatchRecords.map((record) => {
      const bookingValue = record.comparedValues?.['Booking.com'] ?? record.otaValue;
      return `
        <strong>Inconsistency: ${esc(record.roomName)} · ${esc(ATTR_LABELS[record.attributeName] || record.attributeName)}</strong>
        <span>Central database: <b>${esc(fmtVal(record.referenceValue))}</b> &nbsp; Booking.com: <b>${esc(fmtVal(bookingValue))}</b></span>
      `;
    }).join('');
  } else {
    mismatchBanner.style.display = 'none';
    mismatchBanner.innerHTML = '';
  }
  $('#bookingMissingCount').textContent = data.overview.missing;
  $('#bookingTotalChecked').textContent = data.overview.totalChecked;

  $('#hotelCentralRoomBody').innerHTML = state.references.length
    ? state.references.map((room) => `
        <tr>
          <td><strong>${esc(room.internal_room_name)}</strong></td>
          <td>${esc(room.max_guests ?? '—')}</td>
          <td>${esc(room.max_adults ?? '—')}</td>
          <td>${esc(room.max_children ?? '—')}</td>
          <td>${esc(room.max_infants ?? '—')}</td>
          <td>${esc(room.room_inventory ?? '—')}</td>
          <td><span class="booking-status ${room.reference_approved ? 'status-verified' : 'status-in_progress'}">${room.reference_approved ? 'Approved' : 'Hotel data not approved'}</span></td>
          <td><button class="booking-action booking-action-secondary edit-ref-btn" data-ref-id="${esc(room.canonical_room_id)}" type="button">Edit room</button></td>
        </tr>`).join('')
    : '<tr><td colspan="8" class="empty-cell">No hotel central room records are available.</td></tr>';

  const statusEl = $('#bookingMonitoringStatus');
  statusEl.className = 'monitoring-status';
  const monitoringLabels = {
    MONITORING: 'Monitoring',
    PARTIAL_EXTRACTION: 'Partial extraction',
    EXTRACTION_FAILED: 'Extraction failed',
    NO_EXTRACTION: 'No successful extraction',
    NOT_CONFIGURED: 'Not configured',
  };
  statusEl.textContent = monitoringLabels[data.monitoringStatus] || data.monitoringStatus;
  statusEl.classList.add(`source-${String(data.monitoringStatus).toLowerCase().replaceAll('_', '-')}`);

  const notice = $('#bookingSourceNotice');
  if (data.latestExtraction?.extraction_status === 'FAILED') {
    notice.style.display = 'block';
    notice.innerHTML = '<strong>Source unavailable.</strong> The latest Booking.com extraction failed. This is an extraction failure, not evidence that property data is missing.';
  } else if (data.latestExtraction?.extraction_status === 'PARTIAL') {
    notice.style.display = 'block';
    notice.innerHTML = '<strong>Partial extraction.</strong> Some extracted records may be incomplete. Review missing values before they are treated as property data discrepancies.';
  } else if (data.monitoringStatus === 'NO_EXTRACTION' || data.monitoringStatus === 'NOT_CONFIGURED') {
    notice.style.display = 'block';
    notice.innerHTML = '<strong>No successful Booking.com extraction is available.</strong> Run or import an extraction to populate real comparison records.';
  } else {
    notice.style.display = 'none';
  }

  $('#bookingRecordCount').textContent = (data.records || []).length;
  $('#bookingCategoryList').innerHTML = (data.categories || []).map((category) => {
    const normalized = String(category.status).toLowerCase().replaceAll('_', '-');
    return `<button class="booking-category" type="button" data-booking-category="${esc(category.name)}">
      <span>${esc(category.name)}</span>
      <strong class="category-status ${normalized}">${esc(bookingStatusLabel(category.status))}</strong>
    </button>`;
  }).join('');

  $$('.booking-category').forEach((button) => {
    button.classList.toggle('active', button.dataset.bookingCategory === state.bookingCategory);
  });

  const category = (data.categories || []).find((item) => item.name === state.bookingCategory);
  const categoryDetail = $('#bookingCategoryDetail');
  if (category) {
    categoryDetail.style.display = 'block';
    categoryDetail.innerHTML = `<div class="category-detail-head">
        <div><h2>${esc(category.name)}</h2><p>${category.available ? `${category.itemCount} actual extracted item(s) found.` : 'No actual extracted fields are available for this category.'}</p></div>
        <span class="booking-status status-${esc(String(category.status).toLowerCase())}">${esc(bookingStatusLabel(category.status))}</span>
      </div>
      ${category.details.length
        ? `<div class="comparison-column-head"><span>Information field</span><span>Booking.com extraction</span><span>Central database</span></div>
           <div class="category-detail-list">${category.details.map((detail) => `<div>
              <span class="comparison-field">${esc(detail.label)}</span>
              <strong class="comparison-source">${esc(fmtVal(detail.otaValue ?? detail.value))}</strong>
              <strong class="comparison-central">${esc(fmtVal(detail.databaseValue ?? detail.value))}</strong>
            </div>`).join('')}</div>`
        : '<p class="booking-empty-detail">This information is not currently extracted or stored by the Booking.com integration.</p>'}`;
  } else {
    categoryDetail.style.display = 'none';
  }

  const statusFilter = $('#bookingStatusFilter').value || 'IN_PROGRESS';
  let records = data.records || [];
  if (state.bookingCategory !== 'ALL') {
    records = records.filter((record) => record.category === state.bookingCategory);
  }
  if (statusFilter !== 'ALL') {
    records = records.filter((record) => record.status === statusFilter);
  }

  $('#bookingRecordSubtitle').textContent = records.length
    ? `${records.length} record(s) shown from the latest stored Booking.com extraction and approved comparison data.`
    : 'No matching inconsistency records are available.';

  $('#bookingRecordBody').innerHTML = records.length
    ? records.map((record) => {
        const otaValue = record.status === 'VERIFIED'
          ? record.otaValue
          : record.otaValue;
        const actions = [];
        if (record.alertId) {
          if (record.status === 'IN_PROGRESS') {
            actions.push(`<button class="booking-action booking-action-secondary booking-mark-progress" data-alert-id="${esc(record.alertId)}" type="button">Mark in progress</button>`);
          }
          if (record.status === 'IN_PROGRESS') {
            actions.push(`<button class="booking-action booking-action-primary booking-request-update" data-alert-id="${esc(record.alertId)}" type="button">Update</button>`);
            actions.push(`<button class="booking-action booking-action-secondary booking-verify" data-alert-id="${esc(record.alertId)}" type="button">Verify</button>`);
          }
        } else if (record.status === 'MISSING') {
          actions.push('<button class="booking-action booking-action-secondary booking-recheck" type="button">Recheck extraction</button>');
        }
        actions.unshift(`<button class="booking-action booking-action-link booking-view-record" data-comparison-id="${esc(record.comparisonId)}" type="button">View details</button>`);

        return `<tr>
          <td><strong>${esc(record.roomName || data.propertyName || 'Property')}</strong></td>
          <td>${esc(ATTR_LABELS[record.attributeName] || record.attributeName)}</td>
          <td>${esc(record.category)}</td>
          <td class="booking-value">${esc(fmtVal(otaValue))}</td>
          <td class="booking-value">${esc(fmtVal(record.referenceValue))}</td>
          <td>${esc(record.differenceDetected)}</td>
          <td><span class="booking-status status-${esc(record.status.toLowerCase())}">${esc(bookingStatusLabel(record.status))}</span></td>
          <td class="text-muted">${esc(fmtDate(record.lastChecked))}</td>
          <td><div class="booking-actions">${actions.join('')}</div></td>
        </tr>`;
      }).join('')
    : '<tr><td colspan="9" class="empty-cell">No stored records match this category and status filter.</td></tr>';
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
  $('#analyticsOtaFilter')?.addEventListener('change', renderAnalyticsView);
  $('#analyticsViewAlertsBtn')?.addEventListener('click', () => switchTab('alerts'));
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

  // Authentication shell
  $('#loginForm').addEventListener('submit', (event) => {
    event.preventDefault();
    const identifier = $('#loginIdentifier').value.trim();
    const password = $('#loginPassword').value;
    if (!identifier || !password) {
      $('#loginError').textContent = 'Enter both your hotel ID or username and password.';
      return;
    }
    sessionStorage.setItem('otaSessionAuthenticated', 'true');
    sessionStorage.setItem('otaSessionUser', identifier);
    enterApp();
  });

  $('#signOutBtn').addEventListener('click', (event) => {
    event.stopPropagation();
    const menu = $('#profileMenu');
    const opening = menu.hidden;
    menu.hidden = !opening;
    $('#signOutBtn').setAttribute('aria-expanded', String(opening));
  });

  $('#profileLogoutBtn').addEventListener('click', () => {
    sessionStorage.removeItem('otaSessionAuthenticated');
    sessionStorage.removeItem('otaSessionUser');
    leaveApp();
  });

  document.addEventListener('click', (event) => {
    if (!event.target.closest('.bk-header-actions')) {
      $('#profileMenu').hidden = true;
      $('#signOutBtn').setAttribute('aria-expanded', 'false');
    }
  });

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      $('#profileMenu').hidden = true;
      $('#signOutBtn').setAttribute('aria-expanded', 'false');
      $('#signOutBtn').focus();
    }
  });


  // Baseline approval buttons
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

  // Booking.com OTA navigation and status filters
  const backToOtaListBtn = $('#backToOtaListBtn');
  if (backToOtaListBtn) {
    backToOtaListBtn.addEventListener('click', () => {
      state.alertMode = 'ota-list';
      state.selectedBookingMismatchCategory = null;
      history.replaceState(null, '', '#alerts');
      renderBookingAlertsLanding();
    });
  }
  const openBookingAlertsBtn = $('#openBookingAlertsBtn');
  if (openBookingAlertsBtn) {
    openBookingAlertsBtn.addEventListener('click', () => {
      state.alertMode = 'booking-detail';
      state.selectedBookingMismatchCategory = null;
      history.replaceState(null, '', '#alerts/booking-com');
      renderBookingAlertsLanding();
    });
  }
  const bookingStatusFilter = $('#bookingStatusFilter');
  if (bookingStatusFilter) bookingStatusFilter.addEventListener('change', renderBookingConsistencyView);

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
    const bookingCategory = e.target.closest('[data-booking-category]');
    if (bookingCategory) {
      state.bookingCategory = bookingCategory.dataset.bookingCategory;
      renderBookingConsistencyView();
      return;
    }

    const viewRecord = e.target.closest('.booking-view-record');
    if (viewRecord) {
      const record = (state.bookingConsistency?.records || []).find((item) => String(item.comparisonId) === viewRecord.dataset.comparisonId);
      if (record) {
        $('#jsonModalTitle').textContent = `Booking.com inconsistency · ${record.roomName || 'Property'} · ${ATTR_LABELS[record.attributeName] || record.attributeName}`;
        $('#jsonModalContent').textContent = JSON.stringify(record, null, 2);
        openModal('jsonModal');
      }
      return;
    }

    const markProgress = e.target.closest('.booking-mark-progress');
    if (markProgress) {
      try {
        await api(`/api/alerts/${markProgress.dataset.alertId}`, {
          method: 'PATCH',
          body: JSON.stringify({ status: 'UNDER_REVIEW' }),
        });
        toast('Alert marked in progress.', 'success');
        await loadAllData();
      } catch (err) { toast(err.message, 'error'); }
      return;
    }

    const verifyAlert = e.target.closest('.booking-verify');
    if (verifyAlert) {
      try {
        const res = await api(`/api/alerts/${verifyAlert.dataset.alertId}/verify`, {
          method: 'POST',
          body: JSON.stringify({ confirmVerified: false }),
        });
        toast(res.message, res.verified ? 'success' : 'info');
        await loadAllData();
      } catch (err) { toast(err.message, 'error'); }
      return;
    }

    const recheck = e.target.closest('.booking-recheck');
    if (recheck) {
      await runLiveExtraction();
      return;
    }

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
    const updBtn = e.target.closest('.alert-update-btn, .booking-request-update');
    if (updBtn) {
      const alertId = updBtn.dataset.alertId || updBtn.dataset.id;
      const alert = state.alerts.find((a) => String(a.alert_id) === alertId);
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
  if (['home', 'analytics', 'alerts'].includes(initial)) {
    switchTab(initial);
  }
}

function enterApp() {
  $('#loginScreen').style.display = 'none';
  $('#appShell').classList.add('authenticated');
  loadAllData();
}

function leaveApp() {
  $('#appShell').classList.remove('authenticated');
  $('#loginScreen').style.display = 'flex';
  $('#loginPassword').value = '';
  $('#loginError').textContent = '';
  $('#loginIdentifier').focus();
}

wireEvents();
if (sessionStorage.getItem('otaSessionAuthenticated') === 'true') enterApp();
else leaveApp();
