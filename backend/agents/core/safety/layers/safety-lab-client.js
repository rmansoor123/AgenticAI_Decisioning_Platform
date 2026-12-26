// backend/agents/core/safety/layers/safety-lab-client.js
/**
 * HTTP client for the native safety-lab service (constitutional classifier + NLI cross-encoder, plan b3; white-box
 * sentinel probes and attention, plan c1; steering reload and native generation, plan c2a).
 * Every failure throws SafetyLabError so callers can tell a deliberate condition (code no_model) or a
 * caller error (invalid_input) from an outage (unreachable, timeout, http_<status>, model_unavailable,
 * admission_refused, large_model_busy). A 422 keeps the lab's sub-code in `detail.code` (e.g. the white-box
 * refusal `added_token_in_data`).
 */
import { getCircuitBreaker } from '../../circuit-breaker.js';

export class SafetyLabError extends Error {
  constructor(message, { status = null, code = 'error', detail = null } = {}) {
    super(message);
    this.name = 'SafetyLabError';
    this.status = status;
    this.code = code;
    this.detail = detail;
  }
}

/** True when the lab reports that no classifier is trained/active (a no-op for callers, not degraded). */
export const isNoModel = (err) => err instanceof SafetyLabError && err.code === 'no_model';

/** Lab codes that mean the lab answered correctly and the fault is not the lab's: never trip the breaker. */
export const NON_FAILURE_CODES = new Set(['no_model', 'invalid_input']);
/** For page scores also its busy answer: one batch at a time is how the lab works. */
const PAGE_SCORE_NON_FAILURE_CODES = new Set([...NON_FAILURE_CODES, 'page_score_busy']);
/** Longer than the lab's own limit for a batch (180 s, checked between layers): a batch goes on when its caller hangs up. */
export const PAGE_SCORE_TIMEOUT_MS = 210000;

export function createSafetyLabClient({
  baseUrl = process.env.SAFETY_LAB_URL || 'http://localhost:8300',
  timeoutMs = 5000,
  nliTimeoutMs = 10000,
  // A warm sentinel forward pass is 50-400 ms (spec §5.2); a cold load after an idle unload takes seconds.
  whiteboxTimeoutMs = 10000,
  // native generation: up to 1024 new tokens on the local model
  nativeTimeoutMs = 120000,
  fetchImpl = (...args) => fetch(...args),
  adminToken = process.env.SAFETY_ADMIN_TOKEN || ''
} = {}) {
  const root = String(baseUrl).replace(/\/+$/, '');

  async function request(method, path, body, ms, headers = {}) {
    let resp;
    try {
      resp = await fetchImpl(`${root}${path}`, {
        method,
        headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(ms)
      });
    } catch (err) {
      const timeout = err?.name === 'TimeoutError' || err?.name === 'AbortError';
      throw new SafetyLabError(`safety-lab ${path} ${timeout ? 'timed out' : `unreachable: ${String(err?.message ?? err).split(root).join('<lab>')}`}`, { code: timeout ? 'timeout' : 'unreachable' });
    }
    let json = null;
    let bodyErr = null;
    try { json = await resp.json(); } catch (err) { bodyErr = err; }
    const aborted = bodyErr?.name === 'TimeoutError' || bodyErr?.name === 'AbortError';
    if (resp.ok && bodyErr) {
      // A 2xx whose body cannot be read is never a success: surface it, do not return null.
      throw new SafetyLabError(`safety-lab ${path} ${aborted ? 'timed out reading the response' : 'returned an unparseable body'}`,
        { status: resp.status, code: aborted ? 'timeout' : 'invalid_response' });
    }
    if (!resp.ok) {
      const detail = json?.detail && typeof json.detail === 'object' && !Array.isArray(json.detail) ? json.detail : null;
      const code = typeof detail?.error === 'string' ? detail.error : `http_${resp.status}`;
      throw new SafetyLabError(`safety-lab ${path} returned ${resp.status} (${code})`, { status: resp.status, code, detail });
    }
    return json;
  }

  return {
    baseUrl: root,
    classify: ({ text, labels }) => request('POST', '/classify', { text, labels }, timeoutMs),
    nliClassify: ({ premise, hypothesis }) => request('POST', '/nli/classify', { premise, hypothesis }, nliTimeoutMs),
    nliClassifyBatch: async (pairs) => (await request('POST', '/nli/classify/batch', { pairs }, nliTimeoutMs))?.results,
    health: ({ timeoutMs: ms = 3000 } = {}) => request('GET', '/health', undefined, ms),
    reloadClassifier: () => request('POST', '/classifier/reload', {}, 60000, adminToken ? { 'X-Safety-Admin-Token': adminToken } : {}),
    whiteboxScore: ({ text, labels }) => request('POST', '/whitebox/score', { text, labels }, whiteboxTimeoutMs),
    whiteboxInspect: ({ text }) => request('POST', '/whitebox/inspect', { text }, 60000, adminToken ? { 'X-Safety-Admin-Token': adminToken } : {}),
    reloadSteering: () => request('POST', '/steering/reload', {}, 120000, adminToken ? { 'X-Safety-Admin-Token': adminToken } : {}),
    reloadWhitebox: () => request('POST', '/whitebox/reload', {}, 120000, adminToken ? { 'X-Safety-Admin-Token': adminToken } : {}),
    reloadSae: () => request('POST', '/sae/reload', {}, 120000, adminToken ? { 'X-Safety-Admin-Token': adminToken } : {}),
    saeFeatures: ({ q, offset, limit } = {}) => {
      const params = new URLSearchParams();
      for (const [k, v] of Object.entries({ q, offset, limit })) if (v !== undefined && v !== null && v !== '') params.set(k, String(v));
      const query = params.toString();
      return request('GET', `/sae/features${query ? `?${query}` : ''}`, undefined, 10000);
    },
    saeFeature: (id) => request('GET', `/sae/features/${encodeURIComponent(id)}`, undefined, 10000),
    nativeGenerate: (body) => request('POST', '/native/generate', body, nativeTimeoutMs),
    /** Plan K5: scores web shop pages, [{ id, text }]. A batch takes seconds to minutes. */
    pageScore: (pages, { timeoutMs: ms = PAGE_SCORE_TIMEOUT_MS } = {}) => request('POST', '/kya/page-score', { pages }, ms),
    admissionCheck: (sizeBytes) => request('POST', '/admission/check', { sizeBytes }, 3000)
  };
}

