// backend/services/seller-risk/verification/http.js — the one way out to a verification provider (seller verification Task 1): fixed
// hosts, a time limit over the whole call, a size limit, no redirects. An error is a code and nothing else: an answer, an address or
// the message of a failed fetch can carry a name, a reference or a key. There is no default fetch, so no test can reach the network.
export const HOSTS = Object.freeze(['https://api.stripe.com', 'https://sandbox.plaid.com', 'https://production.plaid.com']);
const MAX_BYTES = 1024 * 1024;

export const coded = (code) => Object.assign(new Error(code), { code });
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Asking again cannot help after these. */
const FINAL = ['not_found', 'request_refused', 'reference_invalid', 'reference_expired', 'token_expired', 'item_gone'];
export const canRetry = (code) => !FINAL.includes(code);

function codeOfStatus(status) {
  if (status === 401 || status === 403) return 'key_refused';
  if (status === 404) return 'not_found';
  if (status === 429) return 'rate_limited';
  return status >= 500 || status === 408 || status === 409 ? 'unavailable' : 'request_refused';
}

async function readLimited(response, maxBytes) {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const parts = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(parts).toString('utf8');
    size += value.byteLength;
    if (size > maxBytes) { reader.cancel().catch(() => {}); throw coded('answer_too_large'); }
    parts.push(value);
  }
}

function readJson(text) {
  try { const value = JSON.parse(text); return isObject(value) ? value : null; } catch { return null; }
}

/**
 * @param {object} options host: one of HOSTS; refusals: { <error code of the provider>: <our code> }, refusalOf: finds the code of the
 *   provider in the body of a refusal. With it, a refusal without such a code is not the provider's (a proxy, say) and is unavailable.
 * @returns {(request: { method: string, path: string, headers?: object, body?: string, until?: number }) => Promise<object>} until: when it
 *   has to be over (performance.now()), if that is sooner than timeoutMs; the JSON object of a 2xx
 *   answer; otherwise rejects with an error that has a code only
 */
export function createCaller({ host, fetch, timeoutMs = 10_000, maxBytes = MAX_BYTES, refusals = {}, refusalOf = null }) {
  if (!HOSTS.includes(host)) throw coded('host_not_allowed');
  if (typeof fetch !== 'function') throw coded('fetch_missing');

  async function run(url, init) {
    const response = await fetch(url, init).catch(() => { throw coded('unavailable'); });
    if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) throw coded('redirect_refused');
    const body = readJson(await readLimited(response, maxBytes));
    if (response.ok) { if (body === null) throw coded('unavailable'); return body; }
    const theirs = body === null ? null : refusalOf?.(body), code = codeOfStatus(response.status);
    if (typeof theirs === 'string') throw coded(Object.hasOwn(refusals, theirs) ? refusals[theirs] : code);
    throw coded(refusalOf !== null && (code === 'request_refused' || code === 'not_found') ? 'unavailable' : code);
  }

  return async function call({ method, path, headers = {}, body, until = Infinity }) {
    const url = typeof path === 'string' && /^\/[^/\\]/.test(path) ? new URL(path, host) : null;
    if (url?.origin !== host) throw coded('host_not_allowed');
    const limit = Math.min(timeoutMs, until - performance.now());
    if (limit <= 0) throw coded('timeout');
    const controller = new AbortController();
    let timer;
    const late = new Promise((_, reject) => { timer = setTimeout(() => { reject(coded('timeout')); controller.abort(); }, limit); });
    try {
      return await Promise.race([run(url.href, { method, headers, body, redirect: 'manual', signal: controller.signal }), late]);
    } catch (error) {
      throw coded(typeof error?.code === 'string' && /^[a-z_]{3,40}$/.test(error.code) ? error.code : 'unavailable');
    } finally { clearTimeout(timer); }
  };
}
