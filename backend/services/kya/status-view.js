// backend/services/kya/status-view.js — the open /api/kya/status whitelist (plan K1 R12, ruling 22): only these keys, each of
// a declared kind, reach the open route; anything a status() grows later is dropped. KYA's own copy of the payments helper
// shape (Payments code is never imported, ruling 2). Reasons and failure codes are cut to KYA's own (public-codes.js). The hash key id is deliberately absent (admin side only).
import { CODE_RE, TS_RE, safeErrorCode } from './constants.js';
import { publicCode, publicReason } from './public-codes.js';

const KIND = {
  bool: (v) => typeof v === 'boolean',
  count: (v) => Number.isFinite(v),
  code: (v) => typeof v === 'string' && CODE_RE.test(v),
  reason: (v) => typeof v === 'string',
  failure: (v) => typeof v === 'string',
  ts: (v) => typeof v === 'string' && TS_RE.test(v),
  counts: (v) => v && typeof v === 'object' && !Array.isArray(v),
  latency: (v) => v && typeof v === 'object' && !Array.isArray(v)
};
/** A kind that is itself a list of keys: a part within a part. */
function pick(kind, v) {
  if (v === null) return null;
  if (typeof kind === 'object') return KIND.counts(v) ? whitelist(v, kind) : undefined;
  if (!KIND[kind](v)) return undefined;
  if (kind === 'reason') return publicReason(v);
  if (kind === 'failure') return publicCode(v);
  if (kind === 'counts') return Object.fromEntries(Object.entries(v).filter(([k, n]) => /^[a-z][a-z0-9_]{0,47}$/.test(k) && Number.isFinite(n)));
  if (kind === 'latency') return Object.fromEntries(['p50', 'p95', 'samples'].filter(k => k in v).map(k => [k, Number.isFinite(v[k]) ? v[k] : null]));
  return v;
}
export function whitelist(obj, keys) {
  const out = {};
  for (const [k, kind] of Object.entries(keys)) { if (!Object.hasOwn(obj ?? {}, k)) continue; const v = pick(kind, obj[k]); if (v !== undefined) out[k] = v; }
  return out;
}
/** `onError` gets what a failing status() threw: the answer only says that it failed. */
export function componentStatus(base, live, keys, onError = () => {}) {
  const out = { ...(base || { enabled: false, reason: 'not_started' }) };
  if (live) { try { Object.assign(out, live.status()); } catch (err) { out.statusError = safeErrorCode(err); onError(err); } }
  return whitelist(out, keys);
}
// statusError is in every list: a component whose status() throws says so instead of showing nothing (componentStatus).
export const CORE_STATUS_KEYS = Object.freeze({ enabled: 'bool', reason: 'reason', statusError: 'failure' });
/** componentStatus(runtime.ingressStatus, { status: ingressStatus }, INGRESS_STATUS_KEYS): bodyRefused comes from ingress.js. */
export const INGRESS_STATUS_KEYS = Object.freeze({ enabled: 'bool', reason: 'reason', statusError: 'failure', bodyRefused: 'count' });
export const VERIFIER_STATUS_KEYS = Object.freeze({
  handled: 'count', verified: 'count', unverified: 'count', invalid: 'count', rateLimited: 'count', logFailed: 'count', lastFailureCode: 'failure', codes: 'counts', verifyMs: 'latency', simRunTags: 'bool', statusError: 'failure'
});
export const NONCE_STATUS_KEYS = Object.freeze({ backend: 'code', available: 'bool', claimed: 'count', seen: 'count', unavailable: 'count', lastFailureCode: 'failure', statusError: 'failure' });
export const RATE_STATUS_KEYS = Object.freeze({ redis: 'count', memory: 'count', limited: 'count', redisFailures: 'count', memoryKeys: 'count', statusError: 'failure' });
export const PUBLISHER_STATUS_KEYS = Object.freeze({ published: 'count', failed: 'count', skipped: 'count', dropped: 'count', lastFailureCode: 'failure', statusError: 'failure' });
export const MONITOR_STATUS_KEYS = Object.freeze({
  enabled: 'bool', reason: 'reason', statusError: 'failure', consumerReady: 'bool', received: 'count', requestEvents: 'count', registryEvents: 'count',
  matched: 'count', unmatched: 'count', rejected: 'count', failed: 'count', rejectedBy: 'counts', byType: 'counts', lastEventAt: 'ts', lastFailureCode: 'failure'
});
export const VERIFICATION_STATUS_KEYS = Object.freeze({
  enabled: 'bool', reason: 'reason', statusError: 'failure', written: 'count', exists: 'count', rowMissing: 'count', notCheckout: 'count', failed: 'count', lastFailureCode: 'failure',
  sweeps: 'count', swept: 'count', sweepTruncated: 'count', riskEvents: 'count', riskEventsCapped: 'count', riskEventsFailed: 'count', observersFailed: 'count', pending: 'count', actionWritePending: 'count'
});
export const SETTLEMENT_STATUS_KEYS = Object.freeze({
  statusError: 'failure', received: 'count', notAgent: 'count', unknown: 'count', mismatch: 'count', invalid: 'count', noReservation: 'count', settled: 'count', released: 'count',
  unchanged: 'count', conflict: 'count', notFound: 'count', failed: 'count', lastFailureCode: 'failure',
  retried: 'count', retryDropped: 'count', reconciled: 'count', sweepTruncated: 'count', retryPending: 'count', issuerReady: 'bool'
});
/** Plan K5 Task 5. `state`: what the safety lab said last; `never_seen`: no answer yet; `failing`: it answers, but the last batch failed. `failed`: pages it could not score; `dropped`: pages the full queue let go. */
const STEER_KEYS = Object.freeze({
  version: 'code', modelId: 'code', state: 'code', queued: 'count', scored: 'count', flagged: 'count', failed: 'count', dropped: 'count',
  lastBatch: Object.freeze({ at: 'ts', pages: 'count', windows: 'count', ms: 'count' }), lastFailureCode: 'failure'
});
/** Checkouts assessed again: `scored` with all results, `waited` without; `raised`: now at the review level, before not. */
const LATER_KEYS = Object.freeze({ waiting: 'count', scored: 'count', waited: 'count', raised: 'count', expired: 'count', dropped: 'count', truncated: 'count', failed: 'count', lastFailureCode: 'failure' });
/** `enabled` and `reason` are the verification's: without it nothing is assessed. `degraded`: assessments that could not read,
 *  find or scan everything; `unavailable`: scans that no layer answered; `incomplete`: pages whose last scan missed a layer, so
 *  its result was not stored. */
