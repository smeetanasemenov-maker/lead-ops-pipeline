import 'dotenv/config';
import express from 'express';
import { timingSafeEqual } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createStore } from './store.js';
import { createHubspot } from './hubspot.js';
import { createPipeline } from './pipeline.js';

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function createRateLimiter({ max = 60, windowMs = 60000 } = {}) {
  const hits = new Map();
  return (req, res, next) => {
    if (max <= 0) return next();
    const now = Date.now();
    const ip = req.ip || req.socket?.remoteAddress || 'unknown';
    let entry = hits.get(ip);
    if (!entry || now >= entry.resetAt) {
      entry = { count: 0, resetAt: now + windowMs };
      hits.set(ip, entry);
      if (hits.size > 10000) {
        for (const [k, v] of hits) {
          if (now >= v.resetAt) hits.delete(k);
        }
      }
    }
    entry.count += 1;
    if (entry.count > max) {
      res.set('Retry-After', String(Math.max(1, Math.ceil((entry.resetAt - now) / 1000))));
      return res.status(429).json({ error: 'Слишком много запросов. Повторите позже.' });
    }
    next();
  };
}

export function createApp(options = {}) {
  const app = express();
  const env = options.env || process.env;
  const hubspot = options.hubspot || createHubspot({ env, fetchImpl: options.fetchImpl });
  const ready = options.store
    ? Promise.resolve(options.store)
    : createStore({
        databaseUrl: env.DATABASE_URL,
        pgPassword: env.PGPASSWORD,
        file: env.LOCAL_DATA_FILE || '.data/local-store.json',
        allowLocalFallback: env.ALLOW_LOCAL_FALLBACK === 'true',
        ...options.storage
      });
  ready.catch(() => {});

  let pipeline;
  app.locals.ready = ready;
  app.locals.close = async () => {
    const store = await ready;
    await store.close();
  };

  app.disable('x-powered-by');
  app.use((req, res, next) => {
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Referrer-Policy', 'same-origin');
    res.set('X-Frame-Options', 'DENY');
    res.set(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'"
    );
    next();
  });
  app.use(express.json({ limit: '32kb' }));

  const adminKey = env.ADMIN_API_KEY?.trim() || '';
  const isProd = env.NODE_ENV === 'production';
  const requireAdminAuth = (req, res, next) => {
    if (!adminKey) {
      if (isProd) {
        return res.status(503).json({ error: 'ADMIN_API_KEY is required in production.' });
      }
      return next();
    }
    const authHeader = req.get('authorization') || '';
    const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const apiKeyHeader = (req.get('x-api-key') || '').trim();
    if (safeEqual(bearer, adminKey) || safeEqual(apiKeyHeader, adminKey)) {
      return next();
    }
    return res.status(401).json({ error: 'Unauthorized.' });
  };

  const webhookSecret = env.WEBHOOK_SECRET?.trim() || '';
  const requireWebhookAuth = (req, res, next) => {
    if (!webhookSecret) return next();
    const provided = (req.get('x-webhook-secret') || '').trim();
    if (safeEqual(provided, webhookSecret)) return next();
    return res.status(401).json({ error: 'Invalid webhook secret.' });
  };

  const intakeRateLimit = createRateLimiter({
    max: env.RATE_LIMIT_MAX !== undefined ? Number(env.RATE_LIMIT_MAX) : 60,
    windowMs: env.RATE_LIMIT_WINDOW_MS !== undefined ? Number(env.RATE_LIMIT_WINDOW_MS) : 60000
  });

  const dashboardPath = fileURLToPath(new URL('../public/dashboard.html', import.meta.url));
  app.get('/dashboard', requireAdminAuth, (req, res) => res.sendFile(dashboardPath));
  app.get('/dashboard.html', requireAdminAuth, (req, res) => res.sendFile(dashboardPath));
  app.use(express.static(fileURLToPath(new URL('../public', import.meta.url))));

  app.post('/api/webhook/lead-intake', intakeRateLimit, requireWebhookAuth, async (req, res) => {
    const store = await ready;
    pipeline ||= createPipeline({ store, hubspot, env, fetchImpl: options.fetchImpl });
    res.status(200).json(await pipeline(req.body));
  });

  app.get('/api/leads', requireAdminAuth, async (req, res) => {
    let leads = await (await ready).list();
    for (const key of ['segment', 'priority', 'utm_source']) {
      const val = typeof req.query[key] === 'string' ? req.query[key] : '';
      if (val) leads = leads.filter((l) => l[key] === val);
    }
    const searchVal = typeof req.query.search === 'string' ? req.query.search.trim().toLowerCase() : '';
    if (searchVal) {
      leads = leads.filter((l) => [l.full_name, l.company, l.email].some((v) => v?.toLowerCase().includes(searchVal)));
    }
    res.json({ leads, total: leads.length });
  });

  app.get('/api/leads/:id/events', requireAdminAuth, async (req, res) => {
    const store = await ready;
    const found = await store.findById(req.params.id);
    if (!found) return res.status(404).json({ error: 'Заявка не найдена.' });
    res.json({ events: await store.events(req.params.id) });
  });

  app.get('/api/stats', requireAdminAuth, async (req, res) => {
    const store = await ready;
    const leads = await store.list();
    const events = await store.allEvents();
    const count = (key) =>
      leads.reduce((acc, l) => {
        const k = l[key] || 'unknown';
        acc[k] = (acc[k] || 0) + 1;
        return acc;
      }, Object.create(null));

    const priority = count('priority');
    const latencies = events
      .filter((e) => e.event_type === 'db_persisted')
      .map((e) => Number(e.duration_ms))
      .filter(Number.isFinite);

    const now = Date.now();
    const leadDates = leads.map((l) => {
      const ts = Date.parse(l.created_at);
      return Number.isFinite(ts) ? new Date(ts).toISOString().slice(0, 10) : null;
    });
    const daily_trend = Array.from({ length: 14 }, (_, i) => {
      const date = new Date(now - (13 - i) * 86400000).toISOString().slice(0, 10);
      return { date, count: leadDates.filter((d) => d === date).length };
    });

    res.json({
      total_leads: leads.length,
      hot: priority.Hot || 0,
      warm: priority.Warm || 0,
      nurture: priority.Nurture || 0,
      sync_rate: leads.length
        ? Math.round((leads.filter((l) => l.sync_status === 'synced').length / leads.length) * 100)
        : 0,
      avg_icp_score: leads.length ? Math.round(leads.reduce((n, l) => n + l.icp_score, 0) / leads.length) : 0,
      daily_trend,
      segments: count('segment'),
      priorities: priority,
      utm_attribution: count('utm_source'),
      avg_pipeline_latency: latencies.length
        ? Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length)
        : 0,
      storage_mode: store.mode,
      hubspot_mode: hubspot.mode
    });
  });

  app.get('/api/health', async (req, res) => {
    try {
      const store = await ready;
      if (store.mode === 'postgres' && typeof store.ping === 'function') {
        await store.ping();
      }
      res.json({
        status: 'ok',
        storage: store.mode,
        hubspotMode: hubspot.mode,
        n8nConfigured: env.FORWARD_TO_N8N === 'true' && !!env.N8N_WEBHOOK_URL,
        timestamp: new Date().toISOString()
      });
    } catch {
      res.status(503).json({
        status: 'error',
        error: 'Storage unavailable.',
        timestamp: new Date().toISOString()
      });
    }
  });

  app.use('/api', (req, res) => res.status(404).json({ error: 'API endpoint not found.' }));

  app.use((error, req, res, next) => {
    const rawStatus = Number.isInteger(error?.status) && error.status >= 400 && error.status <= 599 ? error.status : 500;
    const isBodyParserErr = error?.type === 'entity.parse.failed' || error?.type === 'entity.too.large';
    const expose = error?.expose === true || isBodyParserErr;
    if (rawStatus >= 500) console.error(error);
    res.status(rawStatus).json({
      error: expose ? error.message : 'Не удалось обработать запрос.'
    });
  });

  return app;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const app = createApp();
  await app.locals.ready;
  const port = process.env.PORT || 3000;
  const server = app.listen(port, () => console.log('Lead Ops listening on port ' + port));
  let closing = false;
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => {
      if (closing) return;
      closing = true;
      server.close(async () => {
        await app.locals.close().catch((err) => console.error(err));
        process.exit(0);
      });
      server.closeIdleConnections?.();
      setTimeout(() => process.exit(1), 5000).unref();
    });
  }
}
