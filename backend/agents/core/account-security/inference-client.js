// backend/agents/core/account-security/inference-client.js
/**
 * KServe v2 HTTP inference client for a Triton-served classifier (plan ATO-4 rulings 9-10). Domain-neutral. Never throws:
 * every failure is { ok: false, reason } with a code (bad_input | breaker_open | timeout | network | http_<status> |
 * bad_output), never a server message or body. Strict per-call timeout (AbortController, covering the body read too).
 * Circuit breaker: `failures` failures within `windowMs` open it; while open, calls are refused without a request; after
 * `cooldownMs` one probe is let through (half-open): success closes it, failure re-opens it.
 */
import { percentiles } from './stats.js';

const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const LATENCY_WINDOW = 1000;

export function createInferenceClient({ baseUrl, model, input = 'features', output = 'probabilities', positiveIndex = 1, timeoutMs = 25, failures = 5, windowMs = 60000, cooldownMs = 30000, fetchImpl = globalThis.fetch, now = Date.now }) {
  let url;
  try { url = new URL(String(baseUrl)); } catch { url = null; }
  if (!url || !['http:', 'https:'].includes(url.protocol)) throw new Error('inference client: baseUrl must be http(s)');
  if (!MODEL_RE.test(String(model))) throw new Error('inference client: invalid model name');
  const base = url.origin + url.pathname.replace(/\/+$/, '');
  const stats = { calls: 0, ok: 0, failed: 0, timeouts: 0, breakerOpens: 0, lastFailureCode: null };
  const latencies = [];
  let state = 'CLOSED';
  let openedAt = 0;
  let probing = false;
  let recent = [];
  let epoch = 0;   // bumped on every breaker transition; a completion from an older epoch cannot move the breaker

  const open = () => { state = 'OPEN'; epoch++; openedAt = now(); stats.breakerOpens++; };
  const fail = (reason, at) => {
    stats.failed++;
    stats.lastFailureCode = reason;
    if (reason === 'timeout') stats.timeouts++;
    if (at !== epoch) return { ok: false, reason };
    if (state === 'HALF_OPEN') { open(); return { ok: false, reason }; }
    const t = now();
    recent = [...recent.filter(x => t - x < windowMs), t];
    if (state === 'CLOSED' && recent.length >= failures) open();
    return { ok: false, reason };
  };
  const succeed = (probs, at) => { stats.ok++; if (at === epoch && state === 'HALF_OPEN') { state = 'CLOSED'; epoch++; recent = []; } return { ok: true, probs }; };
  /** One request bounded by one timer; `readBody` runs inside the same bound. */
  const timed = async (path, init, ms, readBody = false) => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), ms);
    timer.unref?.();
    try {
      const res = await fetchImpl(`${base}${path}`, { ...init, signal: ctrl.signal, redirect: 'error' });
      if (!readBody || !res.ok) { try { await res.body?.cancel?.(); } catch { /* ignore */ } return { res, body: undefined }; }
      try { return { res, body: await res.json() }; } catch (err) { if (err?.name === 'AbortError') throw err; return { res, body: undefined }; }
    } finally { clearTimeout(timer); }
  };

  async function infer(vectors) {
    const d = Array.isArray(vectors) && vectors.length && Array.isArray(vectors[0]) ? vectors[0].length : 0;
    if (!d || vectors.some(v => !Array.isArray(v) || v.length !== d || v.some(x => typeof x !== 'number' || !Number.isFinite(x)))) return { ok: false, reason: 'bad_input' };
    if (state === 'OPEN') {
      if (now() - openedAt < cooldownMs) return { ok: false, reason: 'breaker_open' };
      state = 'HALF_OPEN'; epoch++;
    }
    let isProbe = false;
    if (state === 'HALF_OPEN') { if (probing) return { ok: false, reason: 'breaker_open' }; probing = true; isProbe = true; }
    stats.calls++;
    const at = epoch;
    const t0 = now();
    try {
      let out;
      try {
        out = await timed(`/v2/models/${model}/infer`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ inputs: [{ name: input, shape: [vectors.length, d], datatype: 'FP32', data: vectors.flat() }], outputs: [{ name: output }] }) }, timeoutMs, true);
      } catch (err) {
        return fail(err?.name === 'AbortError' ? 'timeout' : 'network', at);
      }
      const { res, body } = out;
      if (!res.ok) return fail(`http_${Number(res.status) || 0}`, at);
      const tensor = Array.isArray(body?.outputs) ? body.outputs.find(o => o?.name === output) : null;
      const data = tensor?.data;
      if (!Array.isArray(data) || data.length !== vectors.length * 2) return fail('bad_output', at);
      const probs = vectors.map((_, i) => data[i * 2 + positiveIndex]);
      if (probs.some(p => typeof p !== 'number' || !Number.isFinite(p) || p < 0 || p > 1)) return fail('bad_output', at);
      latencies.push(now() - t0);
      if (latencies.length > LATENCY_WINDOW) latencies.shift();
      return succeed(probs, at);
    } finally {
      if (isProbe) probing = false;
    }
  }

  async function ready() {
    try { return (await timed(`/v2/models/${model}/ready`, { method: 'GET' }, Math.max(timeoutMs, 1000))).res.ok === true; } catch { return false; }
  }

  return { infer, ready, status: () => ({ state, ...stats, latencyMs: percentiles(latencies) }) };
}