export const HIJACK_STATUS_KEYS = Object.freeze({
  enabled: 'bool', reason: 'reason', statusError: 'failure', assessed: 'count', degraded: 'count', notFullyChecked: 'count', pagesUnknown: 'count',
  scanned: 'count', reused: 'count', unavailable: 'count', incomplete: 'count', storeFailed: 'count', lastFailureCode: 'failure', steer: STEER_KEYS, later: LATER_KEYS
});
/** Plan K3. `available`: a checkout would get numbers now; if not, `unavailableReason`. `lateEvents`: events more than a minute old when they came; if it keeps
 *  growing while the stream catches up, a partition lags or a producer's clock is behind. `ok`, `partial`, `unavailable`: what the observed checkouts were answered. `modelRowsFailed`:
 *  rows that stay without the model's part because it could not be written. */
export const INTELLIGENCE_STATUS_KEYS = Object.freeze({
  enabled: 'bool', reason: 'reason', statusError: 'failure', available: 'bool', unavailableReason: 'reason', observed: 'count', ok: 'count', partial: 'count', unavailable: 'count', repeated: 'count', timeouts: 'count',
  overloaded: 'count', lateRows: 'count', lateEvents: 'count', failed: 'count', modelRowsFailed: 'count', pending: 'count', codes: 'counts', lastFailureCode: 'failure', observeMs: 'latency'
});
export const REPUTATION_STATUS_KEYS = Object.freeze({
  statusError: 'failure', recorded: 'count', known: 'count', recomputed: 'count', recommended: 'count', heldBack: 'count', ticks: 'count', truncated: 'count', failed: 'count', due: 'count', lastFailureCode: 'failure'
});
/** `active`: farms open now; `members`: principals whose next checkout would carry one; `found`, `structureOnly`: of the last tick; `foundLate`: farms whose evidence
 *  was older than a day when they were first found (stored as stale, not charged); `truncated`: reads of one operator that were
 *  incomplete; `operatorsLeft`: operators the last tick had no time for (the next goes on with them); `operatorListCut`: lists of operators that were longer than one tick takes; `graphTruncated`: ticks with
 *  more rows than the graph gets; `graphSkipped`: ticks whose rows were not written because the write before was still open. Farms are found
 *  without the graph too; `graphReason`: why there is none, `graphAvailable`: its last write worked. */
