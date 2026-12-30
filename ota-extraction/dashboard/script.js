const $ = (selector) => document.querySelector(selector);

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function formatDate(value) {
  if (!value) return 'Unknown';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? 'Unknown' : date.toLocaleString();
}

async function api(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || 'Request failed.');
  return data;
}

function renderSummary(summary) {
  $('#totalProperties').textContent = summary.total_properties ?? 0;
  $('#connectedOtas').textContent = summary.connected_otas ?? 0;
  $('#totalRooms').textContent = summary.total_room_types ?? 0;
  $('#matchedAttributes').textContent = summary.matched_attributes ?? 0;
  $('#mismatches').textContent = summary.mismatches ?? 0;
  $('#openAlerts').textContent = summary.open_alerts ?? 0;
  $('#connectionStatus').textContent = 'PostgreSQL connected';
  $('#connectionStatus').classList.add('connected');
}

function renderComparisons(rows) {
  const body = $('#comparisonRows');
  if (!rows.length) {
    body.innerHTML = '<tr><td colspan="5" class="empty-cell">No comparison run yet. Run a comparison to record the current data state.</td></tr>';
    return;
  }
  body.innerHTML = rows.map((row) => {
    const values = Object.entries(row.compared_values || {}).map(([ota, value]) =>
      `<span class="value-chip"><b>${escapeHtml(ota)}</b><span>${value == null ? 'Unknown' : escapeHtml(value)}</span></span>`
    ).join('');
    const status = escapeHtml(row.comparison_status);
    return `<tr>
      <td>${escapeHtml(row.room_name || 'Room mapping review')}</td>
      <td>${escapeHtml(row.attribute_name)}</td>
      <td><div class="value-list">${values || '<span class="muted">No OTA values</span>'}</div></td>
      <td><span class="status status-${status}">${status.replaceAll('_', ' ')}</span></td>
      <td>${escapeHtml(formatDate(row.compared_at))}</td>
    </tr>`;
  }).join('');
}

function renderAlerts(alerts, summary) {
  $('#alertCount').textContent = alerts.filter((alert) => alert.status === 'OPEN').length + ' open';
  const root = $('#alertsList');
  if (!alerts.length) {
    const explanation = Number(summary.connected_otas || 0) < 2
      ? 'No mismatch alerts yet. A second OTA extraction and room mapping are needed for a cross-OTA comparison.'
      : 'No discrepancy alerts have been recorded.';
    root.innerHTML = `<p class="empty-state">${escapeHtml(explanation)}</p>`;
    return;
  }
  root.innerHTML = alerts.map((alert) => {
    const status = escapeHtml(alert.status);
    return `<article class="alert-card">
      <div class="alert-main"><div><h3>${escapeHtml(alert.room_name)} · ${escapeHtml(alert.attribute_name)}</h3>
      <p>${escapeHtml(alert.booking_ota_name)}: ${escapeHtml(alert.booking_value)} &nbsp;·&nbsp; ${escapeHtml(alert.other_ota_name)}: ${escapeHtml(alert.other_ota_value)}</p>
      <p>${escapeHtml(alert.property_name)} · Detected ${escapeHtml(formatDate(alert.detected_at))}</p></div>
      <span class="status status-${status}">${status}</span></div>
      <p>${escapeHtml(alert.mismatch_description)}</p>
      ${alert.status === 'OPEN' ? `<button class="button button-muted button-small resolve-button" data-alert-id="${escapeHtml(alert.alert_id)}" type="button">Mark resolved</button>` : ''}
    </article>`;
  }).join('');
}

function renderExtractions(rows) {
  const root = $('#extractionList');
  if (!rows.length) {
    root.innerHTML = '<p class="empty-state">No extraction runs found.</p>';
    return;
  }
  root.innerHTML = rows.map((row) => `<article class="extraction-card">
    <div class="extraction-top"><h3>${escapeHtml(row.ota_name)}</h3><span class="count-chip">${escapeHtml(row.total_rooms_found)} room types</span></div>
    <p>${escapeHtml(row.property_name)}</p>
    <p>Latest extraction · ${escapeHtml(formatDate(row.extracted_at))}</p>
  </article>`).join('');
}

