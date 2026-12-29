import { Pool } from 'pg';
import { randomUUID } from 'node:crypto';
import { readFile, mkdir, writeFile, rename, unlink } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { seedData } from './seed.js';

const columns = [
  'id',
  'email',
  'email_domain',
  'full_name',
  'company',
  'role',
  'company_size',
  'monthly_leads',
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'notes',
  'icp_score',
  'segment',
  'priority',
  'routing_owner',
  'hubspot_contact_id',
  'hubspot_deal_id',
  'hubspot_mode',
  'sync_status',
  'created_at',
  'updated_at'
];

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function createStore({
  databaseUrl = process.env.DATABASE_URL,
  pgPassword = process.env.PGPASSWORD,
  file = process.env.LOCAL_DATA_FILE || '.data/local-store.json',
  seed = true,
  allowLocalFallback = process.env.ALLOW_LOCAL_FALLBACK === 'true',
  connectRetries = 5,
  retryDelayMs = 500
} = {}) {
  let pool = null;

  if (databaseUrl) {
    const poolConfig = {
      connectionString: databaseUrl,
      connectionTimeoutMillis: 3000,
      query_timeout: 10000,
      statement_timeout: 10000
    };
    if (pgPassword) {
      poolConfig.password = pgPassword;
    }

    pool = new Pool(poolConfig);
    pool.on('error', (error) => console.error('Postgres pool:', error.message));

    let connected = false;
    let lastError;
    const attempts = Math.max(1, connectRetries);
    for (let attempt = 1; attempt <= attempts; attempt++) {
      try {
        await pool.query('SELECT 1');
        connected = true;
        break;
      } catch (error) {
        lastError = error;
        if (attempt < attempts) {
          await new Promise((r) => setTimeout(r, retryDelayMs * attempt));
        }
      }
    }

    if (!connected) {
      await pool.end().catch(() => {});
      pool = null;
      if (!allowLocalFallback) {
        throw new Error(
          `Postgres unavailable after ${attempts} attempts: ${lastError?.code || lastError?.message || 'unknown error'}`
        );
      }
      console.warn('Postgres unavailable; using local storage fallback:', lastError?.code || lastError?.message);
    }
  }

  let data;
  let queue = Promise.resolve();
  const path = resolve(file);

  async function flush(snapshot) {
    await mkdir(dirname(path), { recursive: true });
    const tmpPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await writeFile(tmpPath, JSON.stringify(snapshot, null, 2));
      await rename(tmpPath, path);
    } catch (error) {
      await unlink(tmpPath).catch(() => {});
      throw error;
    }
  }

  if (!pool) {
    try {
      data = JSON.parse(await readFile(path, 'utf8'));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      data = seed ? seedData() : { leads: [], events: [] };
      await flush(data);
    }
  }

  const updateAssignments = columns
    .filter((c) => !['id', 'email', 'created_at'].includes(c))
    .map((c) => {
      if (c === 'hubspot_contact_id' || c === 'hubspot_deal_id') {
        return `${c}=COALESCE(EXCLUDED.${c},leads.${c})`;
      }
      return `${c}=EXCLUDED.${c}`;
    })
    .join(',');

  return {
    mode: pool ? 'postgres' : 'local',
    async ping() {
      if (!pool) return true;
      await pool.query('SELECT 1');
      return true;
    },
    async list() {
      return pool
        ? (await pool.query('SELECT * FROM leads ORDER BY created_at DESC')).rows
        : structuredClone(data.leads).sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
    },
    async find(email) {
      const normalized = String(email || '').trim().toLowerCase();
      return pool
        ? (await pool.query('SELECT * FROM leads WHERE email=$1', [normalized])).rows[0]
        : structuredClone(data.leads.find((l) => l.email === normalized));
    },
    async findById(id) {
      if (pool) {
        if (!UUID_RE.test(String(id || ''))) return undefined;
        return (await pool.query('SELECT * FROM leads WHERE id=$1', [id])).rows[0];
      }
      return structuredClone(data.leads.find((l) => l.id === id));
    },
    async events(id) {
      if (pool) {
        if (!UUID_RE.test(String(id || ''))) return [];
        return (await pool.query('SELECT * FROM pipeline_events WHERE lead_id=$1 ORDER BY created_at', [id])).rows;
      }
      return structuredClone(data.events.filter((e) => e.lead_id === id)).sort(
        (a, b) => Date.parse(a.created_at) - Date.parse(b.created_at)
      );
    },
    async allEvents() {
      return pool ? (await pool.query('SELECT * FROM pipeline_events')).rows : structuredClone(data.events);
    },
    async save(lead, events) {
      if (pool) {
        const client = await pool.connect();
        let releaseErr;
        try {
          await client.query('BEGIN');
          const upsertRes = await client.query(
            `INSERT INTO leads (${columns.join(',')}) VALUES (${columns.map((_, i) => '$' + (i + 1)).join(',')}) ON CONFLICT (email) DO UPDATE SET ${updateAssignments} RETURNING id, created_at, hubspot_contact_id, hubspot_deal_id`,
            columns.map((c) => lead[c] ?? null)
          );
          const persisted = upsertRes.rows[0];
          if (persisted) {
            lead.id = persisted.id;
            lead.created_at =
              persisted.created_at instanceof Date ? persisted.created_at.toISOString() : persisted.created_at;
            lead.hubspot_contact_id = persisted.hubspot_contact_id;
            lead.hubspot_deal_id = persisted.hubspot_deal_id;
          }
          for (const event of events) {
            event.lead_id = lead.id;
            await client.query(
              'INSERT INTO pipeline_events (id,lead_id,event_type,status,payload,duration_ms,created_at) VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7)',
              [
                event.id,
                lead.id,
                event.event_type,
                event.status,
                JSON.stringify(event.payload ?? {}),
                event.duration_ms,
                event.created_at
              ]
            );
          }
          await client.query('COMMIT');
        } catch (error) {
          try {
            await client.query('ROLLBACK');
          } catch (rollbackError) {
            releaseErr = rollbackError;
          }
          throw error;
        } finally {
          client.release(releaseErr);
        }
      } else {
        const operation = queue.then(async () => {
          const next = structuredClone(data);
          const index = next.leads.findIndex((l) => l.email === lead.email);
          const nextLead = structuredClone(lead);
          if (index < 0) {
            next.leads.push(nextLead);
          } else {
            const prev = next.leads[index];
            nextLead.id = prev.id;
            nextLead.created_at = prev.created_at;
            nextLead.hubspot_contact_id = nextLead.hubspot_contact_id ?? prev.hubspot_contact_id ?? null;
            nextLead.hubspot_deal_id = nextLead.hubspot_deal_id ?? prev.hubspot_deal_id ?? null;
            next.leads[index] = nextLead;
            lead.id = nextLead.id;
            lead.created_at = nextLead.created_at;
            lead.hubspot_contact_id = nextLead.hubspot_contact_id;
            lead.hubspot_deal_id = nextLead.hubspot_deal_id;
          }
          const nextEvents = structuredClone(events).map((ev) => ({ ...ev, lead_id: lead.id }));
          for (const ev of events) ev.lead_id = lead.id;
          next.events.push(...nextEvents);
          await flush(next);
          data = next;
        });
        queue = operation.catch(() => {});
        await operation;
      }
      return lead;
    },
    async close() {
      await queue;
      const activePool = pool;
      pool = null;
      if (activePool) await activePool.end();
    }
  };
}
