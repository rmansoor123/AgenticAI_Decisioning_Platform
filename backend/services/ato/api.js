// backend/services/ato/api.js
/**
 * /api/ato/security (plan ATO-1 ruling 15, R9). Open: ingestion/scheduler status and window aggregates (no ids, IPs or
 * contact data). Admin read token: per-seller rankings, the Seller Security Timeline and raw scored events, with
 * emails, phones and bank values masked and device ids shortened. No WS events. Read-only: nothing here changes a
 * session, device, identity, policy or control.
 * ATO-2: open /status gains a whitelisted prevention component and open /overview prevention aggregates (actions by
 * policy x outcome x mode, the kill-chain funnel, the ATO policy modes: counts only), read inside the cached single-flight
 * load and degraded to null on any error. Admin: action records (/actions) and, on the timeline, the seller's actions,
 * kill chain and payout holds. account_security cases stay behind the case-queue gate (not served here).
 * ATO-3 (plan ATO-3 rulings 15, 21): open /status gains whitelisted notification and recovery components (counts and codes
 * only; recovery adds `recoveringWithoutCase`, the number of RECOVERING accounts with no live recovery case, e.g. left frozen
 * by an aborted case: a count, never an id; cached like /overview, null on any error) and /overview a recovery aggregate.
 * ATO-4: open /status gains whitelisted model and campaign components (campaigns: the hash key id, never the key; the
 * off state with its code, e.g. infra_key_missing; graph state; counts only, never a member, key or campaign id).
 * ATO-4 (Task 13): admin campaign routes (members are seller ids; infrastructure as kind + 12-hex prefix of the keyed hash; never raw
 * values), open benchmark reports from stored files (whitelisted, cached), open `/overview.campaigns` counts and `/status.campaigns` /
 * `/status.model` whitelists; admin action and event views gain the model score and the campaign evidence kinds (never keys).
 * Query parameters are validated strictly: anything outside the documented range answers 400 with a fixed message
 * (the raw input is never echoed). Errors answer with a code only (never a message).
 */
import express from 'express';
import { EventStore } from '../../agents/core/account-security/events.js';
import { SessionStore } from '../../agents/core/account-security/sessions.js';
import { DeviceStore } from '../../agents/core/account-security/devices.js';
import { ChangeJournal } from '../../agents/core/account-security/journal.js';
import { AUTH_EVENT_TYPES } from '../../agents/core/account-security/event-types.js';
import { requireSafetyAdminRead } from '../trust-safety/api/admin-auth.js';
import { IdentityStore } from './identity-store.js';
import { ACCOUNT_FIELD, JOURNAL_ACTORS, SELLER_ID_RE, shortId as short, CODE_RE, TS_RE, CAMPAIGN_ID_RE, CAMPAIGN_STATUSES } from './constants.js';
import { isMissingAtoTable } from './tables.js';
import { maskChangeValue, maskEmail, maskIdentity, maskMfa } from './mask.js';
import { KillChainStore } from '../../agents/core/account-security/kill-chain-store.js';
import { ATO_POLICY_IDS } from './policies/ato-pack.js';
import { ActionStore } from './action-store.js';
import { PayoutHoldStore, CASE_BOUND_EXPIRES_AT } from './payout-holds.js';
import { summarizeEvents, summarizeActions, summarizeChains, summarizeRecovery, summarizeCampaigns } from './overview.js';
import { INFRA_KINDS } from '../../agents/core/account-security/infra-hash.js';
import { CampaignStore } from './campaigns/store.js';
import { CAMPAIGN_CONFIG } from './campaigns/config.js';
import { BENCHMARK_REPORTS_DIR, REPORT_ID_RE, listBenchmarkReports, readBenchmarkReport } from './benchmark-reports.js';
import { RecoveryCaseStore } from './recovery/case-store.js';
import { queryAllWhere } from '../../agents/core/account-security/fields.js';
import { errorCode, OUTCOMES } from './constants.js';
import { BAND_RANK as RANK } from '../../agents/core/account-security/bands.js';

const BANDS = Object.keys(RANK);
export const MAX_HOURS = 720;
/** I1: the open /overview result per `hours` is reused for this long (and concurrent requests share one read). */
export const OVERVIEW_TTL_MS = 20000;
export const SELLERS_PAGE_MAX = 200;
export const EVENTS_PAGE_MAX = 500;
const WINDOW_SCAN = 20000;
const sinceOf = (hours, nowMs = Date.now()) => new Date(nowMs - hours * 3600e3).toISOString();
const safeCode = (err) => errorCode(err).replace(/[^A-Za-z0-9_:.-]/g, '_');

