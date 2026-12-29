const simulateBtn = document.getElementById('simulate-btn');
const refreshBtn = document.getElementById('refresh-btn');
const dashMeta = document.getElementById('dash-meta');
const dashError = document.getElementById('dash-error');
const tbody = document.getElementById('leads-tbody');
const eventsDrawer = document.getElementById('events-drawer');
const eventsTitle = document.getElementById('events-title');
const eventsList = document.getElementById('events-list');
const closeEventsBtn = document.getElementById('close-events-btn');

const filterSearch = document.getElementById('filter-search');
const filterSegment = document.getElementById('filter-segment');
const filterPriority = document.getElementById('filter-priority');
const filterUtm = document.getElementById('filter-utm');

let leadsAbort = null;
let eventsAbort = null;
let searchTimer = null;

function escapeHtml(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function showError(message) {
  if (!dashError) return;
  dashError.textContent = message;
  dashError.classList.remove('hidden');
}

function clearError() {
  if (!dashError) return;
  dashError.classList.add('hidden');
  dashError.textContent = '';
}

async function fetchJson(url, options = {}) {
  const res = await fetch(url, options);
  const text = await res.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }
  if (!res.ok) {
    throw new Error(data?.error || `Request failed (HTTP ${res.status}).`);
  }
  if (data === null) {
    throw new Error('Invalid JSON response from server.');
  }
  return data;
}

function renderTrendSvg(daily) {
  const container = document.getElementById('trend-chart');
  if (!Array.isArray(daily) || !daily.length) {
    container.innerHTML = '<div class="form-hint">No trend data yet.</div>';
    return;
  }

  const width = 620;
  const height = 190;
  const padLeft = 28;
  const padBottom = 28;
  const padTop = 16;
  const chartW = width - padLeft - 12;
  const chartH = height - padBottom - padTop;
  const counts = daily.map((d) => Math.max(0, Number(d?.count) || 0));
  const maxVal = Math.max(1, ...counts);
  const step = chartW / daily.length;
  const barW = Math.max(12, step - 10);

  const bars = daily
    .map((d, i) => {
      const count = counts[i];
      const h = Math.round((count / maxVal) * chartH);
      const x = Math.round(padLeft + i * step + (step - barW) / 2);
      const y = padTop + chartH - h;
      const label = escapeHtml(String(d?.date ?? '').slice(5));
      return `
        <g>
          <rect x="${x}" y="${y}" width="${barW}" height="${Math.max(2, h)}" rx="3" fill="${count ? '#1d4ed8' : '#e4e2dc'}"></rect>
          ${count ? `<text x="${x + barW / 2}" y="${y - 4}" text-anchor="middle" font-size="11" fill="#52525b">${count}</text>` : ''}
          ${i % 2 === 0 ? `<text x="${x + barW / 2}" y="${height - 8}" text-anchor="middle" font-size="10.5" fill="#71717a">${label}</text>` : ''}
        </g>`;
    })
    .join('');

  container.innerHTML = `
    <svg viewBox="0 0 ${width} ${height}" width="100%" height="${height}" role="img" aria-label="14-day lead volume chart">
      <line x1="${padLeft}" y1="${padTop + chartH}" x2="${width - 8}" y2="${padTop + chartH}" stroke="#e4e2dc" stroke-width="1" />
      ${bars}
    </svg>`;
}

function renderBars(containerId, obj) {
  const container = document.getElementById(containerId);
  const entries = Object.entries(obj || {})
    .map(([label, v]) => [label, Math.max(0, Number(v) || 0)])
    .sort((a, b) => b[1] - a[1]);

  if (!entries.length) {
    container.innerHTML = '<div class="form-hint">No data yet.</div>';
    return;
  }

  const maxVal = Math.max(1, ...entries.map(([, v]) => v));
  container.innerHTML = entries
    .map(
      ([label, count]) => `
      <div class="bar-row">
        <span>${escapeHtml(label)}</span>
        <div class="bar-track"><div class="bar-fill" style="width:${Math.round((count / maxVal) * 100)}%"></div></div>
        <span class="bar-count">${count}</span>
      </div>`
    )
    .join('');
}

