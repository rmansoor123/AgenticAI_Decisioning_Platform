// backend/services/ato/ingestion.js
/**
 * Kafka auth.events -> identity tables, with deterministic scoring (ATO spec §3, §6; plan ATO-1 rulings 5, 6, 22).
 * Order per event: validate -> duplicate check -> score (reads prior state only) -> devices/sessions/journal/identity ->
 * auth_events row LAST (the commit marker, so a re-delivered event is a duplicate). Never throws; logs carry only the
 * event id and an error code (no payload, no PII). ATO-1 records scores and bands only: nothing is stepped up,
 * revoked, held or locked.
 * F8: an attempt that throws is retried once; a second failure is counted (`failed`, `lastFailureCode`) and logged, never
 * silently dropped. Every write before the commit marker is safe to repeat: sessions and the identity are overwritten
 * with the same values, the journal id is deterministic (JRN-<eventId>, an existing entry is accepted), and a device
 * remembers the last event it counted (`lastEventId`), so a retry or re-delivery of that event never counts twice.
 * ATO-2: after the commit marker a scored event and its raw features (never stored) go to the prevention pipeline
 * (setPrevention). Its failure is counted (`preventionFailed`) and logged by code; it never fails or retries the ingest.
 * Final fix m8: the wait for prevention is bounded (`preventionTimeoutMs`, default 2 s). On timeout the event stays
 * committed, prevention settles in the background (its own failures stay isolated) and the timeout is counted
 * (`preventionTimeouts`) and logged with the code `prevention_timeout`: a slow or hung prevention never stalls ingestion.
 * ATO-3: while the identity is RECOVERING (an analyst froze it) the six sensitive types are stored and scored with blocked: 'account_recovering' and never applied; logins create REVOKED sessions. The seller notifier (setNotifier) is called after the commit marker, synchronously, and its failure is counted (notifyFailed).
 */
import { EventStore } from '../../agents/core/account-security/events.js';
import { SessionStore } from '../../agents/core/account-security/sessions.js';
import { DeviceStore } from '../../agents/core/account-security/devices.js';
import { ChangeJournal } from '../../agents/core/account-security/journal.js';
import { IpReputationStore } from '../../agents/core/account-security/ip-reputation.js';
import { AuthHistory } from '../../agents/core/account-security/history.js';
import { normalizeAuthEvent, ENTITY_ID_RE } from '../../agents/core/account-security/event-schema.js';
import { CHANGE_EVENT_FIELDS } from '../../agents/core/account-security/event-types.js';
import { SCORED_TYPES } from '../../agents/core/account-security/features.js';
import { percentiles } from '../../agents/core/account-security/stats.js';
import { ACCOUNT_FIELD, AUTH_TOPIC, INGESTION_GROUP, JOURNAL_ACTORS, RECOVERING_BLOCK, BLOCKED_WHILE_RECOVERING, errorCode } from './constants.js';
import { IdentityStore, identityFieldValue } from './identity-store.js';
import { messagingRestrictions } from './signals.js';
import { createAtoScorer } from './scoring.js';

const LATENCY_WINDOW = 1000;
const MAX_POLL_BACKOFF_MS = 10000;
export const PREVENTION_TIMEOUT_MS = 2000;
export const CAMPAIGN_OBSERVE_MAX_MS = 150;
const PREVENTION_TIMEOUT = Symbol('prevention_timeout');
const BLOCKED = new Set(BLOCKED_WHILE_RECOVERING);
export { errorCode };

/** The Kafka engine delivers parsed JSON; the in-process engine may deliver the produced string. Unparseable -> as is
 *  (the validator rejects it as not_an_object). */
function parseValue(raw) {
  if (typeof raw !== 'string') return raw;
  try { return JSON.parse(raw); } catch { return raw; }
}