class BadQuery extends Error {}
class NotFound extends Error {}
/** An integer query parameter in [min, max]; absent -> dflt; anything else (non-digits, repeated, out of range) -> 400. */
function intParam(q, name, dflt, min, max) {
  const v = q[name];
  if (v === undefined) return dflt;
  const n = typeof v === 'string' && /^\d{1,6}$/.test(v) ? Number(v) : NaN;
  if (!(n >= min && n <= max)) throw new BadQuery(`invalid ${name}: expected an integer ${min}..${max}`);
  return n;
}
function enumParam(q, name, allowed) {
  const v = q[name];
  if (v === undefined) return null;
  if (typeof v !== 'string' || !allowed.includes(v)) throw new BadQuery(`invalid ${name}: expected one of the documented values`);
  return v;
}

/** B-m4: the shadow model score beside the deterministic one (version, score, band, status only). */
const modelView = (m) => (m && typeof m === 'object' ? { version: codeOrNull(m.version), score: Number.isFinite(m.value) ? m.value : null, band: codeOrNull(m.band), status: codeOrNull(m.status) } : null);
export const eventView = (e) => ({
  eventId: e.eventId, type: e.type, ts: e.ts, sellerId: e.sellerId, sessionId: e.sessionId ?? null, deviceId: short(e.deviceId),
  ip: e.ip ?? null, city: e.geo?.city ?? null, country: e.geo?.country ?? null, networkType: e.networkType ?? null, asn: e.asn ?? null,
  userAgent: e.userAgent ?? null, outcome: e.outcome ?? null, mfaMethod: e.mfaMethod ?? null, channel: e.channel ?? null, amount: e.amount ?? null,
  change: e.change ? { field: e.change.field, after: maskChangeValue(e.change.field, e.change.field === 'mfa' ? { enabled: true, method: e.change.after?.method } : e.change.after) } : null,
  score: e.score ? { value: e.score.value, band: e.score.band, critical: e.score.critical, factors: e.score.factors, weightsVersion: e.score.weightsVersion, featuresVersion: e.score.featuresVersion, bands: e.score.bands } : null,
  model: modelView(e.model), runId: e.runId ?? null
});
export const sessionView = (s) => ({
  sessionId: s.sessionId, deviceId: short(s.deviceId), ip: s.ip ?? null, city: s.geo?.city ?? null, country: s.geo?.country ?? null,
  networkType: s.networkType ?? null, userAgent: s.userAgent ?? null, createdAt: s.createdAt, lastSeenAt: s.lastSeenAt, status: s.status,
  riskScore: s.riskScore ?? null, riskBand: s.riskBand ?? null, mfaMethod: s.mfaMethod ?? null
});
export const deviceView = (d) => ({ deviceId: short(d.deviceId), firstSeen: d.firstSeen, lastSeen: d.lastSeen, loginCount: d.loginCount, failedLoginCount: d.failedLoginCount, challengeCount: d.challengeCount, trust: d.trust });
export const journalView = (j) => ({ entryId: j.entryId, field: j.field, before: maskChangeValue(j.field, j.before), after: maskChangeValue(j.field, j.after), actor: j.actor, sessionId: j.sessionId ?? null, sourceEventId: j.sourceEventId, compensates: j.compensates ?? null, ts: j.ts });

/** Review m3: admin views pass stored codes through only when they are code-shaped (defence in depth over write-time checks). */
const codeOrNull = (v) => (typeof v === 'string' && CODE_RE.test(v) ? v : null);
/** Campaign evidence kinds (bank, device, ...): lowercase words only, so a stored key (kind:hex) can never pass. */
const kindsOnly = (arr) => (Array.isArray(arr) ? arr.filter(k => typeof k === 'string' && /^[a-z_]{1,20}$/.test(k)) : []);
const codesOnly = (arr) => (Array.isArray(arr) ? arr.filter(c => codeOrNull(c) !== null) : []);
export const actionView = (a) => ({
  actionId: a.actionId, policyId: a.policyId, policyVersion: a.policyVersion ?? null, mode: a.mode, action: a.action, outcome: a.outcome,
  sellerId: a.sellerId, sessionId: a.sessionId ?? null, eventId: a.eventId, eventType: a.eventType, score: a.score ?? null,
  effectiveBand: a.effectiveBand ?? null, chainScore: a.chainScore ?? null, killChainStage: a.killChainStage ?? null, weightsVersion: a.weightsVersion ?? null,
  reasonCodes: codesOnly(a.reasonCodes), agentReview: a.agentReview ? { status: codeOrNull(a.agentReview.status), verdict: codeOrNull(a.agentReview.verdict), reason: codeOrNull(a.agentReview.reason) } : null,
  model: modelView(a.model), campaignHits: kindsOnly(a.campaignHits),
  caseId: a.caseId ?? null, holdId: a.holdId ?? null, challengeId: a.challengeId ?? null, ts: a.ts
});
export const chainView = (c) => (c ? { stage: c.stage, score: c.score, reasons: c.reasons || [], startedAt: c.startedAt ?? null, lastEventTs: c.lastEventTs ?? null, hits: (c.hits || []).map(h => ({ stage: h.stage, ts: h.ts })) } : null);
/** Payout holds (Task 7 carry): expiresAt is the EFFECTIVE expiry; initialExpiresAt the 72 h one; extendedUntil a case's extension. */
export const holdView = (h) => {
  const caseBound = h.caseBound === true;
  const real = (v) => (v === CASE_BOUND_EXPIRES_AT ? null : v);
  return {
    holdId: h.holdId, status: h.status, amount: h.amount ?? null, heldAt: h.heldAt, expiresAt: caseBound ? null : h.expiresAt, initialExpiresAt: real(h.initialExpiresAt ?? h.expiresAt),
    extendedUntil: h.extendedUntil ?? null, caseId: h.caseId ?? null, caseBound, releasedAt: h.releasedAt ?? null, releaseReason: h.releaseReason ?? null, releasedToLast4: h.releasedToLast4 ?? null,
    actionId: h.actionId ?? null, policyId: h.policyId ?? null, policyVersion: h.policyVersion ?? null, mode: h.mode ?? null, score: h.score ?? null,
    killChainStage: h.killChainStage ?? null, reasonCodes: codesOnly(h.reasonCodes)
  };
};

