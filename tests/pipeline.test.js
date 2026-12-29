import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateLead, scoreLead } from '../src/scoring.js';
import { createApp } from '../src/server.js';

test('validateLead & scoreLead: enterprise corporate VP gets Hot / Enterprise / 95-100', () => {
  const lead = validateLead({
    full_name: 'Elena Smirnova',
    email: 'ELENA@ACME-OPS.IO',
    company: 'Acme Ops',
    role: 'VP of Operations',
    company_size: '500+',
    monthly_leads: 2500,
    utm_source: 'linkedin'
  });

  assert.equal(lead.email, 'elena@acme-ops.io');
  assert.equal(lead.email_domain, 'acme-ops.io');

  const scored = scoreLead(lead);
  assert.equal(scored.icp_score, 100);
  assert.equal(scored.segment, 'Enterprise');
  assert.equal(scored.priority, 'Hot');
  assert.equal(scored.routing_owner, 'AE Enterprise Team');
});

test('validateLead & scoreLead: free email SMB specialist gets Nurture / SMB', () => {
  const lead = validateLead({
    full_name: 'Nina Brooks',
    email: 'nina@gmail.com',
    company: 'Brooks Studio',
    role: 'Specialist',
    company_size: '1-20',
    monthly_leads: 20
  });

  const scored = scoreLead(lead);
  assert.equal(scored.icp_score, 23);
  assert.equal(scored.segment, 'SMB');
  assert.equal(scored.priority, 'Nurture');
  assert.equal(scored.routing_owner, 'SDR Inbound Queue');
});

test('validateLead rejects honeypot spam and invalid email', () => {
  assert.throws(
    () => validateLead({ full_name: 'Bot', email: 'bot@spam.io', company: 'Spam', website: 'http://spam.test' }),
    /защитное поле/
  );
  assert.throws(
    () => validateLead({ full_name: 'Test', email: 'not-an-email', company: 'Acme' }),
    /корректный email/
  );
});