function renderMappings(data) {
  const root = $('#mappingList');
  const rooms = data.rooms.filter((room) =>
    !room.canonical_room_id && String(room.ota_name).toLowerCase() !== 'booking.com'
  );
  if (!rooms.length) {
    root.innerHTML = '<p class="empty-state">No unmapped non-Booking.com room records are available. Booking.com rooms become the initial comparison identities when you run a comparison.</p>';
    return;
  }

  root.innerHTML = rooms.map((room) => {
    const options = data.canonicalRooms
      .filter((candidate) => String(candidate.property_id) === String(room.property_id))
      .map((candidate) => `<option value="${escapeHtml(candidate.canonical_room_id)}">${escapeHtml(candidate.internal_room_name)}</option>`)
      .join('');
    const suggestion = room.mappingSuggestion;
    const selected = suggestion && suggestion.confidence >= 0.45
      ? String(suggestion.canonicalRoomId)
      : '';
    const suggestionText = suggestion
      ? `Suggested: ${suggestion.internalRoomName} (${Math.round(suggestion.confidence * 100)}% name/capacity score). Please review before saving.`
      : 'No close suggestion. Choose an identity or enter a new one.';
    return `<article class="mapping-card">
      <div class="mapping-top"><div><strong>${escapeHtml(room.ota_name)} · ${escapeHtml(room.room_name || 'Unnamed room')}</strong>
        <p>${escapeHtml(room.property_name)} · ${escapeHtml(room.max_guests == null ? 'Guest capacity unknown' : room.max_guests + ' maximum guests')}</p>
        <p>${escapeHtml(suggestionText)}</p></div>
        <span class="status status-NEEDS_MAPPING">NEEDS MAPPING</span></div>
      <form class="mapping-form" data-room-id="${escapeHtml(room.room_id)}">
        <label class="field-label">Internal room identity
          <select class="canonical-select" name="canonicalRoomId">
            <option value="">Create a new identity</option>${options}
          </select>
        </label>
        <label class="field-label">New identity name
          <input class="canonical-name" name="internalRoomName" maxlength="200" placeholder="Enter internal room name" ${selected ? 'disabled' : ''}>
        </label>
        <div class="field-label">Mapping method<span>Manual review required</span></div>
        <button class="button button-small" type="submit">Save mapping</button>
      </form>
      ${selected ? `<script type="application/json" class="suggested-id">${escapeHtml(selected)}</script>` : ''}
    </article>`;
  }).join('');

  root.querySelectorAll('.mapping-card').forEach((card) => {
    const select = card.querySelector('.canonical-select');
    const input = card.querySelector('.canonical-name');
    const suggested = card.querySelector('.suggested-id')?.textContent;
    if (suggested && [...select.options].some((option) => option.value === suggested)) {
      select.value = suggested;
    }
    select.addEventListener('change', () => {
      input.disabled = Boolean(select.value);
      if (select.value) input.value = '';
    });
  });
}

async function refreshDashboard() {
  const [summary, comparisons, alerts, extractions, rooms] = await Promise.all([
    api('/api/dashboard/summary'),
    api('/api/comparisons'),
    api('/api/alerts'),
    api('/api/extractions'),
    api('/api/rooms'),
  ]);
  renderSummary(summary);
  renderComparisons(comparisons);
  renderAlerts(alerts, summary);
  renderExtractions(extractions);
  renderMappings(rooms);
}

async function refreshWithStatus() {
  $('#connectionStatus').textContent = 'Checking database…';
  try {
    await refreshDashboard();
  } catch (error) {
    $('#connectionStatus').textContent = 'Database unavailable';
    $('#connectionStatus').classList.remove('connected');
    $('#comparisonRows').innerHTML = `<tr><td colspan="5" class="empty-cell">${escapeHtml(error.message)}</td></tr>`;
    $('#alertsList').innerHTML = `<p class="empty-state">${escapeHtml(error.message)}</p>`;
  }
}

$('#refreshButton').addEventListener('click', refreshWithStatus);

$('#runComparisonButton').addEventListener('click', async (event) => {
  const button = event.currentTarget;
  const message = $('#comparisonMessage');
  button.disabled = true;
  message.className = 'message';
  message.textContent = 'Comparing latest stored OTA records…';
  try {
    const result = await api('/api/comparisons/run', {
      method: 'POST',
      body: JSON.stringify({ compareInventory: $('#compareInventory').checked }),
    });
    message.textContent = `${result.comparisonCount} attributes checked; ${result.mismatchCount} mismatches and ${result.needsMappingCount} rooms need mapping.`;
    await refreshDashboard();
  } catch (error) {
    message.classList.add('error');
    message.textContent = error.message;
  } finally {
    button.disabled = false;
  }
});

$('#alertsList').addEventListener('click', async (event) => {
  const button = event.target.closest('.resolve-button');
  if (!button) return;
  button.disabled = true;
  try {
    await api(`/api/alerts/${encodeURIComponent(button.dataset.alertId)}`, {
      method: 'PATCH',
      body: JSON.stringify({ status: 'RESOLVED' }),
    });
    await refreshDashboard();
  } catch (error) {
    button.disabled = false;
    window.alert(error.message);
  }
});

$('#mappingList').addEventListener('submit', async (event) => {
  const form = event.target.closest('.mapping-form');
  if (!form) return;
  event.preventDefault();
  const select = form.querySelector('.canonical-select');
  const input = form.querySelector('.canonical-name');
  const button = form.querySelector('button[type="submit"]');
  const body = { roomId: Number(form.dataset.roomId) };
  if (select.value) body.canonicalRoomId = Number(select.value);
  else body.internalRoomName = input.value.trim();
  button.disabled = true;
  try {
    await api('/api/rooms/map', { method: 'POST', body: JSON.stringify(body) });
    await refreshDashboard();
  } catch (error) {
    button.disabled = false;
    window.alert(error.message);
  }
});

refreshWithStatus();