export const FARM_STATUS_KEYS = Object.freeze({
  statusError: 'failure', ticks: 'count', lastTickAt: 'ts', active: 'count', members: 'count', found: 'count', structureOnly: 'count', opened: 'count', updated: 'count', closed: 'count', foundLate: 'count', truncated: 'count', operatorsLeft: 'count', operatorListCut: 'count',
  riskEvents: 'count', riskEventsCapped: 'count', failed: 'count', lastFailureCode: 'failure', graphEnabled: 'bool', graphReason: 'reason', graphAvailable: 'bool', graphFailed: 'count', graphSkipped: 'count', graphTruncated: 'count', graphFailureCode: 'failure'
});
/** `scored`, `unavailable`: checkouts with and without a score; `codes`: why without; `abandoned`: requests that did not end; `breaker`: open while the model server is left alone after
 *  repeated failures. `enabled` false: no model is used, `reason` says why, and the rows have no score. */
export const MODEL_STATUS_KEYS = Object.freeze({
  statusError: 'failure', enabled: 'bool', reason: 'reason', version: 'code', scored: 'count', unavailable: 'count', abandoned: 'count', codes: 'counts', lastFailureCode: 'failure', breaker: 'code', scoreMs: 'latency'
});
/** Plan K4. `proposed`, `refreshed`: cases made, and proposals that followed new evidence; `adopted`: postings that had landed and that the sweep entered;
 *  `attention`: flags set; `reserveNegative`: operators whose reserve the last sweep found below zero. */
export const LIABILITY_STATUS_KEYS = Object.freeze({
  enabled: 'bool', reason: 'reason', statusError: 'failure', proposed: 'count', refreshed: 'count', confirmed: 'count', recovered: 'count', reversed: 'count', reopened: 'count', adopted: 'count', attention: 'count',
  riskEventsFailed: 'count', riskEventsCapped: 'count', reserveNegative: 'count', sweeps: 'count', sweepFailed: 'count', lastFailureCode: 'failure'
});
/** The detector, its page scanner, the page classifier and the later assessments as one component, or null without the first two. */
export function hijackStatus({ hijack = null, scanner = null, steer = null, verification = null } = {}) {
  if (!hijack && !scanner) return null;
  return {
    status() {
      const h = hijack?.status() ?? {}; const s = scanner?.status() ?? {};
      return {
        ...s, incomplete: scanner?.waiting?.size, ...h, lastFailureCode: h.lastFailureCode ?? s.lastFailureCode ?? null,
        ...(steer ? { steer: steer.status() } : {}), ...(verification?.later ? { later: verification.later.status() } : {})
      };
    }
  };
}
/** Real status() keys withheld from the open route on purpose (a test pins whitelist + withheld = every real key). */
export const CORE_STATUS_WITHHELD = Object.freeze(['keyId']);
