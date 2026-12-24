// backend/services/kya/status-view.js — the open /api/kya/status whitelist (plan K1 R12, ruling 22): only these keys, each of
// a declared kind, reach the open route; anything a status() grows later is dropped. KYA's own copy of the payments helper
// shape (Payments code is never imported, ruling 2). The hash key id is deliberately absent (admin side only).
import { CODE_RE, TS_RE, safeErrorCode } from './constants.js';

const KIND = {
  bool: (v) => typeof v === 'boolean',
  count: (v) => Number.isFinite(v),
  code: (v) => typeof v === 'string' && CODE_RE.test(v),
  ts: (v) => typeof v === 'string' && TS_RE.test(v),
  counts: (v) => v && typeof v === 'object' && !Array.isArray(v),
  latency: (v) => v && typeof v === 'object' && !Array.isArray(v)
};
function pick(kind, v) {
  if (v === null) return null;
  if (!KIND[kind](v)) return undefined;
  if (kind === 'counts') return Object.fromEntries(Object.entries(v).filter(([k, n]) => /^[a-z][a-z0-9_]{0,47}$/.test(k) && Number.isFinite(n)));
  if (kind === 'latency') return Object.fromEntries(['p50', 'p95', 'samples'].filter(k => k in v).map(k => [k, Number.isFinite(v[k]) ? v[k] : null]));
  return v;
}
export function whitelist(obj, keys) {
  const out = {};
  for (const [k, kind] of Object.entries(keys)) { if (!Object.hasOwn(obj ?? {}, k)) continue; const v = pick(kind, obj[k]); if (v !== undefined) out[k] = v; }
  return out;
}
export function componentStatus(base, live, keys) {
  const out = { ...(base || { enabled: false, reason: 'not_started' }) };
  if (live) { try { Object.assign(out, live.status()); } catch (err) { out.statusError = safeErrorCode(err); } }
  return whitelist(out, keys);
}
// statusError is in every list: a component whose status() throws says so instead of showing nothing (componentStatus).
export const CORE_STATUS_KEYS = Object.freeze({ enabled: 'bool', reason: 'code', statusError: 'code' });
/** componentStatus(runtime.ingressStatus, { status: ingressStatus }, INGRESS_STATUS_KEYS): bodyRefused comes from ingress.js. */
export const INGRESS_STATUS_KEYS = Object.freeze({ enabled: 'bool', reason: 'code', statusError: 'code', bodyRefused: 'count' });
export const VERIFIER_STATUS_KEYS = Object.freeze({
  handled: 'count', verified: 'count', unverified: 'count', invalid: 'count', rateLimited: 'count', logFailed: 'count', lastFailureCode: 'code', codes: 'counts', verifyMs: 'latency', statusError: 'code'
});
export const NONCE_STATUS_KEYS = Object.freeze({ backend: 'code', available: 'bool', claimed: 'count', seen: 'count', unavailable: 'count', lastFailureCode: 'code', statusError: 'code' });
export const RATE_STATUS_KEYS = Object.freeze({ redis: 'count', memory: 'count', limited: 'count', redisFailures: 'count', memoryKeys: 'count', statusError: 'code' });
export const PUBLISHER_STATUS_KEYS = Object.freeze({ published: 'count', failed: 'count', skipped: 'count', dropped: 'count', lastFailureCode: 'code', statusError: 'code' });
export const MONITOR_STATUS_KEYS = Object.freeze({
  enabled: 'bool', reason: 'code', statusError: 'code', consumerReady: 'bool', received: 'count', requestEvents: 'count', registryEvents: 'count',
  matched: 'count', unmatched: 'count', rejected: 'count', failed: 'count', rejectedBy: 'counts', byType: 'counts', lastEventAt: 'ts', lastFailureCode: 'code'
});
/** Real status() keys withheld from the open route on purpose (a test pins whitelist + withheld = every real key). */
export const CORE_STATUS_WITHHELD = Object.freeze(['keyId']);