function syncUtmFilterOptions(utmAttribution) {
  const current = filterUtm.value;
  const known = new Set(Array.from(filterUtm.options).map((o) => o.value));
  for (const source of Object.keys(utmAttribution || {})) {
    if (source && !known.has(source)) {
      const opt = document.createElement('option');
      opt.value = source;
      opt.textContent = source;
      filterUtm.appendChild(opt);
      known.add(source);
    }
  }
  filterUtm.value = current;
}

async function loadStats() {
  const s = await fetchJson('/api/stats');
  document.getElementById('kpi-total').textContent = s.total_leads ?? 0;
  document.getElementById('kpi-split').textContent = `${s.hot ?? 0} Hot · ${s.warm ?? 0} Warm · ${s.nurture ?? 0} Nurture`;
  document.getElementById('kpi-hot').textContent = s.hot ?? 0;
  document.getElementById('kpi-score').textContent = s.avg_icp_score ?? 0;
  document.getElementById('kpi-sync').textContent = `${s.sync_rate ?? 0}%`;
  document.getElementById('kpi-mode').textContent = `hubspot: ${s.hubspot_mode ?? 'unknown'}`;
  document.getElementById('kpi-latency').textContent = `${s.avg_pipeline_latency ?? 0} ms`;
  dashMeta.textContent = `storage: ${s.storage_mode ?? 'unknown'} · hubspot: ${s.hubspot_mode ?? 'unknown'}`;

  syncUtmFilterOptions(s.utm_attribution);
  renderTrendSvg(s.daily_trend || []);
  renderBars('utm-bars', s.utm_attribution);
  renderBars('segment-bars', s.segments);
}

function priorityClass(priority) {
  if (priority === 'Hot') return 'tag-hot';
  if (priority === 'Warm') return 'tag-warm';
  return 'tag-nurture';
}

function syncStatusClass(status) {
  if (status === 'synced') return 'tag-synced';
  if (status === 'failed') return 'tag-failed';
  return 'tag-pending';
}

async function loadLeads() {
  if (leadsAbort) leadsAbort.abort();
  leadsAbort = new AbortController();

  const params = new URLSearchParams();
  if (filterSearch.value.trim()) params.set('search', filterSearch.value.trim());
  if (filterSegment.value) params.set('segment', filterSegment.value);
  if (filterPriority.value) params.set('priority', filterPriority.value);
  if (filterUtm.value) params.set('utm_source', filterUtm.value);

  try {
    const data = await fetchJson('/api/leads?' + params.toString(), { signal: leadsAbort.signal });
    const leads = Array.isArray(data.leads) ? data.leads : [];

    if (!leads.length) {
      tbody.innerHTML = '<tr><td colspan="8" style="color:#71717a;text-align:center;padding:24px;">No leads match current filters.</td></tr>';
      return;
    }

    tbody.innerHTML = leads
      .map(
        (l) => `
      <tr data-lead-id="${escapeHtml(l.id)}" data-lead-label="${escapeHtml(l.full_name)} (${escapeHtml(l.company)})">
        <td>
          <strong>${escapeHtml(l.full_name)}</strong><br>
          <span class="mono" style="color:#71717a">${escapeHtml(l.email)}</span>
        </td>
        <td>
          ${escapeHtml(l.company)}<br>
          <span style="font-size:12px;color:#71717a">${escapeHtml(l.role || '—')} · ${escapeHtml(l.company_size)}</span>
        </td>
        <td class="num"><strong>${escapeHtml(l.icp_score)}</strong></td>
        <td><span class="status-tag ${priorityClass(l.priority)}">${escapeHtml(l.priority)}</span></td>
        <td>${escapeHtml(l.segment)}</td>
        <td class="mono">${escapeHtml(l.utm_source)}</td>
        <td class="mono">${escapeHtml(l.hubspot_contact_id || '—')}<br><span style="color:#71717a">${escapeHtml(l.hubspot_deal_id || '—')}</span></td>
        <td><span class="status-tag ${syncStatusClass(l.sync_status)}">${escapeHtml(l.sync_status)}</span></td>
      </tr>`
      )
      .join('');
  } catch (err) {
    if (err.name === 'AbortError') return;
    showError(err.message || 'Failed to load leads.');
    throw err;
  }
}

