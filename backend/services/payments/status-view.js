// backend/services/payments/status-view.js — the open /status whitelist (ruling 17): only these keys, each of a declared
// kind, reach the open route; anything a status() grows later is dropped. One copy for every payments route (ATO's helper
// is module-private and ATO code is frozen). keyId is deliberately NOT here: the hash key id never leaves the admin side.
import { CODE_RE, TS_RE } from './constants.js';

const KIND = {
  bool: (v) => typeof v === 'boolean',
  count: (v) => Number.isFinite(v),
  code: (v) => typeof v === 'string' && CODE_RE.test(v),
  ts: (v) => typeof v === 'string' && TS_RE.test(v),
  counts: (v) => v && typeof v === 'object' && !Array.isArray(v),
  latency: (v) => v && typeof v === 'object' && !Array.isArray(v)
};
export const INGESTION_STATUS_KEYS = Object.freeze({
  enabled: 'bool', reason: 'code', statusError: 'code', checkoutTopic: 'code', issuerTopic: 'code', groupId: 'code',
  consuming: 'bool', consumerReady: 'bool', pollBackoffMs: 'count', lastPollErrorCode: 'code',
  received: 'count', ingested: 'count', issuerIngested: 'count', issuerPending: 'count', duplicates: 'count', rejected: 'count', failed: 'count', retried: 'count',
  riskEvents: 'count', riskEventsCapped: 'count', riskEventsFailed: 'count', linkageUnavailable: 'count', issuerMismatchDropped: 'count',
  preventionTimeouts: 'count', preventionFailed: 'count',
  linkageChecked: 'count', linkageLinked: 'count', linkageFailures: 'count', linkageLastFailureCode: 'code',
  rejectedBy: 'counts', lastEventTs: 'ts', lastIngestedAt: 'ts', lastFailureCode: 'code', latencyMs: 'latency'
});
/** Real status() keys withheld from the open route on purpose (a test pins whitelist + withheld = every real key). */
export const INGESTION_STATUS_WITHHELD = Object.freeze(['keyId']);

function pick(kind, v) {
  if (v === null) return null;
  if (!KIND[kind](v)) return undefined;
  if (kind === 'counts') return Object.fromEntries(Object.entries(v).filter(([k, n]) => CODE_RE.test(k) && Number.isFinite(n)));
  if (kind === 'latency') return Object.fromEntries(['p50', 'p95', 'samples'].filter(k => k in v).map(k => [k, Number.isFinite(v[k]) ? v[k] : null]));
  return v;
}
export function whitelist(obj, keys) {
  const out = {};
  for (const [k, kind] of Object.entries(keys)) { if (!(k in obj)) continue; const v = pick(kind, obj[k]); if (v !== undefined) out[k] = v; }
  return out;
}
export function componentStatus(base, live, keys) {
  const out = { ...(base || { enabled: false, reason: 'not_started' }) };
  if (live) {
    try { Object.assign(out, live.status()); } catch (err) { out.statusError = String(err?.code || 'error').replace(/[^A-Za-z0-9_:.-]/g, '_').slice(0, 64); }
  }
  return whitelist(out, keys);
}
