const form = document.getElementById('lead-form');
const submitBtn = document.getElementById('submit-btn');
const errorBox = document.getElementById('form-error');
const receiptEmpty = document.getElementById('receipt-empty');
const receiptBody = document.getElementById('receipt-body');
const receiptList = document.getElementById('receipt-list');
const runtimeMeta = document.getElementById('runtime-meta');
const monthlyLeadsEl = document.getElementById('monthly_leads');

const INT4_MAX = 2147483647;
let isSubmitting = false;

function applyQueryUtms() {
  const params = new URLSearchParams(window.location.search);
  for (const key of ['utm_source', 'utm_medium', 'utm_campaign']) {
    const raw = params.get(key);
    const val = raw ? raw.trim().slice(0, 254) : '';
    const el = document.getElementById(key);
    if (!val || !el) continue;

    if (el.tagName === 'SELECT') {
      const lower = val.toLowerCase();
      const matched = Array.from(el.options).find((opt) => opt.value.toLowerCase() === lower);
      if (matched) {
        el.value = matched.value;
      } else {
        const option = document.createElement('option');
        option.value = val;
        option.textContent = val;
        el.appendChild(option);
        el.value = val;
      }
    } else {
      el.value = val;
    }
  }
}

async function parseJsonSafe(res) {
  const text = await res.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

async function loadHealth() {
  try {
    const res = await fetch('/api/health');
    const data = await parseJsonSafe(res);
    if (!res.ok || !data) throw new Error('Health check failed');
    runtimeMeta.textContent = `storage: ${data.storage} · hubspot: ${data.hubspotMode} · n8n: ${data.n8nConfigured ? 'configured' : 'direct'}`;
  } catch {
    runtimeMeta.textContent = 'runtime: offline';
  }
}

function escapeHtml(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function renderReceipt(result) {
  const lead = result?.lead;
  const events = Array.isArray(result?.events) ? result.events : [];
  if (!lead) {
    throw new Error('Unexpected response from server.');
  }

  const rows = [
    ['ICP Score', `${escapeHtml(lead.icp_score)} / 100`],
    ['Priority', escapeHtml(lead.priority)],
    ['Segment', escapeHtml(lead.segment)],
    ['Routing Owner', escapeHtml(lead.routing_owner)],
    ['HubSpot Contact', `<span class="mono">${escapeHtml(lead.hubspot_contact_id || '—')}</span>`],
    ['HubSpot Deal', `<span class="mono">${escapeHtml(lead.hubspot_deal_id || '—')}</span>`],
    ['Sync Status', `${escapeHtml(lead.sync_status)} (${escapeHtml(lead.hubspot_mode)})`],
    ['Storage', escapeHtml(result.storage)],
    ['Pipeline Latency', `${escapeHtml(result.latency_ms)} ms (${events.length} events)`]
  ];

  receiptList.innerHTML = rows
    .map(([k, v]) => `<li class="receipt-row"><span class="receipt-key">${k}</span><span class="receipt-val">${v}</span></li>`)
    .join('');

  receiptEmpty.classList.add('hidden');
  receiptBody.classList.remove('hidden');
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (isSubmitting) return;

  errorBox.classList.add('hidden');

  if (monthlyLeadsEl && monthlyLeadsEl.validity.badInput) {
    errorBox.textContent = 'Количество лидов должно быть целым неотрицательным числом.';
    errorBox.classList.remove('hidden');
    receiptBody.classList.add('hidden');
    receiptEmpty.classList.remove('hidden');
    return;
  }

  const payload = Object.fromEntries(new FormData(form).entries());
  const rawMonthly = String(payload.monthly_leads ?? '').trim();
  const parsedMonthly = rawMonthly === '' ? 0 : Number(rawMonthly);
  if (!Number.isSafeInteger(parsedMonthly) || parsedMonthly < 0 || parsedMonthly > INT4_MAX) {
    errorBox.textContent = `Количество лидов должно быть целым числом от 0 до ${INT4_MAX}.`;
    errorBox.classList.remove('hidden');
    receiptBody.classList.add('hidden');
    receiptEmpty.classList.remove('hidden');
    return;
  }
  payload.monthly_leads = parsedMonthly;

  isSubmitting = true;
  submitBtn.disabled = true;
  submitBtn.textContent = 'Processing...';

  try {
    const res = await fetch('/api/webhook/lead-intake', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await parseJsonSafe(res);
    if (!res.ok) {
      throw new Error(data?.error || `Submission failed (HTTP ${res.status}).`);
    }
    renderReceipt(data);
  } catch (err) {
    receiptBody.classList.add('hidden');
    receiptEmpty.classList.remove('hidden');
    errorBox.textContent = err.message || 'Submission failed.';
    errorBox.classList.remove('hidden');
  } finally {
    isSubmitting = false;
    submitBtn.disabled = false;
    submitBtn.textContent = 'Run Pipeline';
  }
});

applyQueryUtms();
loadHealth();