/** Open /status whitelist (controller ruling on T10 concern 2): only these keys, each of a declared kind, reach the open
 *  route; any other field a status() grows later is dropped, never passed through. Kinds: codes, counts, booleans, timestamps. */
const KIND = {
  bool: (v) => typeof v === 'boolean',
  count: (v) => Number.isFinite(v),
  code: (v) => typeof v === 'string' && CODE_RE.test(v),
  ts: (v) => typeof v === 'string' && TS_RE.test(v),
  counts: (v) => v && typeof v === 'object' && !Array.isArray(v),
  latency: (v) => v && typeof v === 'object' && !Array.isArray(v)
};
const COMMON_KEYS = { enabled: 'bool', reason: 'code', statusError: 'code' };
export const INGESTION_STATUS_KEYS = Object.freeze({
  ...COMMON_KEYS, topic: 'code', groupId: 'code', consuming: 'bool', consumerReady: 'bool', pollBackoffMs: 'count', lastPollErrorCode: 'code',
  received: 'count', ingested: 'count', duplicates: 'count', rejected: 'count', failed: 'count', retried: 'count', preventionFailed: 'count', preventionTimeouts: 'count', notifyFailed: 'count', campaignObserved: 'count', campaignHits: 'count', campaignUnavailable: 'count', modelScored: 'count', modelUnavailable: 'count', rejectedBy: 'counts',
  lastEventTs: 'ts', lastIngestedAt: 'ts', lastFailureCode: 'code', latencyMs: 'latency'
});
// ATO-4 (Task 9 carry): campaign detection. keyId is the non-reversible id of the infrastructure hash key (never the key);
// off states carry their code (infra_key_missing, disabled_by_env, ingestion_off, start_failed:<code>, stopped).
export const CAMPAIGN_STATUS_KEYS = Object.freeze({
  ...COMMON_KEYS, keyId: 'code', graph: 'code', ticks: 'count', tickFailed: 'count', graphFailed: 'count', lastTickAt: 'ts', lastTickMs: 'count', lastFailureCode: 'code',
  active: 'count', edgesLastTick: 'count', campaignsFound: 'count', superseded: 'count', truncated: 'bool', graphTruncated: 'bool', graphTruncatedTicks: 'count', indexHits: 'count',
  countersObserved: 'count', countersUnavailable: 'count', countersTimeouts: 'count', countersOverloaded: 'count', countersInFlight: 'count', countersLastFailureCode: 'code', hotHits: 'counts'
});
export const MODEL_STATUS_KEYS = Object.freeze({ ...COMMON_KEYS, version: 'code', backend: 'code', scored: 'count', unavailable: 'count', lastFailureCode: 'code', latencyMs: 'latency', windowSamples: 'count', breaker: 'code' });
export const SCHEDULER_STATUS_KEYS = Object.freeze({
  ...COMMON_KEYS, intervalMs: 'count', worldSeed: 'count', ticks: 'count', lastTickAt: 'ts', lastProduced: 'count', lastError: 'code'
});
export const PREVENTION_STATUS_KEYS = Object.freeze({
  ...COMMON_KEYS, posture: 'code', killSwitch: 'bool', handled: 'count', chainsAdvanced: 'count', reviewsQueued: 'count', decided: 'count', wouldHave: 'count',
  flagged: 'count', casesOpened: 'count', applied: 'count', deduped: 'count', notifyFailed: 'count', failed: 'count', lastFailureCode: 'code',
  holdsExpired: 'count', challengesExpired: 'count', sweepFailed: 'count', queueDropped: 'count', queueDepth: 'count', reviews: 'counts', reviewSkippedBy: 'counts'
});
export const NOTIFICATION_STATUS_KEYS = Object.freeze({
  ...COMMON_KEYS, requested: 'count', sent: 'count', failed: 'count', rejected: 'count', skipped: 'count', persistFailed: 'count', lastFailureCode: 'code',
  queued: 'count', inFlight: 'count', waitingRetry: 'count', retried: 'count', dropped: 'count', duplicates: 'count', timeouts: 'count'
});
export const RECOVERY_STATUS_KEYS = Object.freeze({
  ...COMMON_KEYS, verifier: 'code', opened: 'count', transitions: 'count', failed: 'count', auditFailed: 'count', notifyFailed: 'count',
  labelsWritten: 'count', labelsFailed: 'count', fundsLostCases: 'count', backstopReleased: 'count', recoveringWithoutCase: 'count', lastFailureCode: 'code'
});
/** kind + 12 hex of a keyed hash; an unknown kind is `unknown`, a non-hex tail is dropped (`kind:`). */
const keyPrefix = (k) => { const [kind, hex] = String(k).split(':'); return INFRA_KINDS.includes(kind) ? `${kind}:${/^[0-9a-f]+$/.test(hex ?? '') ? hex.slice(0, 12) : ''}` : 'unknown:'; };
/** Admin campaign view: infrastructure as kind + 12-hex prefix of the keyed hash (never the key, never a raw value). A CLOSED row
 *  carries why (stale | superseded) and, for a superseded one, the surviving campaign id. */