test('end-to-end API: intake -> deduplication upsert -> leads -> events -> stats -> health', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lead-ops-test-'));
  const dataFile = join(dir, 'store.json');
  const app = createApp({
    storage: { databaseUrl: '', file: dataFile, seed: false },
    env: { HUBSPOT_MODE: 'mock', FORWARD_TO_N8N: 'false' }
  });

  await app.locals.ready;
  const server = app.listen(0);
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    // 1. Health check
    const healthRes = await fetch(`${base}/api/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.status, 'ok');
    assert.equal(health.storage, 'local');
    assert.equal(health.hubspotMode, 'mock');

    // 2. Submit new lead
    const payload = {
      full_name: 'Ivan Orlov',
      email: 'Ivan.Orlov@TidalData.io',
      company: 'Tidal Data',
      role: 'Director of RevOps',
      company_size: '51-200',
      monthly_leads: 1200,
      utm_source: 'linkedin',
      utm_medium: 'paid_social',
      utm_campaign: 'revops-q4'
    };
    const intake1 = await fetch(`${base}/api/webhook/lead-intake`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    assert.equal(intake1.status, 200);
    const body1 = await intake1.json();
    assert.equal(body1.lead.email, 'ivan.orlov@tidaldata.io');
    assert.equal(body1.lead.segment, 'Mid-Market');
    assert.equal(body1.lead.priority, 'Hot');
    assert.match(body1.lead.hubspot_contact_id, /^hs_c_/);
    assert.match(body1.lead.hubspot_deal_id, /^hs_d_/);
    assert.equal(body1.lead.sync_status, 'synced');

    // 3. Submit same email again -> must upsert without creating duplicate
    const intake2 = await fetch(`${base}/api/webhook/lead-intake`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...payload, company_size: '500+', monthly_leads: 3000 })
    });
    assert.equal(intake2.status, 200);
    const body2 = await intake2.json();
    assert.equal(body2.lead.id, body1.lead.id);
    assert.equal(body2.lead.segment, 'Enterprise');

    // 4. List leads -> exactly 1 record
    const listRes = await fetch(`${base}/api/leads?segment=Enterprise`);
    const list = await listRes.json();
    assert.equal(list.total, 1);

    // 5. Events audit trail
    const eventsRes = await fetch(`${base}/api/leads/${body1.lead.id}/events`);
    assert.equal(eventsRes.status, 200);
    const { events } = await eventsRes.json();
    assert.ok(events.length >= 8);

    // 6. Stats endpoint
    const statsRes = await fetch(`${base}/api/stats`);
    const stats = await statsRes.json();
    assert.equal(stats.total_leads, 1);
    assert.equal(stats.hot, 1);
    assert.equal(stats.sync_rate, 100);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await app.locals.close();
    await rm(dir, { recursive: true, force: true });
  }
});


import { createHubspot } from '../src/hubspot.js';
import { createStore } from '../src/store.js';

async function withServer(appOptions, fn) {
  const dir = await mkdtemp(join(tmpdir(), 'lead-ops-test-'));
  const dataFile = join(dir, 'store.json');
  const app = createApp({
    storage: { databaseUrl: '', file: dataFile, seed: false, ...appOptions.storage },
    env: { HUBSPOT_MODE: 'mock', FORWARD_TO_N8N: 'false', ...appOptions.env },
    fetchImpl: appOptions.fetchImpl,
    hubspot: appOptions.hubspot
  });
  await app.locals.ready;
  const server = app.listen(0);
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  try {
    await fn({ base, app });
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await app.locals.close();
    await rm(dir, { recursive: true, force: true });
  }
}

test('P0-4: validateLead rejects INT4 overflow, non-numeric monthly_leads, NUL bytes; scoreLead resists prototype keys', () => {
  assert.throws(
    () => validateLead({ full_name: 'A', email: 'a@acme.io', company: 'Acme', monthly_leads: 3000000000 }),
    /2147483647/
  );
  assert.throws(
    () => validateLead({ full_name: 'A', email: 'a@acme.io', company: 'Acme', monthly_leads: true }),
    /целым неотрицательным/
  );
  assert.throws(
    () => validateLead({ full_name: 'A\u0000B', email: 'a@acme.io', company: 'Acme' }),
    /управляющие символы/
  );
  const scored = scoreLead({ company_size: 'toString', role: 'VP', monthly_leads: 500, email: 'a@acme.io' });
  assert.equal(Number.isFinite(scored.icp_score), true);
  assert.equal(scored.icp_score, 60);
});

test('P0-2 & P0-9: admin auth protects dashboard and PII APIs, webhook secret & security headers enforced', async () => {
  await withServer(
    { env: { ADMIN_API_KEY: 'super-secret-admin', WEBHOOK_SECRET: 'hook-secret-123' } },
    async ({ base }) => {
      // Unauthenticated requests to protected routes -> 401
      for (const path of ['/api/leads', '/api/stats', '/dashboard', '/dashboard.html']) {
        const res = await fetch(`${base}${path}`);
        assert.equal(res.status, 401, `expected 401 for ${path}`);
        assert.equal(res.headers.get('x-frame-options'), 'DENY');
        assert.match(res.headers.get('content-security-policy') || '', /frame-ancestors 'none'/);
      }

      // Authenticated with Bearer -> 200
      const okStats = await fetch(`${base}/api/stats`, {
        headers: { Authorization: 'Bearer super-secret-admin' }
      });
      assert.equal(okStats.status, 200);

      // Authenticated with X-API-Key -> 200
      const okDash = await fetch(`${base}/dashboard`, {
        headers: { 'X-API-Key': 'super-secret-admin' }
      });
      assert.equal(okDash.status, 200);

      // Webhook without secret -> 401, with secret -> 200
      const payload = { full_name: 'Anna Kim', email: 'anna@acme.io', company: 'Acme' };
      const badHook = await fetch(`${base}/api/webhook/lead-intake`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      assert.equal(badHook.status, 401);

      const goodHook = await fetch(`${base}/api/webhook/lead-intake`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Webhook-Secret': 'hook-secret-123' },
        body: JSON.stringify(payload)
      });
      assert.equal(goodHook.status, 200);
    }
  );

  // Production without ADMIN_API_KEY fails closed (503)
  await withServer({ env: { NODE_ENV: 'production' } }, async ({ base }) => {
    const res = await fetch(`${base}/api/leads`);
    assert.equal(res.status, 503);
  });
});

test('P0-3 & P0-5: stats resists Object.prototype keys and upsert preserves omitted optional fields', async () => {
  await withServer({}, async ({ base }) => {
    const first = await fetch(`${base}/api/webhook/lead-intake`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        full_name: 'Maria Volkova',
        email: 'maria@corp.io',
        company: 'Corp',
        role: 'VP of Sales',
        company_size: '500+',
        monthly_leads: 2000,
        utm_source: 'constructor',
        utm_medium: 'paid_social',
        utm_campaign: 'q4',
        notes: 'VIP enterprise prospect'
      })
    });
    assert.equal(first.status, 200);
    const firstBody = await first.json();
    assert.equal(firstBody.lead.icp_score, 100);

    // Repeat submission omitting optional fields must preserve role, notes, and utm_*
    const second = await fetch(`${base}/api/webhook/lead-intake`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        full_name: 'Maria Volkova',
        email: 'maria@corp.io',
        company: 'Corp',
        company_size: '500+',
        monthly_leads: 2000
      })
    });
    assert.equal(second.status, 200);
    const secondBody = await second.json();
    assert.equal(secondBody.lead.role, 'VP of Sales');
    assert.equal(secondBody.lead.notes, 'VIP enterprise prospect');
    assert.equal(secondBody.lead.utm_source, 'constructor');
    assert.equal(secondBody.lead.utm_medium, 'paid_social');
    assert.equal(secondBody.lead.utm_campaign, 'q4');
    assert.equal(secondBody.lead.icp_score, 100);

    // Submit __proto__ utm_source too
    const protoRes = await fetch(`${base}/api/webhook/lead-intake`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        full_name: 'Proto User',
        email: 'proto@corp.io',
        company: 'Corp',
        utm_source: '__proto__'
      })
    });
    assert.equal(protoRes.status, 200);

    const stats = await (await fetch(`${base}/api/stats`)).json();
    assert.equal(stats.utm_attribution.constructor, 1);
    assert.equal(stats.utm_attribution['__proto__'], 1);
  });
});

test('P0-1 & P0-7: FORWARD_TO_N8N merges n8n lead ID/sync state, checks /api/health n8nConfigured', async () => {
  const n8nUuid = '11111111-2222-4333-8444-555555555555';
  let capturedSecret = '';
  const mockFetch = async (url, init) => {
    capturedSecret = init.headers['X-Webhook-Secret'] || '';
    return new Response(
      JSON.stringify({
        status: 'ok',
        lead: {
          id: n8nUuid,
          hubspot_contact_id: 'hs_live_c1',
          hubspot_deal_id: 'hs_live_d1',
          hubspot_mode: 'live',
          sync_status: 'synced'
        }
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  };

  await withServer(
    {
      env: {
        FORWARD_TO_N8N: 'true',
        N8N_WEBHOOK_URL: 'http://n8n.local/webhook/lead-intake',
        N8N_WEBHOOK_SECRET: 'n8n-shared-secret'
      },
      fetchImpl: mockFetch
    },
    async ({ base }) => {
      const health = await (await fetch(`${base}/api/health`)).json();
      assert.equal(health.n8nConfigured, true);

      const res = await fetch(`${base}/api/webhook/lead-intake`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ full_name: 'N8N Lead', email: 'n8n@acme.io', company: 'Acme' })
      });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(capturedSecret, 'n8n-shared-secret');
      assert.equal(body.lead.id, n8nUuid);
      assert.equal(body.lead.hubspot_contact_id, 'hs_live_c1');
      assert.equal(body.lead.hubspot_deal_id, 'hs_live_d1');
      assert.equal(body.lead.sync_status, 'synced');
      assert.ok(body.events.every((e) => e.lead_id === n8nUuid));
    }
  );

  // When FORWARD_TO_N8N=false, n8nConfigured must be false even if N8N_WEBHOOK_URL is set
  await withServer(
    { env: { FORWARD_TO_N8N: 'false', N8N_WEBHOOK_URL: 'http://n8n:5678/webhook/lead-intake' } },
    async ({ base }) => {
      const health = await (await fetch(`${base}/api/health`)).json();
      assert.equal(health.n8nConfigured, false);
    }
  );
});

test('P0-6: HubSpot live mode handles 429 retry, 409 Existing ID, deleted deal 404 recovery, and partial failure', async () => {
  const calls = [];
  let contactPostCalls = 0;

  const fetchImpl = async (url, init) => {
    calls.push({ url, method: init.method, body: init.body ? JSON.parse(init.body) : null });

    // 1. Contact POST: first 429 retry, then 409 with Existing ID
    if (url.endsWith('/crm/v3/objects/contacts') && init.method === 'POST') {
      contactPostCalls += 1;
      if (contactPostCalls === 1) {
        return new Response(JSON.stringify({ message: 'Rate limited' }), {
          status: 429,
          headers: { 'Retry-After': '0' }
        });
      }
      return new Response(JSON.stringify({ message: 'Contact already exists. Existing ID: 987654' }), {
        status: 409
      });
    }

    // 2. Contact PATCH by Existing ID
    if (url.endsWith('/crm/v3/objects/contacts/987654') && init.method === 'PATCH') {
      return new Response(JSON.stringify({ id: '987654' }), { status: 200 });
    }

    // 3. Deal PATCH on deleted deal -> 404
    if (url.endsWith('/crm/v3/objects/deals/deleted_deal_1') && init.method === 'PATCH') {
      // Verify PATCH does NOT overwrite dealstage/pipeline
      const parsed = JSON.parse(init.body);
      assert.equal(parsed.properties.dealstage, undefined);
      assert.equal(parsed.properties.pipeline, undefined);
      return new Response(JSON.stringify({ message: 'Not found' }), { status: 404 });
    }

    // 4. Deal POST fallback with association
    if (url.endsWith('/crm/v3/objects/deals') && init.method === 'POST') {
      const parsed = JSON.parse(init.body);
      assert.equal(parsed.associations[0].to.id, '987654');
      assert.equal(parsed.associations[0].types[0].associationTypeId, 3);
      return new Response(JSON.stringify({ id: 'new_deal_2' }), { status: 201 });
    }

    throw new Error(`Unexpected HubSpot call: ${init.method} ${url}`);
  };

  const hs = createHubspot({
    env: { HUBSPOT_MODE: 'live', HUBSPOT_ACCESS_TOKEN: ' pat-test-token ' },
    fetchImpl,
    retryDelayMs: 1
  });
  assert.equal(hs.mode, 'live');

  const res = await hs.sync(
    { full_name: 'Solo', email: 'solo@acme.io', company: 'Acme', role: '', icp_score: 80, segment: 'Enterprise', routing_owner: 'AE' },
    { hubspot_mode: 'live', hubspot_deal_id: 'deleted_deal_1' }
  );
  assert.equal(res.hubspot_contact_id, '987654');
  assert.equal(res.hubspot_deal_id, 'new_deal_2');
  // Must NOT call /contacts/search when Existing ID is present
  assert.equal(calls.some((c) => c.url.includes('/contacts/search')), false);
});

test('P0-10: rate limiter returns 429 with Retry-After on intake flood', async () => {
  await withServer({ env: { RATE_LIMIT_MAX: '2', RATE_LIMIT_WINDOW_MS: '60000' } }, async ({ base }) => {
    const payload = { full_name: 'Rate User', email: 'rate@acme.io', company: 'Acme' };
    const r1 = await fetch(`${base}/api/webhook/lead-intake`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const r2 = await fetch(`${base}/api/webhook/lead-intake`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const r3 = await fetch(`${base}/api/webhook/lead-intake`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    assert.equal(r3.status, 429);
    assert.ok(Number(r3.headers.get('retry-after')) >= 1);
  });
});

test('P0-7: createStore fails fast when DATABASE_URL is unreachable unless allowLocalFallback=true', async () => {
  await assert.rejects(
    () =>
      createStore({
        databaseUrl: 'postgres://leadops:bad@127.0.0.1:1/leadops',
        allowLocalFallback: false,
        connectRetries: 1,
        retryDelayMs: 1
      }),
    /Postgres unavailable/
  );
});