async function openAuditTrail(id, label) {
  if (eventsAbort) eventsAbort.abort();
  eventsAbort = new AbortController();

  eventsDrawer.classList.remove('hidden');
  eventsTitle.textContent = `Audit Trail — ${label}`;
  eventsList.innerHTML = '<div class="form-hint">Loading events...</div>';

  try {
    const data = await fetchJson(`/api/leads/${encodeURIComponent(id)}/events`, { signal: eventsAbort.signal });
    const events = Array.isArray(data.events) ? data.events : [];
    if (!events.length) {
      eventsList.innerHTML = '<div class="form-hint">No audit events recorded for this lead.</div>';
      return;
    }
    eventsList.innerHTML = events
      .map(
        (e) => `
      <div class="event-item">
        <span class="mono">${escapeHtml(e.event_type)}</span>
        <span>${escapeHtml(e.status)}</span>
        <span class="mono" style="color:#52525b;overflow-wrap:anywhere;">${escapeHtml(JSON.stringify(e.payload || {}))}</span>
        <span class="num" style="text-align:right">${escapeHtml(e.duration_ms)} ms</span>
      </div>`
      )
      .join('');
  } catch (err) {
    if (err.name === 'AbortError') return;
    eventsList.innerHTML = `<div class="error-banner">${escapeHtml(err.message || 'Failed to load audit events.')}</div>`;
  }
}

tbody.addEventListener('click', (event) => {
  const row = event.target.closest('tr[data-lead-id]');
  if (!row) return;
  openAuditTrail(row.dataset.leadId, row.dataset.leadLabel);
});

closeEventsBtn.addEventListener('click', () => {
  eventsDrawer.classList.add('hidden');
});

simulateBtn.addEventListener('click', async () => {
  simulateBtn.disabled = true;
  simulateBtn.textContent = 'Simulating...';
  clearError();
  const n = Math.floor(100 + Math.random() * 900);
  const sample = {
    full_name: `Alexey Volkov ${n}`,
    email: `alexey.volkov.${n}@quantops.io`,
    company: `QuantOps ${n}`,
    role: ['VP of Revenue Operations', 'Head of Growth', 'Marketing Ops Manager'][n % 3],
    company_size: ['500+', '201-500', '51-200'][n % 3],
    monthly_leads: [2600, 900, 350][n % 3],
    utm_source: ['linkedin', 'google', 'partner', 'webinar'][n % 4],
    utm_medium: 'paid_social',
    utm_campaign: 'live-demo-sim',
    notes: 'Simulated inbound lead from dashboard'
  };
  try {
    await fetchJson('/api/webhook/lead-intake', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(sample)
    });
    await refreshAll();
  } catch (err) {
    showError(err.message || 'Failed to simulate incoming lead.');
  } finally {
    simulateBtn.disabled = false;
    simulateBtn.textContent = 'Simulate Incoming Lead';
  }
});

async function refreshAll() {
  refreshBtn.disabled = true;
  clearError();
  try {
    await Promise.all([loadStats(), loadLeads()]);
  } catch (err) {
    if (err?.name !== 'AbortError') {
      dashMeta.textContent = 'error loading dashboard';
      showError(err?.message || 'Failed to refresh dashboard data.');
    }
  } finally {
    refreshBtn.disabled = false;
  }
}

refreshBtn.addEventListener('click', refreshAll);

filterSearch.addEventListener('input', () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    loadLeads().catch(() => {});
  }, 200);
});

for (const el of [filterSegment, filterPriority, filterUtm]) {
  el.addEventListener('change', () => {
    loadLeads().catch(() => {});
  });
}

refreshAll();