export const campaignView = (c, { full = false } = {}) => ({
  campaignId: c.campaignId, status: c.status, version: c.version ?? null, memberCount: c.memberCount ?? (c.members || []).length,
  members: full ? [...(c.members || [])] : (c.members || []).slice(0, 50), membersTruncated: !full && (c.members || []).length > 50,
  infrastructure: (c.infrastructure || []).map(i => ({ kind: i.kind, key: keyPrefix(i.key), net: i.net ?? null })), seedKinds: [...(c.seedKinds || [])],
  firstSeenAt: c.firstSeenAt, lastSeenAt: c.lastSeenAt, detectedAt: c.detectedAt, unresolvedMembers: c.unresolvedMembers ?? 0, simulated: c.simulated === true,
  closedReason: codeOrNull(c.closedReason), supersededBy: CAMPAIGN_ID_RE.test(String(c.supersededBy)) ? c.supersededBy : null
});
export const campaignGraphView = (c) => ({
  campaignId: c.campaignId,
  nodes: [...(c.members || []).map(m => ({ id: `acct:${m}`, kind: 'account', label: m })), ...(c.infrastructure || []).map(i => ({ id: `infra:${keyPrefix(i.key)}`, kind: i.kind, label: keyPrefix(i.key), net: i.net ?? null }))],
  links: (c.links || []).map(l => ({ source: `acct:${l.member}`, target: `infra:${keyPrefix(l.key)}` }))
});
const ATO_POLICY_SET = new Set(Object.values(ATO_POLICY_IDS));
const TIMELINE_DAYS = 30;
export const ACTIONS_PAGE_MAX = 500;
const TIMELINE_HOLDS_MAX = 50;
function pickValue(kind, v) {
  if (v === null) return null;
  if (!KIND[kind](v)) return undefined;
  if (kind === 'counts') return Object.fromEntries(Object.entries(v).filter(([k, n]) => CODE_RE.test(k) && Number.isFinite(n)));
  if (kind === 'latency') return Object.fromEntries(['p50', 'p95', 'samples'].filter(k => k in v).map(k => [k, Number.isFinite(v[k]) ? v[k] : null]));
  return v;
}
function whitelist(obj, keys) {
  const out = {};
  for (const [k, kind] of Object.entries(keys)) {
    if (!(k in obj)) continue;
    const v = pickValue(kind, obj[k]);
    if (v !== undefined) out[k] = v;
  }
  return out;
}

/** One component's status: boot's { enabled, reason } plus the live status() counters, filtered through `keys`. */
function componentStatus(base, live, keys) {
  const out = { ...(base || { enabled: false, reason: 'not_started' }) };
  if (live) {
    try {
      Object.assign(out, live.status());
    } catch (err) {
      out.statusError = safeCode(err);
    }
    // a component that switched itself off (e.g. the scheduler halting on a missing table) must not read enabled:false, reason:null
    if (out.enabled === false && !out.reason) out.reason = CODE_RE.test(String(out.lastError ?? '')) ? `halted:${out.lastError}` : 'halted';
  }
  return whitelist(out, keys);
}

