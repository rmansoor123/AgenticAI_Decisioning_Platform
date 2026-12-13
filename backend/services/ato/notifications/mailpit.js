// backend/services/ato/notifications/mailpit.js
/** Mailpit API client for cleanup and the integration test (plan ATO-3 rulings 17, 23). Loopback only: the catcher binds
 *  to 127.0.0.1, and any other host is refused. A run's messages carry the X-Tags tag runTagFor(runId); deleteRun deletes
 *  them by tag and falls back to searching the run's recipients when the tag finds nothing. deleteRun never throws: it
 *  reports { deleted, error } (code only). An empty id list never issues a request: Mailpit's DELETE /api/v1/messages
 *  with an empty body deletes the WHOLE mailbox. */
import { errorCode } from '../constants.js';
import { runTagFor } from './notifier.js';

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

export function createMailpitClient({ baseUrl = process.env.MAILPIT_API_URL || 'http://127.0.0.1:8025', fetchImpl = globalThis.fetch, timeoutMs = 5000 } = {}) {
  const root = new URL(baseUrl);
  if (!LOOPBACK.has(root.hostname)) throw Object.assign(new Error('Mailpit must be on loopback'), { code: 'mailpit_not_loopback' });
  async function call(path, { method = 'GET', body } = {}) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeoutMs);
    t.unref?.();
    try {
      const res = await fetchImpl(new URL(path, root), { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined, signal: ctrl.signal });
      if (!res.ok) throw Object.assign(new Error(`mailpit ${res.status}`), { code: `mailpit_http_${res.status}` });
      const text = await res.text();
      return text ? JSON.parse(text) : null;
    } finally {
      clearTimeout(t);
    }
  }
  async function search(query, limit = 500) {
    const out = await call(`/api/v1/search?query=${encodeURIComponent(query)}&limit=${limit}`);
    return Array.isArray(out?.messages) ? out.messages : [];
  }
  async function deleteIds(ids) {
    if (!Array.isArray(ids) || !ids.length) return 0;
    await call('/api/v1/messages', { method: 'DELETE', body: { IDs: ids } });
    return ids.length;
  }
  return {
    search,
    searchRun: (runId) => search(`tag:${runTagFor(runId)}`),
    getMessage: (id) => call(`/api/v1/message/${encodeURIComponent(id)}`),
    deleteIds,
    async deleteRun(runId, { recipients = [] } = {}) {
      try {
        let ids = (await search(`tag:${runTagFor(runId)}`)).map(m => m.ID).filter(Boolean);
        if (!ids.length) for (const r of recipients) ids.push(...(await search(`to:"${r}"`)).map(m => m.ID).filter(Boolean));
        ids = [...new Set(ids)];
        return { deleted: await deleteIds(ids), error: null };
      } catch (err) {
        return { deleted: 0, error: errorCode(err) };
      }
    }
  };
}
