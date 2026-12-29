import { randomUUID } from 'node:crypto';
import { validateLead, scoreLead } from './scoring.js';

const MAX_EMAIL_QUEUE_DEPTH = 5;
const PRESERVE_IF_EMPTY_KEYS = ['role', 'notes', 'utm_medium', 'utm_campaign'];

export function createPipeline({ store, hubspot, env = process.env, fetchImpl = fetch, maxQueueDepth = MAX_EMAIL_QUEUE_DEPTH }) {
  const pending = new Map();
  const queueDepth = new Map();

  return async (input) => {
    const normalized = validateLead(input);
    const currentDepth = queueDepth.get(normalized.email) || 0;
    if (currentDepth >= maxQueueDepth) {
      const err = new Error('Слишком много одновременных запросов для этого email. Повторите позже.');
      err.status = 429;
      err.expose = true;
      throw err;
    }

    queueDepth.set(normalized.email, currentDepth + 1);
    const previous = pending.get(normalized.email) || Promise.resolve();

    const work = previous
      .catch(() => {})
      .then(async () => {
        const started = performance.now();
        const existing = await store.find(normalized.email);
        const now = new Date().toISOString();

        const mergedInput = { ...normalized };
        if (existing) {
          for (const key of PRESERVE_IF_EMPTY_KEYS) {
            if (!mergedInput[key] && existing[key]) {
              mergedInput[key] = existing[key];
            }
          }
          const rawUtmSource = typeof input?.utm_source === 'string' ? input.utm_source.trim() : '';
          if (!rawUtmSource && existing.utm_source && existing.utm_source !== 'direct') {
            mergedInput.utm_source = existing.utm_source;
          }
        }

        const scored = scoreLead(mergedInput);
        const lead = {
          ...existing,
          id: existing?.id || randomUUID(),
          ...mergedInput,
          ...scored,
          created_at: existing?.created_at || now,
          updated_at: now,
          hubspot_contact_id: existing?.hubspot_contact_id || null,
          hubspot_deal_id: existing?.hubspot_deal_id || null,
          hubspot_mode: hubspot.mode,
          sync_status: 'pending'
        };

        const events = [];
        const event = (type, payload = {}, duration_ms = 0, status = 'success') =>
          events.push({
            id: randomUUID(),
            lead_id: lead.id,
            event_type: type,
            status,
            payload,
            duration_ms,
            created_at: new Date().toISOString()
          });

        event('form_submitted', { email: lead.email, utm_source: lead.utm_source });
        event('validated_scored', {
          icp_score: lead.icp_score,
          segment: lead.segment,
          priority: lead.priority,
          routing_owner: lead.routing_owner
        });

        const forwardingToN8n = env.FORWARD_TO_N8N === 'true';
        try {
          if (forwardingToN8n) {
            if (!env.N8N_WEBHOOK_URL) {
              throw new Error('n8n webhook URL is not configured');
            }
            const headers = { 'Content-Type': 'application/json' };
            if (env.N8N_WEBHOOK_SECRET) {
              headers['X-Webhook-Secret'] = env.N8N_WEBHOOK_SECRET;
            }
            const response = await fetchImpl(env.N8N_WEBHOOK_URL, {
              method: 'POST',
              headers,
              body: JSON.stringify(lead),
              signal: AbortSignal.timeout(25000)
            });
            if (!response.ok) {
              throw new Error('n8n webhook: HTTP ' + response.status);
            }
            const n8nBody = await response.json().catch(() => null);
            const n8nLead = n8nBody?.lead;
            if (n8nLead && typeof n8nLead === 'object') {
              if (n8nLead.id) {
                lead.id = n8nLead.id;
                for (const ev of events) ev.lead_id = lead.id;
              }
              if (n8nLead.hubspot_contact_id) lead.hubspot_contact_id = n8nLead.hubspot_contact_id;
              if (n8nLead.hubspot_deal_id) lead.hubspot_deal_id = n8nLead.hubspot_deal_id;
              if (n8nLead.hubspot_mode) lead.hubspot_mode = n8nLead.hubspot_mode;
              if (n8nLead.sync_status === 'failed') {
                throw new Error('n8n workflow reported CRM sync failure');
              }
              if (n8nLead.sync_status === 'synced' || n8nLead.sync_status === 'pending') {
                lead.sync_status = n8nLead.sync_status;
              }
            } else {
              lead.sync_status = 'pending';
            }
            event('n8n_forwarded', { status: response.status, sync_status: lead.sync_status });
          } else {
            const result = await hubspot.sync(lead, existing || {});
            const { duration_ms, ...fields } = result;
            Object.assign(lead, fields, { sync_status: 'synced' });
            event(
              'hubspot_synced',
              {
                hubspot_contact_id: lead.hubspot_contact_id,
                hubspot_deal_id: lead.hubspot_deal_id,
                hubspot_mode: lead.hubspot_mode
              },
              duration_ms
            );
          }
        } catch (error) {
          if (error.partial) {
            Object.assign(lead, error.partial);
          }
          lead.sync_status = 'failed';
          const safeMessage = error.statusCode
            ? `Upstream HTTP ${error.statusCode}`
            : String(error.message || 'Sync error').slice(0, 200);
          event(
            forwardingToN8n ? 'n8n_forward_failed' : 'hubspot_sync_failed',
            { message: safeMessage },
            Math.round(performance.now() - started),
            'error'
          );
          try {
            await store.save(lead, events);
          } catch (saveErr) {
            console.error('Failed to persist error state:', saveErr.message);
          }
          const failure = new Error('CRM-синхронизация не завершена. Заявка сохранена; повторите отправку.');
          failure.status = 502;
          failure.expose = true;
          throw failure;
        }

        const latency_ms = Math.round(performance.now() - started);
        event('db_persisted', { storage: store.mode }, latency_ms);
        await store.save(lead, events);
        return { lead, events, latency_ms, storage: store.mode };
      });

    pending.set(normalized.email, work);
    try {
      return await work;
    } finally {
      if (pending.get(normalized.email) === work) pending.delete(normalized.email);
      const nextDepth = (queueDepth.get(normalized.email) || 1) - 1;
      if (nextDepth <= 0) queueDepth.delete(normalized.email);
      else queueDepth.set(normalized.email, nextDepth);
    }
  };
}