/**
 * I1: per-key TTL cache with single flight. Concurrent get()s of one key share one in-flight load; a settled value is
 * reused for ttlMs (counted from when it settled); a failed load is dropped at once (never cached), so the next get
 * retries. Expired entries are pruned on every new load, so the map holds only live keys (the caller bounds the key
 * space: /overview keys are validated integers 1..MAX_HOURS).
 */
export function createSingleFlightCache({ ttlMs, now = Date.now, maxEntries = Infinity }) {
  const entries = new Map();   // key -> { promise, settledAt: number | null }
  const fresh = (e) => e.settledAt === null || now() - e.settledAt < ttlMs;
  return {
    get(key, load) {
      const hit = entries.get(key);
      if (hit && fresh(hit)) return hit.promise;
      for (const [k, e] of entries) if (!fresh(e)) entries.delete(k);
      const entry = { promise: null, settledAt: null };
      entry.promise = Promise.resolve().then(load).then(
        (value) => { entry.settledAt = now(); return value; },
        (err) => { if (entries.get(key) === entry) entries.delete(key); throw err; }
      );
      while (entries.size >= maxEntries) entries.delete(entries.keys().next().value);   // oldest first: the key space may be caller-driven
      entries.set(key, entry);
      return entry.promise;
    },
    size: () => entries.size
  };
}

/** Final fix Minor 8: the longest the open /status waits for its one DB-derived count. */
export const STATUS_DB_WAIT_MS = 250;
const withTimeout = (p, ms) => {
  let timer;
  const late = new Promise((resolve) => { timer = setTimeout(() => resolve(null), ms); timer.unref?.(); });
  return Promise.race([Promise.resolve(p).catch(() => null), late]).finally(() => clearTimeout(timer));
};

