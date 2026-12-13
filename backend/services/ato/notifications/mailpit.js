// backend/services/ato/notifications/mailpit.js
/** Mailpit API client for cleanup and the integration test (plan ATO-3 rulings 17, 23). Loopback only: the catcher binds
 *  to 127.0.0.1, and any other host is refused. A run's messages carry the X-Tags tag runTagFor(runId); deleteRun deletes
 *  them by tag and falls back to searching the run's recipients when the tag finds nothing. deleteRun never throws: it
 *  reports { deleted, error } (code only). An empty id list never issues a request: Mailpit's DELETE /api/v1/messages
 *  with an empty body deletes the WHOLE mailbox. */
import { errorCode } from '../constants.js';
import { runTagFor } from './notifier.js';
import { isAllowedRecipient } from './recipients.js';

const PAGE = 500;
const MAX_PAGES = 20;
const MAX_RECIPIENTS = 200;
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

export function createMailpitClient({ baseUrl = process.env.MAILPIT_API_URL || 'http://127.0.0.1:8025', fetchImpl = globalThis.fetch, timeoutMs = 5000 } = {}) {
  const root = new URL(baseUrl);
  if (!LOOPBACK.has(root.hostname)) throw Object.assign(new Error('Mailpit must be on loopback'), { code: 'mailpit_not_loopback' });
  async function call(path, { method = 'GET', body } = {}) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeoutMs);
    t.unref?.();
    try {
      const res = await fetchImpl(new URL(path, root), { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined, signal: ctrl.signal, redirect: 'error' });
      if (!res.ok) throw Object.assign(new Error(`mailpit ${res.status}`), { code: `mailpit_http_${res.status}` });
      const text = await res.text();
      // Mailpit answers DELETE /api/v1/messages with a text/plain "ok" body; only JSON answers are parsed
      const type = res.headers?.get?.('content-type') || 'application/json';
      return text && type.includes('json') ? JSON.parse(text) : null;
    } finally {
      clearTimeout(t);
    }
  }
  // Pages through the hits (start/limit). `truncated` is true when the page cap was reached with a full last page.
  async function searchPaged(query) {
    const out = [];
    for (let page = 0; page < MAX_PAGES; page++) {
      const res = await call(`/api/v1/search?query=${encodeURIComponent(query)}&start=${page * PAGE}&limit=${PAGE}`);
      const msgs = Array.isArray(res?.messages) ? res.messages : [];
      out.push(...msgs);
      if (msgs.length < PAGE) return { messages: out, truncated: false };
    }
    return { messages: out, truncated: true };
  }
  const search = async (query) => (await searchPaged(query)).messages;
  async function deleteIds(ids) {
    const clean = Array.isArray(ids) ? ids.filter(i => typeof i === 'string' && i) : [];
    if (!clean.length) return 0;
    await call('/api/v1/messages', { method: 'DELETE', body: { IDs: clean } });
    return clean.length;
  }
  return {
    search,
    searchRun: (runId) => search(`tag:${runTagFor(runId)}`),
    getMessage: (id) => call(`/api/v1/message/${encodeURIComponent(id)}`),
    deleteIds,
    async deleteRun(runId, { recipients = [] } = {}) {
      try {
        const tag = runTagFor(runId);
        const byTag = await searchPaged(`tag:${tag}`);
        let truncated = byTag.truncated;
        let ids = byTag.messages.map(m => m.ID).filter(Boolean);
        if (!ids.length) {
          // Fallback: only validated synthetic recipients; a hit must be addressed to exactly that recipient and carry
          // no other run's tag (untagged or this run's tag only).
          const valid = [...new Set((Array.isArray(recipients) ? recipients : []).filter(r => typeof r === 'string').map(r => r.trim()).filter(isAllowedRecipient).map(r => r.toLowerCase()))].slice(0, MAX_RECIPIENTS);
          for (const r of valid) {
            const found = await searchPaged(`to:"${r}"`);
            truncated = truncated || found.truncated;
            for (const m of found.messages) {
              const to = (Array.isArray(m?.To) ? m.To : []).map(t => String(t?.Address || '').toLowerCase());
              const tags = Array.isArray(m?.Tags) ? m.Tags.map(String) : [];
              if (m?.ID && to.includes(r) && !tags.some(t => t.startsWith('ato-run-') && t !== tag)) ids.push(m.ID);
            }
          }
        }
        ids = [...new Set(ids)];
        return { deleted: await deleteIds(ids), error: truncated ? 'mailpit_truncated' : null };
      } catch (err) {
        return { deleted: 0, error: errorCode(err) };
      }
    }
  };
}