export class AtoIngestion {
  constructor({ stores, identities, history, scorer, groupId = INGESTION_GROUP, consumerId = `ato-ingestion-${process.pid}`, pollMs = 250, batch = 50, clock = Date.now, log = (m) => console.warn(m), preventionTimeoutMs = PREVENTION_TIMEOUT_MS }) {
    Object.assign(this, { stores, identities, history, scorer, groupId, consumerId, pollMs, batch, clock, log, preventionTimeoutMs });
    this.campaigns = null;
    this.model = null;
    this.group = null;
    this.timer = null;
    this.running = false;
    this.inflight = null;
    this.busy = false;
    this.pollBackoffMs = 0;          // 0 = healthy; else the current backoff step (pollMs doubling up to MAX_POLL_BACKOFF_MS)
    this.lastPollErrorCode = null;
    this._loggedStep = null;         // `${backoff}:${code}` of the last logged poll failure (one line per step)
    this.latencies = [];
    this.stats = { received: 0, ingested: 0, duplicates: 0, rejected: 0, failed: 0, retried: 0, preventionFailed: 0, preventionTimeouts: 0, notifyFailed: 0, campaignObserved: 0, campaignHits: 0, campaignUnavailable: 0, modelScored: 0, modelUnavailable: 0, rejectedBy: {}, lastEventTs: null, lastIngestedAt: null, lastFailureCode: null };
    this.prevention = null;
    this.notifier = null;
  }

  /** Plan ATO-2: prevention runs after the commit marker; it never fails or retries an ingest (failures are counted). */
  setPrevention(prevention) { this.prevention = prevention; }
  /** Plan ATO-4: campaign detection (keyed device / payout-account keys stored on the event; bounded observe step). */
  setCampaigns(service) { this.campaigns = service; }

  /** Plan ATO-4 ruling 10: the model step (shadow-scored beside the deterministic score; fail-open). */
  setModel(scorer) { this.model = scorer; }

  /** Plan ATO-3: seller notifications after the commit marker (synchronous hook; it never blocks or fails the ingest). */
  setNotifier(notifier) { this.notifier = notifier; }

  _reject(reason, eventId) {
    this.stats.rejected++;
    this.stats.rejectedBy[reason] = (this.stats.rejectedBy[reason] || 0) + 1;
    return { status: 'rejected', eventId, reason };
  }

  async ingest(raw) {
    this.stats.received++;
    const value = parseValue(raw);
    let n;
    try {
      n = normalizeAuthEvent(value, { accountField: ACCOUNT_FIELD });
    } catch (err) {
      return this._fail(null, err);
    }
    // M5: echo the id only when it is a well-formed event id (never raw untrusted text)
    if (!n.ok) return this._reject(n.reason, typeof value?.eventId === 'string' && ENTITY_ID_RE.test(value.eventId) ? value.eventId : null);
    const eventId = n.event.eventId;
    try {
      return await this._ingestOnce(n);
    } catch {
      this.stats.retried++;
    }
    try {
      return await this._ingestOnce(n);   // F8: one retry (every write before the commit marker is idempotent)
    } catch (err) {
      return this._fail(eventId, err);
    }
  }

  /** Never rejects: the scorer itself fails open; anything else is recorded as unavailable with a code. */
  async _scoreModel(eventId, signal) {
    let m;
    try { m = await this.model.score({ signal, eventId }); } catch (err) { m = { version: this.model.version ?? null, value: null, band: null, status: 'unavailable', reason: errorCode(err), ms: null }; }
    if (m.status === 'ok') this.stats.modelScored++; else this.stats.modelUnavailable++;
    return m;
  }

  _fail(eventId, err) {
    const code = errorCode(err);
    this.stats.failed++;
    this.stats.lastFailureCode = code;
    this.log(`[ato] ingest failed for ${eventId ?? 'an unparsed event'}: ${code}`);
    return { status: 'failed', eventId, reason: code };
  }