export function createAtoSecurityRouter({ getDb, getRuntime, getRegistry = () => null, adminRead = requireSafetyAdminRead(), now = Date.now, overviewTtlMs = OVERVIEW_TTL_MS, benchmarkReportsDir = BENCHMARK_REPORTS_DIR }) {
  const router = express.Router();
  const overviewCache = createSingleFlightCache({ ttlMs: overviewTtlMs, now });
  const stores = () => {
    const opts = { getDb, accountField: ACCOUNT_FIELD };
    return { events: new EventStore(opts), sessions: new SessionStore(opts), devices: new DeviceStore(opts), journal: new ChangeJournal({ ...opts, actors: JOURNAL_ACTORS }), identities: new IdentityStore({ getDb }) };
  };
  const campaignStore = () => new CampaignStore({ getDb });
  const reportCache = createSingleFlightCache({ ttlMs: overviewTtlMs, now, maxEntries: 100 });   // D-m12: stored files are re-read at most once per TTL
  const migration025 = (res) => res.status(503).json({ success: false, error: 'ATO campaign table missing: apply migration 025', migrationRequired: true });
  const migration023 = (res) => res.status(503).json({ success: false, error: 'ATO prevention tables missing: apply migration 023', migrationRequired: true });
  const fail = (res, err) => {
    if (err instanceof BadQuery) return res.status(400).json({ success: false, error: err.message });
    return isMissingAtoTable(err)
      ? res.status(503).json({ success: false, error: 'ATO tables missing: apply migration 022', migrationRequired: true })
      : res.status(500).json({ success: false, error: `ato_api_error:${safeCode(err)}` });
  };
  const actionStore = () => new ActionStore({ getDb });
  const chainStore = () => new KillChainStore({ getDb, accountField: ACCOUNT_FIELD });
  const holdStore = () => new PayoutHoldStore({ getDb, clock: now });
  const policyModes = () => {
    try { return Object.fromEntries((getRegistry?.()?.list?.() || []).filter(p => ATO_POLICY_SET.has(p?.policyId)).map(p => [p.policyId, p.mode])); } catch { return {}; }
  };
  /** Admin prevention reads degrade to the fallback (never 503) without migration 023; other errors propagate. */
  const softPrevention = async (fn, fallback) => {
    try { return { value: await fn(), missing: false }; } catch (err) { if (isMissingAtoTable(err)) return { value: fallback, missing: true }; throw err; }
  };
  /** m1: the open overview's prevention section is null on ANY error (code only), never a 500. */
  const overviewPrevention = async (since) => {
    try {
      const [{ actions, truncated: at }, { chains, truncated: ct }] = await Promise.all([actionStore().listSince(since, WINDOW_SCAN), chainStore().listActiveSince(since, WINDOW_SCAN)]);
      return { prevention: { actions: summarizeActions(actions, { truncated: at }), killChain: summarizeChains(chains, { truncated: ct }), modes: policyModes() }, preventionMigrationRequired: false, preventionError: null };
    } catch (err) {
      const missing = isMissingAtoTable(err);
      return { prevention: null, preventionMigrationRequired: missing, preventionError: missing ? null : safeCode(err) };
    }
  };
  /** Open overview campaign counts (ruling 20): counts only; null on any error, never a 500. */
  const overviewCampaigns = async () => {
    try {
      // exhaustive reads (no silent truncation): the ACTIVE ones seen inside the activity window, the CLOSED ones updated in the last 24 h
      const activeFrom = new Date(now() - CAMPAIGN_CONFIG.graph.activeMinutes * 60000).toISOString();
      const [active, closed] = await Promise.all([campaignStore().listActiveSince(activeFrom), campaignStore().listClosedSince(new Date(now() - 86400000).toISOString())]);
      return { campaigns: summarizeCampaigns([...active, ...closed], { nowMs: now(), activeMinutes: CAMPAIGN_CONFIG.graph.activeMinutes }), campaignsMigrationRequired: false };
    } catch (err) { return { campaigns: null, campaignsMigrationRequired: isMissingAtoTable(err) }; }
  };
  /** Open overview recovery counts (ruling 21): degrades to null on any error, never a 500. */
  const overviewRecovery = async (since) => {
    try {
      const cases = await new RecoveryCaseStore({ getDb }).list({ sinceIso: since, limit: 5000 });
      return { recovery: summarizeRecovery(cases, { truncated: cases.length >= 5000 }) };
    } catch {
      return { recovery: null };
    }
  };
  /** RECOVERING accounts with no live (OPEN / IN_REVIEW) recovery case: an aborted case leaves the account frozen for an
   *  analyst to reopen. A count only; cached (open route) and null on any error. */
  const statusCache = createSingleFlightCache({ ttlMs: overviewTtlMs, now });
  const recoveringWithoutCase = () => statusCache.get('recoveringWithoutCase', () => Promise.resolve().then(async () => {
    const [frozen, live] = await Promise.all([
      queryAllWhere(getDb(), 'seller_identities', "data->>'state' = ?", ['RECOVERING'], (i) => i.state === 'RECOVERING'),
      new RecoveryCaseStore({ getDb }).listLive()
    ]);
    const covered = new Set(live.map(c => c.sellerId));
    return frozen.filter(i => !covered.has(i.sellerId)).length;
  }).catch(() => null)).catch(() => null);   // review fix 4: a failed read is cached as null for the TTL (no rescan per /status)
  const window = (hours) => stores().events.listWindow({ sinceIso: sinceOf(hours, now()), limit: WINDOW_SCAN });

  router.get('/status', async (_req, res) => {
    const rt = getRuntime?.() || null;
    let recovery = null;
    if (rt && 'recoveryStatus' in rt) {
      recovery = componentStatus(rt.recoveryStatus, rt.recovery, RECOVERY_STATUS_KEYS);
      // ATO-3: the DB-derived count only while recovery is on (a runtime without recovery reads nothing); number | null
      // Final fix Minor 8: the open route never waits on the DB longer than STATUS_DB_WAIT_MS (a hung read answers null).
      if (rt.recoveryStatus?.enabled) recovery.recoveringWithoutCase = await withTimeout(recoveringWithoutCase(), STATUS_DB_WAIT_MS);
    }
    res.json({ success: true, data: { ingestion: componentStatus(rt?.ingestionStatus, rt?.ingestion, INGESTION_STATUS_KEYS), scheduler: componentStatus(rt?.schedulerStatus, rt?.scheduler, SCHEDULER_STATUS_KEYS),
      // only runtimes that carry a prevention component (every ATO-2 boot runtime); ATO-1 / null runtimes keep their exact body
      ...(rt && 'preventionStatus' in rt ? { prevention: componentStatus(rt.preventionStatus, rt.prevention, PREVENTION_STATUS_KEYS) } : {}),
      ...(rt && 'notificationsStatus' in rt ? { notifications: componentStatus(rt.notificationsStatus, rt.notifier, NOTIFICATION_STATUS_KEYS) } : {}),
      ...(rt && 'modelStatus' in rt ? { model: componentStatus(rt.modelStatus, rt.model, MODEL_STATUS_KEYS) } : {}),
      ...(rt && 'campaignsStatus' in rt ? { campaigns: componentStatus(rt.campaignsStatus, rt.campaigns, CAMPAIGN_STATUS_KEYS) } : {}),
      ...(recovery ? { recovery } : {}) } });
  });

  router.get('/model/drift', adminRead, (_req, res) => {
    const scorer = getRuntime?.()?.model ?? null;
    if (!scorer) return res.status(503).json({ success: false, error: 'model_off' });
    try { res.json({ success: true, data: scorer.drift() }); } catch (err) { res.status(500).json({ success: false, error: `ato_api_error:${safeCode(err)}` }); }
  });

  router.get('/overview', async (req, res) => {
    try {
      const hours = intParam(req.query, 'hours', 24, 1, MAX_HOURS);
      const data = await overviewCache.get(hours, async () => {
        const since = sinceOf(hours, now());
        // overviewPrevention never rejects (m1), so an events failure still fails the load (not cached) and nothing else does
        const [{ events, truncated }, prevention, recovery, campaigns] = await Promise.all([stores().events.listWindow({ sinceIso: since, limit: WINDOW_SCAN }), overviewPrevention(since), overviewRecovery(since), overviewCampaigns()]);
        return { hours, since, ...summarizeEvents(events, { truncated }), ...prevention, ...recovery, ...campaigns };
      });
      res.json({ success: true, data });
    } catch (err) { fail(res, err); }
  });

  router.get('/sellers', adminRead, async (req, res) => {
    try {
      const hours = intParam(req.query, 'hours', 24, 1, MAX_HOURS);
      const limit = intParam(req.query, 'limit', 50, 1, SELLERS_PAGE_MAX);
      const band = enumParam(req.query, 'band', BANDS);
      const s = stores();
      const { events, truncated } = await window(hours);
      const by = new Map();
      for (const e of events) {
        if (!e.score) continue;
        const cur = by.get(e.sellerId) || { sellerId: e.sellerId, maxScore: -1, maxBand: 'low', scored: 0, high: 0, lastEventAt: null };
        cur.scored++;
        if (e.score.band === 'high') cur.high++;
        if (e.score.value > cur.maxScore) cur.maxScore = e.score.value;
        if ((RANK[e.score.band] ?? -1) > RANK[cur.maxBand]) cur.maxBand = e.score.band;
        if (!cur.lastEventAt || e.ts > cur.lastEventAt) cur.lastEventAt = e.ts;
        by.set(e.sellerId, cur);
      }
      const ranked = [...by.values()]
        .filter(x => !band || x.maxBand === band)
        .sort((a, b) => RANK[b.maxBand] - RANK[a.maxBand] || b.maxScore - a.maxScore || a.sellerId.localeCompare(b.sellerId))
        .slice(0, limit);
      const identities = await Promise.all(ranked.map(x => s.identities.get(x.sellerId)));
      const sellers = ranked.map((x, i) => ({ ...x, email: maskEmail(identities[i]?.email ?? null), mfa: maskMfa(identities[i]?.mfa), simulated: identities[i]?.simulated === true }));
      res.json({ success: true, data: { hours, truncated, sellers } });
    } catch (err) { fail(res, err); }
  });

  router.get('/sellers/:sellerId/timeline', adminRead, async (req, res) => {
    const { sellerId } = req.params;
    if (!SELLER_ID_RE.test(sellerId)) return res.status(400).json({ success: false, error: 'invalid sellerId' });
    try {
      const s = stores();
      const identity = await s.identities.get(sellerId);
      if (!identity) return res.status(404).json({ success: false, error: 'no identity for this seller (not part of a simulator run)' });
      const [sessions, devices, events, journal] = await Promise.all([
        s.sessions.listByAccount(sellerId, 200), s.devices.listByAccount(sellerId, 100),
        s.events.list({ by: 'account', key: sellerId, limit: 500, order: 'desc' }), s.journal.list(sellerId, { limit: 200 })
      ]);
      const since = new Date(now() - TIMELINE_DAYS * 86400e3).toISOString();
      const [acts, chainRow, holds] = await Promise.all([
        softPrevention(() => actionStore().listBySeller(sellerId, since, 200), []),
        softPrevention(() => chainStore().get(sellerId), null),
        softPrevention(async () => {
          const [recent, bound] = await Promise.all([holdStore().listBySeller(sellerId, { sinceIso: since, limit: TIMELINE_HOLDS_MAX }), holdStore().listCaseBoundBySeller(sellerId, TIMELINE_HOLDS_MAX)]);
          return [...new Map([...recent, ...bound].map(h => [h.holdId, h])).values()].sort((a, b) => String(b.heldAt).localeCompare(String(a.heldAt))).slice(0, TIMELINE_HOLDS_MAX);
        }, [])
      ]);
      res.json({
        success: true,
        data: {
          identity: maskIdentity(identity), sessions: sessions.map(sessionView), devices: devices.map(deviceView),
          events: events.map(eventView), journal: journal.map(journalView),
          scoreHistory: events.filter(e => e.score).map(e => ({ ts: e.ts, type: e.type, value: e.score.value, band: e.score.band })).reverse(),
          actions: acts.value.map(actionView), killChain: chainView(chainRow.value), holds: holds.value.map(holdView),
          preventionMigrationRequired: acts.missing || chainRow.missing || holds.missing
        }
      });
    } catch (err) { fail(res, err); }
  });

  router.get('/events', adminRead, async (req, res) => {
    try {
      const hours = intParam(req.query, 'hours', 24, 1, MAX_HOURS);
      const limit = intParam(req.query, 'limit', 100, 1, EVENTS_PAGE_MAX);
      const band = enumParam(req.query, 'band', BANDS);
      const type = enumParam(req.query, 'type', AUTH_EVENT_TYPES);
      const { events, truncated } = await window(hours);
      const picked = events.filter(e => (!band || e.score?.band === band) && (!type || e.type === type)).reverse().slice(0, limit);
      res.json({ success: true, data: { hours, truncated, events: picked.map(eventView) } });
    } catch (err) { fail(res, err); }
  });

  router.get('/actions', adminRead, async (req, res) => {
    try {
      const hours = intParam(req.query, 'hours', 24, 1, MAX_HOURS);
      const limit = intParam(req.query, 'limit', 100, 1, ACTIONS_PAGE_MAX);
      const offset = intParam(req.query, 'offset', 0, 0, WINDOW_SCAN);
      const policyId = enumParam(req.query, 'policyId', [...ATO_POLICY_SET]);
      const outcome = enumParam(req.query, 'outcome', OUTCOMES);
      const { actions, truncated } = await actionStore().listSince(sinceOf(hours, now()), WINDOW_SCAN);
      const matching = actions.filter(a => (!policyId || a.policyId === policyId) && (!outcome || a.outcome === outcome));
      const picked = matching.slice(offset, offset + limit);
      res.json({ success: true, data: { hours, limit, offset, truncated, hasMore: matching.length > offset + limit, actions: picked.map(actionView) } });
    } catch (err) {
      if (isMissingAtoTable(err)) return migration023(res);
      fail(res, err);
    }
  });

  router.get('/campaigns', adminRead, async (req, res) => {
    try {
      const hours = intParam(req.query, 'hours', 168, 1, MAX_HOURS);
      const limit = intParam(req.query, 'limit', 50, 1, 200);
      const status = enumParam(req.query, 'status', CAMPAIGN_STATUSES);
      const { campaigns, truncated } = await campaignStore().listSince({ sinceIso: sinceOf(hours, now()), status, limit });
      res.json({ success: true, data: { hours, truncated, campaigns: campaigns.map(c => campaignView(c)) } });
    } catch (err) { if (isMissingAtoTable(err)) return migration025(res); fail(res, err); }
  });
  router.get('/campaigns/:campaignId', adminRead, async (req, res) => {
    if (!CAMPAIGN_ID_RE.test(req.params.campaignId)) return res.status(400).json({ success: false, error: 'invalid campaignId' });
    try {
      const c = await campaignStore().get(req.params.campaignId);
      if (!c) return res.status(404).json({ success: false, error: 'campaign not found' });
      res.json({ success: true, data: campaignView(c, { full: true }) });
    } catch (err) { if (isMissingAtoTable(err)) return migration025(res); fail(res, err); }
  });
  router.get('/campaigns/:campaignId/graph', adminRead, async (req, res) => {
    if (!CAMPAIGN_ID_RE.test(req.params.campaignId)) return res.status(400).json({ success: false, error: 'invalid campaignId' });
    try {
      const c = await campaignStore().get(req.params.campaignId);
      if (!c) return res.status(404).json({ success: false, error: 'campaign not found' });
      res.json({ success: true, data: campaignGraphView(c) });
    } catch (err) { if (isMissingAtoTable(err)) return migration025(res); fail(res, err); }
  });
  router.get('/benchmark/reports', async (_req, res) => {
    try { res.json({ success: true, data: { reports: await reportCache.get('list', () => listBenchmarkReports({ dir: benchmarkReportsDir })) } }); } catch (err) { fail(res, err); }
  });
  router.get('/benchmark/reports/:reportId', async (req, res) => {
    if (!REPORT_ID_RE.test(req.params.reportId)) return res.status(400).json({ success: false, error: 'invalid reportId' });
    try {
      // a missing / invalid report is never cached (a not-found load throws, so the entry is dropped): cycling ids cannot grow the map
      const r = await reportCache.get(`report:${req.params.reportId}`, () => { const v = readBenchmarkReport(req.params.reportId, { dir: benchmarkReportsDir }); if (!v) throw new NotFound(); return v; });
      return res.json({ success: true, data: r });
    } catch (err) {
      if (err instanceof NotFound) return res.status(404).json({ success: false, error: 'report not found' });
      fail(res, err);
    }
  });

  return router;
}