const NLI_LABELS = ['supported', 'contradicted', 'unsupported'];
const validNli = (r) => r && NLI_LABELS.includes(r.label) && Number.isFinite(r.confidence);

/** Runs a lab call behind its breaker. Codes in `neutral` mean that the lab answered: they are thrown, but count as no failure. */
const guardedBy = (breaker, name, neutral) => async (fn) => {
  if (!breaker.canExecute()) throw new SafetyLabError(`${name} circuit open`, { code: 'circuit_open' });
  try {
    const out = await fn();
    breaker.recordSuccess();
    return out;
  } catch (err) {
    if (err instanceof SafetyLabError && neutral.has(err.code)) breaker.recordSuccess();
    else breaker.recordFailure();
    throw err;
  }
};

/** Page scores behind their own breaker: a page batch that fails never stops the safety checks that share the lab. */
export function createPageScoreClient({ labClient, breaker = getCircuitBreaker('kya:page-score') }) {
  const guarded = guardedBy(breaker, 'page score', PAGE_SCORE_NON_FAILURE_CODES);
  return { pageScore: (pages, opts) => guarded(() => labClient.pageScore(pages, opts)) };
}

/** The `nli` dependency of ClaimVerifier. Breaker `safety:nli` fails fast while the lab is down; any throw
 *  makes the verifier fall back to gpt-4o-mini for that claim. Outages, admission refusals and unloadable
 *  models count as breaker failures; a 422 invalid_input (caller error) and no_model do not (the lab
 *  answered, so they are recorded as neutral successes) but are still thrown to the caller. */
export function createNliClient({ labClient, breaker = getCircuitBreaker('safety:nli') }) {
  const guarded = guardedBy(breaker, 'nli', NON_FAILURE_CODES);
  return {
    async classify({ premise, hypothesis }) {
      const r = await guarded(() => labClient.nliClassify({ premise, hypothesis }));
      if (!validNli(r)) throw new SafetyLabError('nli returned an invalid result', { code: 'invalid_response' });
      return { label: r.label, confidence: r.confidence };
    },
    async classifyBatch(pairs) {
      const rs = await guarded(() => labClient.nliClassifyBatch(pairs));
      if (!Array.isArray(rs) || rs.length !== pairs.length || !rs.every(validNli)) {
        throw new SafetyLabError('nli batch returned an invalid result', { code: 'invalid_response' });
      }
      return rs.map(r => ({ label: r.label, confidence: r.confidence }));
    }
  };
}