  async _ingestOnce(n) {
    const e = { ...n.event };
    const eventId = e.eventId;
    const sellerId = n.accountId;
    if (await this.stores.events.get(eventId)) { this.stats.duplicates++; return { status: 'duplicate', eventId }; }
    const identity = await this.identities.get(sellerId);
    if (!identity) return this._reject('unknown_identity', eventId);
    const rep = e.ip ? await this.stores.ipReputation.get(e.ip) : null;
    e.asn = rep?.asn ?? null;
    e.networkType = rep?.networkType ?? null;
    // ATO-4 ruling 13: keyed cross-account keys (HMAC), only while campaign detection runs; the fingerprint is never stored
    if (this.campaigns?.hasher) {
      if (n.fingerprint) e.deviceKey = this.campaigns.hasher.key('device', n.fingerprint);
      const token = e.type === 'BANK_CHANGED' ? e.change?.after?.token : e.type === 'PAYOUT_REQUESTED' ? identity.bank?.token : null;
      if (token) e.bankKey = this.campaigns.hasher.key('bank', token);
    }
    // Plan ATO-3 ruling 12: an account an analyst froze (RECOVERING) records and scores sensitive changes, password-reset
    // completions and payout requests but never applies them (a blocked payout is never paid).
    if (identity.state === 'RECOVERING' && BLOCKED.has(e.type)) e.blocked = RECOVERING_BLOCK;
    let raw = null;
    let signal = null;
    if (SCORED_TYPES.has(e.type)) {
      const { raw: featureRaw = null, signal: featureSignal = null, ...score } = await this.scorer.score(e, sellerId, this.history);
      e.score = score;   // stored without raw / signal: byte-identical to ATO-1 (plan ATO-2 ruling 4; ATO-4 ruling 10)
      raw = featureRaw;  // never stored: handed to the post-commit prevention hook only (the kill chain reads it)
      signal = featureSignal;   // never stored: the model step's input (Task 6)
    } else {
      e.score = null;
    }
    // started before the state change so it overlaps it; its stats count here (a retried ingest scores again: preflight B-m1)
    const modelRun = this.model && e.score ? this._scoreModel(eventId, signal) : null;
    const { deviceNew } = await this._applyState(e, sellerId, identity);
    if (modelRun) e.model = await modelRun;
    const now = new Date(this.clock()).toISOString();
    const stored = { ...e, ingestedAt: now };
    await this.stores.events.insert(stored);
    this.stats.ingested++;
    this.stats.lastEventTs = e.ts;
    this.stats.lastIngestedAt = now;
    if (e.score) { this.latencies.push(e.score.computedMs); if (this.latencies.length > LATENCY_WINDOW) this.latencies.shift(); }
    this._notify(stored, identity, deviceNew);
    const campaign = this.campaigns && e.score ? await this._observeCampaign(stored) : null;
    if (this.prevention && e.score) await this._prevent(stored, raw, eventId, identity.watchUntil ?? null, campaign);
    return { status: 'ingested', eventId, score: e.score };
  }

  /** Never rejects and never waits longer than CAMPAIGN_OBSERVE_MAX_MS (the service has its own tighter bound). */
  async _observeCampaign(stored) {
    let timer;
    try {
      const late = new Promise((resolve) => { timer = setTimeout(() => resolve({ hits: [], status: 'unavailable', reason: 'timeout' }), CAMPAIGN_OBSERVE_MAX_MS); timer.unref?.(); });
      const r = await Promise.race([Promise.resolve().then(() => this.campaigns.observe(stored)), late]);
      this.stats.campaignObserved++;
      if (r?.status !== 'ok') this.stats.campaignUnavailable++;
      if (r?.hits?.length) this.stats.campaignHits++;
      return { hits: Array.isArray(r?.hits) ? r.hits : [], status: r?.status ?? 'unavailable', reason: r?.reason ?? null };
    } catch (err) {
      this.stats.campaignObserved++;
      this.stats.campaignUnavailable++;
      return { hits: [], status: 'unavailable', reason: errorCode(err) };
    } finally {
      clearTimeout(timer);
    }
  }

