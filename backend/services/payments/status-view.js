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
  agentTrustUnavailable: 'count', agentTrustTimeouts: 'count', agentTrustGuardOpen: 'bool',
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

/** Plan P2 ruling 21: the prevention component (executor + pipeline + breaker counters; codes and counts only). */
export const PREVENTION_STATUS_KEYS = Object.freeze({
  enabled: 'bool', reason: 'code', statusError: 'code', killSwitch: 'bool',
  decided: 'count', wouldHave: 'count', flagged: 'count', reviewQueued: 'count', executed: 'count', deduped: 'count', policyOff: 'count',
  failed: 'count', lastFailureCode: 'code', holdsPlaced: 'count', holdsExisting: 'count', holdFailed: 'count', heldMatches: 'count',
  liabilitySettled: 'count', liabilityConflicts: 'count', auditFailed: 'count', rollupPending: 'count', queueDepth: 'count',
  checkouts: 'count', issuers: 'count', reviewsQueued: 'count', agentStored: 'count', agentRaised: 'count', agentFailed: 'count',
  skippedBreaker: 'count', skippedQueueFull: 'count', issuersSkipped: 'count', breakerTrips: 'count', breakerState: 'code', consecutiveFailures: 'count',
  // final fix: the hand-off (I1: step latency, passes in flight, background failures), M3 and the settle sweep (M6)
  stepLatencyMs: 'latency', inFlight: 'count', passFailed: 'count', agentRowMissing: 'count',
  sweeps: 'count', settleSwept: 'count', sweepSkipped: 'count', sweepFailed: 'count',
  // P4 final review M5: intelligence steps (boost / model blend) that threw and fell back to the deterministic band
  intelligenceFailed: 'count'
});
/** prevention.status().review is served through its own whitelist (REVIEW_STATUS_KEYS), never nested. */
export const PREVENTION_STATUS_WITHHELD = Object.freeze(['review']);
/** The grey-zone reviewer: counts, codes, spend counters and its caps (numeric operational data). */
export const REVIEW_STATUS_KEYS = Object.freeze({
  enabled: 'bool', reason: 'code', statusError: 'code', queued: 'count', inFlight: 'count', done: 'count', escalated: 'count', skipped: 'count', skippedBy: 'counts',
  reservedUsd: 'count', chargedUsd: 'count', hourlyUsed: 'count', runsTracked: 'count', caps: 'counts'
});

/** Plan P3 Task 10: the disputes component (consumer + service + ledger + losses + ATO mirror; counts, codes, instants). */
export const DISPUTES_STATUS_KEYS = Object.freeze({
  enabled: 'bool', reason: 'code', statusError: 'code', consuming: 'bool', consumerReady: 'bool', pollBackoffMs: 'count', lastPollErrorCode: 'code',
  eventsReceived: 'count', eventsRejected: 'count', eventsRejectedBy: 'counts', eventsFailed: 'count', lastEventAt: 'ts',
  received: 'count', opened: 'count', intakeReceived: 'count', duplicates: 'count', rejected: 'count', rejectedBy: 'counts', relinked: 'count',
  assembled: 'count', assembleFailed: 'count', escalated: 'count', deadlineMissed: 'count', decided: 'count', awaitingIssuer: 'count', submitted: 'count',
  won: 'count', lost: 'count', accepted: 'count', postingsPosted: 'count', postingsRefused: 'count', postingsImbalanced: 'count', attention: 'count',
  lossesRecorded: 'count', riskEvents: 'count', riskEventsCapped: 'count', labels: 'count', followUpFailed: 'count',
  sweeps: 'count', sweepFailed: 'count', sweepTruncated: 'count', lastSweepAt: 'ts', lastFailureCode: 'code',
  draftsQueued: 'count', draftsSkipped: 'count', draftsApplied: 'count', draftsStored: 'count', draftsLateDiscarded: 'count',
  ledgerPosted: 'count', ledgerAdopted: 'count', ledgerExists: 'count', ledgerImbalanced: 'count', ledgerRefused: 'count', ledgerFailed: 'count',
  lossRows: 'count', lossExists: 'count', lossRefused: 'count', lossFailed: 'count', lossRiskEvents: 'count',
  atoSyncs: 'count', atoMirrored: 'count', atoRemoved: 'count', atoInvalid: 'count', atoTruncated: 'count', atoSyncFailed: 'count', lastAtoSyncAt: 'ts'
});
/** The representment drafter: counts, codes, spend counters and its caps (numeric operational data, like the P2 reviewer). */
export const DRAFTER_STATUS_KEYS = Object.freeze({
  enabled: 'bool', reason: 'code', statusError: 'code', queued: 'count', inFlight: 'count', done: 'count', passed: 'count', rejected: 'count',
  failed: 'count', timeouts: 'count', skipped: 'count', skippedBy: 'counts', reservedUsd: 'count', chargedUsd: 'count', hourlyUsed: 'count', runsTracked: 'count', caps: 'counts'
});

/** Plan P4 ruling 9: the model component (codes, counts, latency; never a vector or an id). */
export const MODEL_STATUS_KEYS = Object.freeze({
  enabled: 'bool', reason: 'code', statusError: 'code', version: 'code', backend: 'code', scored: 'count', unavailable: 'count',
  lastFailureCode: 'code', latencyMs: 'latency', windowSamples: 'count', breaker: 'code'
});

/** Plan P4 rulings 12-13: campaign detection (hook + counters + the graph service): counts and codes only (no key, no key id). */
export const CAMPAIGNS_STATUS_KEYS = Object.freeze({
  enabled: 'bool', reason: 'code', statusError: 'code', countersEnabled: 'bool', countersReason: 'code',
  graphEnabled: 'bool', graphReason: 'code', ticks: 'count', tickFailed: 'count', lastTickAt: 'ts', lastTickCode: 'code',
  campaignsFound: 'count', campaignsActive: 'count', campaignsClosed: 'count', edgesMerged: 'count', graphTruncated: 'count', indexSize: 'count',
  observed: 'count', failed: 'count', counterHits: 'count', graphHits: 'count',
  countersObserved: 'count', countersUnavailable: 'count', countersTimeouts: 'count', countersOverloaded: 'count', countersLastFailureCode: 'code', countersInFlight: 'count', hotHits: 'counts'
});
