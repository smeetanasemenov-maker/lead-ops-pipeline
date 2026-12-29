import { createHash } from 'node:crypto';

const RETRYABLE_STATUS = new Set([429, 502, 503, 504]);
const MAX_ATTEMPTS = 3;
const TOTAL_DEADLINE_MS = 20000;
const REQUEST_TIMEOUT_MS = 10000;

export function hubspotMode(env = process.env) {
  const token = env.HUBSPOT_ACCESS_TOKEN?.trim();
  return env.HUBSPOT_MODE === 'live' && token && !/[\r\n]/.test(token) ? 'live' : 'mock';
}

function parseRetryAfterMs(header) {
  if (!header) return null;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, 5000);
  const dateMs = Date.parse(header);
  if (Number.isFinite(dateMs)) return Math.max(0, Math.min(dateMs - Date.now(), 5000));
  return null;
}

export function createHubspot({ env = process.env, fetchImpl = fetch, retryDelayMs = 250 } = {}) {
  const mode = hubspotMode(env);
  const token = env.HUBSPOT_ACCESS_TOKEN?.trim() || '';

  async function api(path, method, body, deadline) {
    let lastError;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        const timeoutErr = new Error('HubSpot API deadline exceeded');
        timeoutErr.statusCode = 504;
        throw timeoutErr;
      }

      let response;
      try {
        response = await fetchImpl('https://api.hubapi.com' + path, {
          method,
          headers: {
            Authorization: 'Bearer ' + token,
            'Content-Type': 'application/json'
          },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(Math.min(REQUEST_TIMEOUT_MS, remaining))
        });
      } catch (networkErr) {
        lastError = networkErr;
        if (attempt < MAX_ATTEMPTS) {
          const delay = Math.min(retryDelayMs * 2 ** (attempt - 1), Math.max(0, deadline - Date.now()));
          if (delay > 0) await new Promise((r) => setTimeout(r, delay));
          continue;
        }
        throw networkErr;
      }

      if (!response.ok) {
        const rawText = await response.text().catch(() => '');
        let parsedMessage = '';
        try {
          const parsed = rawText ? JSON.parse(rawText) : null;
          if (parsed && typeof parsed.message === 'string') parsedMessage = parsed.message;
        } catch {
          // non-JSON error body
        }

        const error = new Error('HubSpot API: HTTP ' + response.status);
        error.statusCode = response.status;
        error.hubspotMessage = parsedMessage;
        lastError = error;

        if (RETRYABLE_STATUS.has(response.status) && attempt < MAX_ATTEMPTS) {
          const retryAfter = parseRetryAfterMs(response.headers?.get?.('retry-after'));
          const backoff = retryAfter ?? retryDelayMs * 2 ** (attempt - 1);
          const delay = Math.min(backoff, Math.max(0, deadline - Date.now()));
          if (delay > 0) await new Promise((r) => setTimeout(r, delay));
          continue;
        }
        throw error;
      }

      if (response.status === 204) return {};
      const text = await response.text();
      return text ? JSON.parse(text) : {};
    }
    throw lastError;
  }

  return {
    mode,
    async sync(lead, existing = {}) {
      const started = performance.now();
      if (mode === 'mock') {
        const hash = createHash('sha256').update(lead.email).digest('hex').slice(0, 12);
        await new Promise((resolve) => setTimeout(resolve, 35 + (parseInt(hash.slice(0, 2), 16) % 45)));
        return {
          hubspot_contact_id: 'hs_c_' + hash,
          hubspot_deal_id: 'hs_d_' + hash,
          hubspot_mode: mode,
          duration_ms: Math.round(performance.now() - started)
        };
      }

      const deadline = Date.now() + TOTAL_DEADLINE_MS;
      const names = lead.full_name.split(/\s+/);
      const firstname = names.shift();
      const lastname = names.join(' ');
      const createProperties = {
        email: lead.email,
        firstname,
        lastname,
        company: lead.company,
        jobtitle: lead.role
      };
      const patchProperties = {
        email: lead.email,
        firstname,
        company: lead.company,
        ...(lastname ? { lastname } : {}),
        ...(lead.role ? { jobtitle: lead.role } : {})
      };

      let contact;
      const existingContactId = existing.hubspot_mode === 'live' && existing.hubspot_contact_id;
      if (existingContactId) {
        try {
          contact = await api(
            '/crm/v3/objects/contacts/' + encodeURIComponent(existingContactId),
            'PATCH',
            { properties: patchProperties },
            deadline
          );
        } catch (error) {
          if (error.statusCode !== 404) throw error;
        }
      }

      if (!contact) {
        try {
          contact = await api('/crm/v3/objects/contacts', 'POST', { properties: createProperties }, deadline);
        } catch (error) {
          if (error.statusCode !== 409) throw error;
          const idMatch = error.hubspotMessage?.match(/Existing ID:\s*(\d+)/i);
          if (idMatch) {
            contact = await api(
              '/crm/v3/objects/contacts/' + encodeURIComponent(idMatch[1]),
              'PATCH',
              { properties: patchProperties },
              deadline
            );
          } else {
            try {
              contact = await api(
                '/crm/v3/objects/contacts/' + encodeURIComponent(lead.email) + '?idProperty=email',
                'PATCH',
                { properties: patchProperties },
                deadline
              );
            } catch (emailPatchErr) {
              if (emailPatchErr.statusCode !== 404) throw emailPatchErr;
              const found = await api(
                '/crm/v3/objects/contacts/search',
                'POST',
                {
                  filterGroups: [{ filters: [{ propertyName: 'email', operator: 'EQ', value: lead.email }] }],
                  limit: 1
                },
                deadline
              );
              if (!found.results?.length) {
                throw new Error('HubSpot contact conflict could not be resolved.');
              }
              contact = await api(
                '/crm/v3/objects/contacts/' + encodeURIComponent(found.results[0].id),
                'PATCH',
                { properties: patchProperties },
                deadline
              );
            }
          }
        }
      }

      const dealBaseProperties = {
        dealname: lead.company + ' — Inbound',
        description: 'ICP ' + lead.icp_score + '; ' + lead.segment + '; ' + lead.routing_owner
      };
      const dealCreateProperties = {
        ...dealBaseProperties,
        pipeline: env.HUBSPOT_DEAL_PIPELINE || 'default',
        dealstage: env.HUBSPOT_DEAL_STAGE || 'appointmentscheduled'
      };

      const reusableDealId = existing.hubspot_mode === 'live' && existing.hubspot_deal_id;
      let deal;
      try {
        if (reusableDealId) {
          try {
            deal = await api(
              '/crm/v3/objects/deals/' + encodeURIComponent(reusableDealId),
              'PATCH',
              { properties: dealBaseProperties },
              deadline
            );
          } catch (patchErr) {
            if (patchErr.statusCode !== 404) throw patchErr;
          }
        }
        if (!deal) {
          deal = await api(
            '/crm/v3/objects/deals',
            'POST',
            {
              properties: dealCreateProperties,
              associations: [
                {
                  to: { id: contact.id },
                  types: [{ associationCategory: 'HUBSPOT_DEFINED', associationTypeId: 3 }]
                }
              ]
            },
            deadline
          );
        }
      } catch (dealErr) {
        dealErr.partial = {
          hubspot_contact_id: contact.id,
          hubspot_mode: mode
        };
        throw dealErr;
      }

      return {
        hubspot_contact_id: contact.id,
        hubspot_deal_id: deal.id,
        hubspot_mode: mode,
        duration_ms: Math.round(performance.now() - started)
      };
    }
  };
}