  /** Hands the committed event to prevention and waits at most preventionTimeoutMs (final fix m8). Never throws. */
  async _prevent(stored, raw, eventId, watchUntil = null, campaign = null) {
    let timer;
    const failed = (err) => { this.stats.preventionFailed++; this.log(`[ato] prevention failed for ${eventId}: ${errorCode(err)}`); };
    try {
      const run = Promise.resolve().then(() => this.prevention.handle(stored, { raw, watchUntil, ...(campaign ? { campaign } : {}) }));
      run.catch(() => {});   // a late failure after a timeout stays isolated (prevention never throws by contract)
      const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve(PREVENTION_TIMEOUT), this.preventionTimeoutMs); timer.unref?.(); });
      if (await Promise.race([run, timeout]) === PREVENTION_TIMEOUT) {
        this.stats.preventionTimeouts++;
        this.log(`[ato] prevention for ${eventId}: prevention_timeout (continues in the background)`);
      }
    } catch (err) {
      failed(err);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Never throws: the notifier hook is synchronous by contract; a throw is counted and logged by code. */
  _notify(stored, identity, deviceNew) {
    if (!this.notifier) return;
    try {
      this.notifier.onAuthEvent(stored, { identityBefore: identity, deviceNew });
    } catch (err) {
      this.stats.notifyFailed++;
      this.log(`[ato] notification hook failed for ${stored.eventId}: ${errorCode(err)}`);
    }
  }

  async _applyState(e, sellerId, identity) {
    const { devices } = this.stores;
    const ts = e.ts;
    let deviceNew = false;
    if (e.deviceId) {
      const existing = await devices.get(e.deviceId);
      const d = existing || { deviceId: e.deviceId, sellerId, firstSeen: ts, lastSeen: ts, loginCount: 0, failedLoginCount: 0, challengeCount: 0, blockCount: 0, firstEventId: e.eventId, runId: e.runId, simulated: e.simulated };
      // New device = the first SUCCESSFUL login from it (a failed login or MFA challenge first must not consume the flag).
      // firstLoginEventId is set once, so a retry of that same event still reports it as new. Notification only; not a scoring input.
      // A row from before this field existed that already counted a login is a known device: backfilled with 'legacy', never new.
      const firstLoginEventId = d.firstLoginEventId ?? (existing && existing.loginCount > 0 ? 'legacy' : (e.type === 'LOGIN_SUCCESS' ? e.eventId : undefined));
      deviceNew = e.type === 'LOGIN_SUCCESS' && firstLoginEventId === e.eventId;
      if (d.lastEventId === e.eventId) { await this._applyRest(e, sellerId, identity); return { deviceNew }; }   // already counted by an earlier attempt
      const next = { ...d, lastEventId: e.eventId, ...(firstLoginEventId ? { firstLoginEventId } : {}) };
      if (e.type === 'LOGIN_SUCCESS') next.loginCount += 1;
      if (e.type === 'LOGIN_FAILED') next.failedLoginCount += 1;
      if (e.type === 'MFA_CHALLENGE_ISSUED') next.challengeCount += 1;
      if (ts > next.lastSeen) next.lastSeen = ts;
      if (ts < next.firstSeen) next.firstSeen = ts;
      next.trust = DeviceStore.trustOf(next);
      await devices.save(next);
    }
    await this._applyRest(e, sellerId, identity);
    return { deviceNew };
  }

  async _applyRest(e, sellerId, identity) {
    const { sessions, journal } = this.stores;
    const ts = e.ts;
    if (e.type === 'LOGIN_SUCCESS' && e.sessionId) {
      const recovering = identity.state === 'RECOVERING';
      await sessions.save({
        sessionId: e.sessionId, sellerId, deviceId: e.deviceId, ip: e.ip, asn: e.asn, networkType: e.networkType, geo: e.geo,
        userAgent: e.userAgent, createdAt: ts, lastSeenAt: ts, status: recovering ? 'REVOKED' : 'ACTIVE', ...(recovering ? { revokedReason: RECOVERING_BLOCK, revokedAt: ts } : {}), riskScore: e.score?.value ?? null,
        riskBand: e.score?.band ?? null, mfaMethod: e.mfaMethod, stepUpSatisfied: false, runId: e.runId, simulated: e.simulated
      });
    } else if (e.sessionId) {
      const s = await sessions.get(e.sessionId);
      if (s) {
        const next = { ...s, lastSeenAt: ts > s.lastSeenAt ? ts : s.lastSeenAt };
        if (e.score && (next.riskScore === null || next.riskScore === undefined || e.score.value > next.riskScore)) { next.riskScore = e.score.value; next.riskBand = e.score.band; }
        if (e.type === 'SESSION_EXPIRED') next.status = 'EXPIRED';
        if (e.type === 'SESSION_REVOKED') next.status = 'REVOKED';
        await sessions.save(next);
      }
    }
    const field = CHANGE_EVENT_FIELDS[e.type];
    if (field && !e.blocked) {
      const after = field === 'mfa' ? { enabled: true, method: e.change.after.method } : e.change.after;
      try {
        await journal.append({ entryId: `JRN-${e.eventId}`, sellerId, field, before: identityFieldValue(field, identity), after, sessionId: e.sessionId, actor: e.sessionId ? 'seller' : 'system', sourceEventId: e.eventId, compensates: null, ts, runId: e.runId, simulated: e.simulated });
      } catch (err) {
        if (err?.code !== 'journal_entry_exists') throw err;   // re-delivery after a partial write: the entry is already there
      }
      await this.identities.applyChange(sellerId, field, e.change.after, ts);
    }
    if (e.type === 'PASSWORD_RESET_COMPLETED' && !e.blocked) await this.identities.setPasswordChangedAt(sellerId, ts);
  }

  async start({ streaming }) {
    await this.stop();
    if (!streaming?.createConsumerGroup) throw Object.assign(new Error('streaming engine unavailable'), { code: 'streaming_unavailable' });
    this.group = streaming.createConsumerGroup(this.groupId, AUTH_TOPIC);
    this.group.addConsumer?.(this.consumerId);
    this.running = true;
    this.pollBackoffMs = 0;
    this.lastPollErrorCode = null;
    this._loggedStep = null;
    this._schedule(this.pollMs);
  }

  /** Self-scheduling loop (no overlapping polls): the next tick is armed only after the current poll settles. */
  _schedule(ms) {
    if (!this.running) return;
    this.timer = setTimeout(() => this._tick(), ms);
    this.timer.unref?.();
  }

  _tick() {
    this.timer = null;
    this.inflight = this._poll().then(
      () => { this.pollBackoffMs = 0; this.lastPollErrorCode = null; this._loggedStep = null; },
      (err) => this._pollFailed(err)
    ).finally(() => {
      this.inflight = null;
      this._schedule(this.pollBackoffMs || this.pollMs);
    });
  }

  /** M2: exponential backoff (pollMs, doubling, capped at 10 s); one log line per backoff step or code change, code only. */
  _pollFailed(err) {
    const code = errorCode(err);
    this.pollBackoffMs = this.pollBackoffMs ? Math.min(this.pollBackoffMs * 2, MAX_POLL_BACKOFF_MS) : this.pollMs;
    this.lastPollErrorCode = code;
    const step = `${this.pollBackoffMs}:${code}`;
    if (step !== this._loggedStep) {
      this._loggedStep = step;
      this.log(`[ato] ingestion poll failed: ${code}`);
    }
  }

  /** M2: stops scheduling at once, waits for an in-flight poll to finish its batch, then releases the consumer group
   *  handle. The engine's group itself is kept: engines cache it per group/topic and reuse it on the next start, so a
   *  disconnect here would break a restart. */
  async stop() {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const group = this.group;
    this.group = null;
    if (this.inflight) await this.inflight;
    group?.removeConsumer?.(this.consumerId);
  }

  async _poll() {
    const group = this.group;
    if (this.busy || !group) return 0;
    this.busy = true;
    let n = 0;
    try {
      const messages = (await group.poll(this.consumerId, this.batch)) || [];
      for (const m of messages) { await this.ingest(m.value); n++; }   // sequential: per-seller order is kept (key = sellerId)
    } finally {
      this.busy = false;
    }
    return n;
  }

  /** F2: the Kafka engine connects its consumer in the background and exposes it as `_kafkaConsumer` once subscribed
   *  (null until then, and forever if the connect failed); the in-process engine's group has no such property. */
  _consumerReady() {
    if (!this.group) return false;
    return '_kafkaConsumer' in this.group ? Boolean(this.group._kafkaConsumer) : true;
  }

  status() {
    const consumerReady = this._consumerReady();
    return {
      topic: AUTH_TOPIC, groupId: this.groupId, consuming: Boolean(this.group && this.running && consumerReady), consumerReady,
      pollBackoffMs: this.pollBackoffMs, lastPollErrorCode: this.lastPollErrorCode,
      ...this.stats, rejectedBy: { ...this.stats.rejectedBy }, latencyMs: percentiles(this.latencies)
    };
  }
}

export function createAtoIngestion({ getDb, getThresholds, weights, scorer, groupId, pollMs, log, clock, preventionTimeoutMs } = {}) {
  const opts = { getDb, accountField: ACCOUNT_FIELD };
  const stores = {
    events: new EventStore(opts), sessions: new SessionStore(opts), devices: new DeviceStore(opts),
    journal: new ChangeJournal({ ...opts, actors: JOURNAL_ACTORS }), ipReputation: new IpReputationStore({ getDb })
  };
  const identities = new IdentityStore({ getDb });
  const history = new AuthHistory({ ...stores, identityOf: (id) => identities.get(id), externalSignals: messagingRestrictions({ getDb }) });
  return new AtoIngestion({
    stores, identities, history,
    scorer: scorer ?? createAtoScorer({ ...(getThresholds ? { getThresholds } : {}), ...(weights ? { weights } : {}) }),
    ...(groupId ? { groupId } : {}), ...(pollMs ? { pollMs } : {}), ...(log ? { log } : {}), ...(clock ? { clock } : {}),
    ...(Number.isFinite(preventionTimeoutMs) && preventionTimeoutMs > 0 ? { preventionTimeoutMs } : {})
  });
}
