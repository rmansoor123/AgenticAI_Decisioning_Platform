// backend/services/payments/ingestion.js
/**
 * Kafka payments.checkout + payments.issuer -> pay_cards / pay_scores / pay_checkouts (plan P1 rulings 3, 6, 9, 11, 12).
 * Checkout order: validate (PAN guard first, strict keys) -> BIN table -> duplicate / conflict check -> card upsert ->
 * score (reads earlier rows only; a checkout with an agentRequestRef gets the raise-only agent-trust overlay, plan K2) -> pay_scores -> pay_checkouts LAST (the commit marker) -> risk event (high/critical)
 * -> prevention pass 1 admitted (P2; ingestion waits for the synchronous admission only, final fix I1; the issuer merge
 * into a committed checkout admits the liability settle the same way).
 * Issuer events merge into the checkout row; one that arrives first creates a stub the checkout merges into. One serial
 * loop (the domain-neutral createSerialPollLoop) polls both consumer groups, so the two writers never interleave. Never throws; a failed attempt is retried once
 * and then counted (failed, lastFailureCode). Logs carry an event id and a code only (no payload, no card or address data,
 * no IP). The raw IP and device fingerprint exist only in memory: they are keyed (HMAC) and dropped.
 */
import { normalizeCheckoutEvent, normalizeIssuerEvent, assertNoAddressShape } from '../../agents/core/payment-risk/event-schema.js';
import { createKeyedHasher } from '../../agents/core/payment-risk/hashing.js';
import { applyAgentOverlay, normalizeAgentTrust, UNAVAILABLE_TRUST } from '../../agents/core/payment-risk/agent-trust.js';
import { percentiles } from '../../agents/core/account-security/stats.js';
import { ENTITY_ID_RE } from '../../agents/core/account-security/event-schema.js';
import { createSerialPollLoop, DEFAULT_MAX_BACKOFF_MS } from '../../agents/core/payment-risk/poll-loop.js';
import { findPanLike } from '../../agents/core/payment-risk/pan-guard.js';
import { CHECKOUT_TOPIC, ISSUER_TOPIC, INGESTION_GROUP, ACCOUNT_FIELD, BUYER_ID_RE, PREVENTION_TIMEOUT_MS, CODE_RE, errorCode } from './constants.js';
import { BANDS as MODEL_BANDS } from '../../agents/core/payment-risk/bands.js';
import { binInfo } from './bins.js';
import { CheckoutStore, ScoreStore, CardStore } from './stores.js';
import { CheckoutHistory } from './history.js';
import { AtoLinkage } from './ato-linkage.js';
import { createPaymentsScorer } from './scoring.js';
import { createRiskEventWriter } from './risk-events.js';

const LATENCY_WINDOW = 1000;
/** Plan P4 ruling 12: a backstop only. The hook bounds itself (counters 50 ms); this keeps a misbehaving hook from ever
 *  stalling a checkout. */
export const INTELLIGENCE_TIMEOUT_MS = 250;
/** Plan K2 Task 5: how long a checkout with an agent reference waits for its trust result. */
export const AGENT_TRUST_TIMEOUT_MS = 250;
/** One serial loop scores every checkout, so a resolver that hangs must not be waited for again and again: after `failuresToOpen`
 *  timeouts or errors in a row it is not called for `cooldownMs`, then once as a probe. At most `maxPending` calls are unsettled
 *  at any time (an abandoned call may still hold a database connection). */
export const AGENT_TRUST_GUARD = Object.freeze({ failuresToOpen: 3, cooldownMs: 30000, maxPending: 2 });
/** The resolver compares cents of this currency only. */
const AGENT_TRUST_CURRENCY = 'USD';
/** What KYA observes of an agent checkout (plan K3 ruling S1): hashes, the issuer range and item facts. No token, last4, IP,
 *  account or billing data. */
const purchaseOf = (e) => ({
  ts: e.ts ?? null, instrument: e.card?.fingerprint ?? null, issuerRange: e.card?.bin ?? null, device: e.deviceKey ?? null, destination: e.shipping?.hash ?? null,
  units: e.items?.count ?? null, resale: e.items?.resaleClass === 'high'
});
const TOPICS = Object.freeze([CHECKOUT_TOPIC, ISSUER_TOPIC]);

function parseValue(raw) {
  if (typeof raw !== 'string') return raw;
  try { return JSON.parse(raw); } catch { return raw; }
}
/** The one echo rule for untrusted ids (M1, M7): a well-formed, address-free id that the core PAN guard passes (the single
 *  digit-run rule), else null. Every result and log line that carries an event id goes through it. */
const cleanId = (id) => (typeof id === 'string' && ENTITY_ID_RE.test(id) && assertNoAddressShape(id) && findPanLike(id) === null ? id : null);
const safeEventId = (v) => cleanId(v?.eventId);
const storedIssuer = (i) => ({ eventId: i.eventId, ts: i.ts, decision: i.decision, responseCode: i.responseCode, threeDS: i.threeDS, liabilityShift: i.liabilityShift });

export function toStoredCheckout(e, issuer, ingestedAt) {
  return {
    checkoutId: e.checkoutId, eventId: e.eventId, ts: e.ts, runId: e.runId, simulated: true, buyerId: e.accountId,
    accountCreatedAt: e.account.createdAt, accountCountry: e.account.country, merchantId: e.merchantId,
    cardToken: e.card.token, cardFingerprint: e.card.fingerprint, bin: e.card.bin, last4: e.card.last4,
    cardBrand: e.cardInfo.brand, cardType: e.cardInfo.type, cardCountry: e.cardInfo.country,
    deviceKey: e.deviceKey, ipKey: e.ipKey, ipCountry: e.network.ipCountry, networkType: e.network.networkType,
    billingHash: e.billing.hash, billingCountry: e.billing.country, shippingHash: e.shipping.hash, shippingCountry: e.shipping.country,
    amount: e.amount, currency: e.currency, itemCount: e.items.count, resaleClass: e.items.resaleClass, channel: e.channel,
    issuer: issuer ?? null, ingestedAt, ...(e.agentRequestRef === undefined ? {} : { agentRequestRef: e.agentRequestRef })
  };
}

export class PaymentsIngestion {
  constructor({ stores, history, scorer, hasher, riskEvents, linkage = null, model = null, intelligence = null, intelligenceTimeoutMs = INTELLIGENCE_TIMEOUT_MS, getAgentTrust = null, agentTrustTimeoutMs = AGENT_TRUST_TIMEOUT_MS, groupId = INGESTION_GROUP, consumerId = `payments-ingestion-${process.pid}`, pollMs = 250, batch = 50, clock = Date.now, log = (m) => console.warn(m), preventionTimeoutMs = PREVENTION_TIMEOUT_MS }) {
    Object.assign(this, { stores, history, scorer, hasher, riskEvents, linkage, model, intelligence, intelligenceTimeoutMs, getAgentTrust, agentTrustTimeoutMs, groupId, consumerId, pollMs, batch, clock, log, preventionTimeoutMs });
    this.prevention = null;
    this.trustGuard = { failures: 0, openUntil: null, probing: false, pending: 0 };
    this.groups = [];
    this.loop = createSerialPollLoop({ tick: () => this._poll(), backoff: { maxMs: DEFAULT_MAX_BACKOFF_MS }, logPrefix: '[payments] ingestion', log: (m) => this.log(m) });
    this.latencies = [];
    this.stats = { received: 0, ingested: 0, issuerIngested: 0, issuerPending: 0, duplicates: 0, rejected: 0, failed: 0, retried: 0, riskEvents: 0, riskEventsCapped: 0, riskEventsFailed: 0, linkageUnavailable: 0, issuerMismatchDropped: 0, preventionTimeouts: 0, preventionFailed: 0, agentTrustUnavailable: 0, agentTrustTimeouts: 0, rejectedBy: {}, lastEventTs: null, lastIngestedAt: null, lastFailureCode: null };
  }

  _reject(reason, eventId) {
    this.stats.rejected++;
    this.stats.rejectedBy[reason] = (this.stats.rejectedBy[reason] || 0) + 1;
    return { status: 'rejected', eventId: cleanId(eventId), reason };
  }

  _fail(eventId, err) {
    const code = errorCode(err);
    const id = cleanId(eventId);
    this.stats.failed++;
    this.stats.lastFailureCode = code;
    this.log(`[payments] ingest failed for ${id ?? 'an unparsed event'}: ${code}`);
    return { status: 'failed', eventId: id, reason: code };
  }

  async ingest(topic, raw) {
    this.stats.received++;
    if (!TOPICS.includes(topic)) return this._reject('unknown_topic', null);
    const value = parseValue(raw);
    const isCheckout = topic === CHECKOUT_TOPIC;
    let n;
    try {
      n = isCheckout ? normalizeCheckoutEvent(value, { accountField: ACCOUNT_FIELD }) : normalizeIssuerEvent(value, { accountField: ACCOUNT_FIELD });
    } catch (err) {
      return this._fail(null, err);
    }
    if (!n.ok) return this._reject(n.reason, n.reason === 'pan_like_value' ? null : safeEventId(value));
    if (!BUYER_ID_RE.test(n.event.accountId)) return this._reject('account_id', n.event.eventId);   // A18
    const info = isCheckout ? binInfo(n.event.card.bin) : null;
    if (isCheckout && !info) return this._reject('unknown_bin', n.event.eventId);
    const once = () => (isCheckout ? this._checkoutOnce(n, info) : this._issuerOnce(n.event));
    try {
      return await once();
    } catch {
      this.stats.retried++;
    }
    try {
      return await once();   // one retry: every write before the commit marker is safe to repeat
    } catch (err) {
      return this._fail(n.event.eventId, err);
    }
  }

  async _checkoutOnce({ event, transient }, info) {
    const existing = await this.stores.checkouts.get(event.checkoutId);
    if (existing?.eventId) {
      if (existing.eventId === event.eventId) {
        this.stats.duplicates++;
        // M2: the commit marker may have landed without its risk event (crash, timeout, cap). The write is idempotent by id.
        const stored = await this.stores.scores.get(event.checkoutId);
        if (stored) await this._riskEvent(existing, stored);
        return { status: 'duplicate', eventId: cleanId(event.eventId) };
      }
      return this._reject('checkout_conflict', event.eventId);
    }
    // M4: an issuer stub that does not match this checkout (account or run) is dropped and counted; it never denies scoring.
    const stub = existing && existing.buyerId === event.accountId && existing.runId === event.runId ? existing : null;
    if (existing && !stub) this.stats.issuerMismatchDropped++;
    const e = { ...event, cardInfo: { brand: info.brand, type: info.type, country: info.country }, deviceKey: this.hasher.hash('device', transient.deviceFingerprint), ipKey: this.hasher.hash('ip', transient.ip) };
    await this.stores.cards.upsert({ cardToken: e.card.token, fingerprint: e.card.fingerprint, bin: e.card.bin, last4: e.card.last4, brand: info.brand, type: info.type, country: info.country, ts: e.ts, runId: e.runId, simulated: true });
    const { raw, signal, ...base } = await this.scorer.score(e, this.history, { ip: transient.ip });
    const score = e.agentRequestRef ? await this._withAgentTrust(base, e) : base;   // `raw` and `signal` stay as scored
    if (score.inputsUnavailable?.includes('ato_linkage')) this.stats.linkageUnavailable++;
    // Plan P4 rulings 9, 12: one bounded, parallel step. The model never throws (fail-open) and is bounded by the scorer's own
    // timeout; the deterministic fields are stored unchanged, the model result is one sibling key. The intelligence hook sees
    // the enriched event (keyed deviceKey / ipKey; the raw IP and device fingerprint are only in `transient`, never on `e`)
    // and answers codes only; any failure is null (no hit), never a failed ingest.
    const [model, campaign] = await Promise.all([
      this.model ? this._modelScore(signal, e.checkoutId) : null,
      this.intelligence ? this._observeIntelligence(e) : null
    ]);
    await this.stores.scores.put({ checkoutId: e.checkoutId, ts: e.ts, runId: e.runId, simulated: true, merchantId: e.merchantId, ...score, ...(model ? { model } : {}) });
    const now = new Date(this.clock()).toISOString();
    const row = toStoredCheckout(e, stub?.issuer ?? null, now);
    await this.stores.checkouts.put(row);   // the commit marker (ruling 11)
    this.stats.ingested++;
    this.stats.lastEventTs = e.ts;
    this.stats.lastIngestedAt = now;
    if (Number.isFinite(score.computedMs)) { this.latencies.push(score.computedMs); if (this.latencies.length > LATENCY_WINDOW) this.latencies.shift(); }
    await this._riskEvent(row, score);
    await this._prevent((p) => p.admitCheckout({ checkout: row, score, raw, model, campaign }), e.eventId);   // pass 1 admitted after the commit marker (ruling 9, I1)
    return { status: 'ingested', eventId: cleanId(e.eventId), checkoutId: e.checkoutId, band: score.band };
  }

  /** Plan K2 Task 5: the score with the agent-trust overlay. Without a usable trust result it counts as unverified. */
  async _withAgentTrust(base, e) {
    const trust = await this._agentTrust(e);
    if (trust) return applyAgentOverlay(base, trust);
    this.stats.agentTrustUnavailable++;
    return applyAgentOverlay({ ...base, inputsUnavailable: [...(base.inputsUnavailable ?? []), 'agent_trust'] }, UNAVAILABLE_TRUST);
  }

  /** The normalized trust result behind the checkout's reference, or null: no resolver, a call the guard refuses, no
   *  answer within agentTrustTimeoutMs, a failure or a malformed answer. Never throws. The merchant is always sent: a valid
   *  reference is worth nothing at another one. */
  async _agentTrust(e) {
    if (!this.getAgentTrust || !e.merchantId || e.currency !== AGENT_TRUST_CURRENCY) return null;
    const query = { requestRef: e.agentRequestRef, checkoutId: e.checkoutId, amountCents: Math.round(e.amount * 100), runId: e.runId, merchantId: e.merchantId, purchase: purchaseOf(e) };
    const g = this.trustGuard;
    if (this._trustCallsRefused()) return null;
    const probe = g.openUntil !== null;
    if (probe) g.probing = true;
    g.pending++;
    let timer;
    const work = Promise.resolve().then(() => this.getAgentTrust(query)).then((answer) => ({ answer }), () => ({ failed: true })).then((r) => { g.pending--; return r; });
    const late = new Promise((resolve) => { timer = setTimeout(() => resolve({ failed: true, timeout: true }), this.agentTrustTimeoutMs); timer.unref?.(); });
    const r = await Promise.race([work, late]);
    clearTimeout(timer);
    if (probe) g.probing = false;
    if (r.timeout) this.stats.agentTrustTimeouts++;
    if (r.failed) { this._trustFailed(); return null; }
    g.failures = 0;   // any answer, null and malformed ones too: the resolver is alive
    if (g.openUntil !== null) { g.openUntil = null; this.log('[payments] agent trust guard closed'); }
    try { return normalizeAgentTrust(r.answer); } catch { return null; }
  }

  _trustFailed() {
    const g = this.trustGuard;
    if (++g.failures < AGENT_TRUST_GUARD.failuresToOpen) return;
    if (g.openUntil === null) this.log('[payments] agent trust guard open: consecutive_failures');
    g.openUntil = this.clock() + AGENT_TRUST_GUARD.cooldownMs;
  }

  /** AGENT_TRUST_GUARD: true while a checkout with a reference is scored without asking. */
  _trustCallsRefused() {
    const g = this.trustGuard;
    return g.pending >= AGENT_TRUST_GUARD.maxPending || g.probing || (g.openUntil !== null && this.clock() < g.openUntil);
  }

  /** The stored model result: exactly { version, value, band, status, reason, ms } with codes only. A scorer that throws or
   *  answers garbage is 'unavailable' (reason error / bad_output): the deterministic score always stands (ruling 9). */
  async _modelScore(signal, checkoutId) {
    let r;
    try { r = await this.model.score({ signal, checkoutId }); } catch { r = { status: 'unavailable', reason: 'error' }; }
    const code = (v) => (typeof v === 'string' && CODE_RE.test(v) ? v : null);
    const version = code(r?.version) ?? code(this.model.version);
    if (r?.status === 'ok' && Number.isFinite(r.value) && MODEL_BANDS.includes(r.band)) return { version, value: r.value, band: r.band, status: 'ok', reason: null, ms: Number.isFinite(r.ms) ? r.ms : null };
    return { version, value: null, band: null, status: 'unavailable', reason: r?.status === 'unavailable' ? (code(r.reason) ?? 'error') : 'bad_output', ms: Number.isFinite(r?.ms) ? r.ms : null };
  }

  /** The hook result or null: never throws (a synchronous throw included), never waits past intelligenceTimeoutMs. */
  async _observeIntelligence(e) {
    let timer;
    const work = Promise.resolve().then(() => this.intelligence.observe(e)).catch(() => null);
    const late = new Promise((resolve) => { timer = setTimeout(() => resolve(null), this.intelligenceTimeoutMs); timer.unref?.(); });
    try { return (await Promise.race([work, late])) ?? null; } finally { clearTimeout(timer); }
  }

  async _issuerOnce(i) {
    const existing = await this.stores.checkouts.get(i.checkoutId);
    if (existing?.issuer) {
      if (existing.issuer.eventId === i.eventId) {
        this.stats.duplicates++;
        // Review M1: the merge may have committed without its settle (crash, retry after a lost ack). settleLiability only
        // touches 'pending' rows, so re-driving it on a redelivery is idempotent. A stub (no checkout yet) never settles.
        if (existing.eventId) await this._prevent((p) => p.admitIssuer(existing), i.eventId);
        return { status: 'duplicate', eventId: cleanId(i.eventId) };
      }
      return this._reject('issuer_conflict', i.eventId);
    }
    if (existing && existing.buyerId !== i.accountId) return this._reject('issuer_account_mismatch', i.eventId);
    if (existing && existing.runId !== i.runId) return this._reject('issuer_run_mismatch', i.eventId);
    const next = existing
      ? { ...existing, issuer: storedIssuer(i) }
      : { checkoutId: i.checkoutId, runId: i.runId, simulated: true, buyerId: i.accountId, pendingCheckout: true, issuer: storedIssuer(i) };
    await this.stores.checkouts.put(next);
    if (existing?.eventId) await this._prevent((p) => p.admitIssuer(next), i.eventId);   // admits the pending-liability settle (ruling 5); a stub never does
    if (existing) this.stats.issuerIngested++; else this.stats.issuerPending++;
    return { status: existing ? 'ingested' : 'pending', eventId: cleanId(i.eventId), checkoutId: i.checkoutId };
  }

  /** Plan P2 ruling 9: the prevention pipeline (null = off). Set by boot BEFORE ingestion.start (A6), so no checkout polled
   *  at start is committed without its pass-1 decision. */
  setPrevention(prevention) { this.prevention = prevention ?? null; }

  /** Runs one prevention hand-off; never throws, never fails the ingest. Final fix I1: the hand-off is the synchronous
   *  admission (breaker check + enqueue into the executor FIFO: admitCheckout / admitIssuer), so ingestion never waits for
   *  prevention's database work; the step runs in the background (prevention counts its own failures and latency). The
   *  preventionTimeoutMs bound stays as a backstop for a hand-off that does not return. At-most-once: a crash after the
   *  commit marker loses the decision. */
  async _prevent(step, eventId) {
    const p = this.prevention;
    if (!p) return;
    let timer;
    const run = Promise.resolve().then(() => step(p)).then(() => 'done', (err) => {
      this.stats.preventionFailed++;
      this.log(`[payments] prevention failed for ${cleanId(eventId) ?? 'an event'}: ${errorCode(err)}`);
      return 'failed';
    });
    const r = await Promise.race([run, new Promise((resolve) => { timer = setTimeout(() => resolve('timeout'), this.preventionTimeoutMs); timer.unref?.(); })]);
    clearTimeout(timer);
    if (r === 'timeout') { this.stats.preventionTimeouts++; this.log(`[payments] prevention_timeout for ${cleanId(eventId) ?? 'an event'}`); }
  }

  /** Never throws: a risk-event failure is counted and logged by code; the checkout stays committed. */
  async _riskEvent(row, score) {
    try {
      const r = await this.riskEvents.write({ checkout: row, score });
      if (r === 'written') this.stats.riskEvents++;
      else if (r === 'capped') this.stats.riskEventsCapped++;
    } catch (err) {
      this.stats.riskEventsFailed++;
      this.log(`[payments] risk event failed for ${cleanId(row.eventId) ?? 'a checkout'}: ${errorCode(err)}`);
    }
  }

  async start({ streaming }) {
    await this.stop();
    if (!streaming?.createConsumerGroup) throw Object.assign(new Error('streaming engine unavailable'), { code: 'streaming_unavailable' });
    this.groups = TOPICS.map((topic) => {
      const group = streaming.createConsumerGroup(this.groupId, topic);
      group.addConsumer?.(this.consumerId);
      return { topic, group };
    });
    this.loop.start(this.pollMs);
  }

  async stop() {
    await this.loop.stop();   // no further tick, waits for the one in flight (A5)
    const groups = this.groups;
    this.groups = [];
    for (const { group } of groups) group?.removeConsumer?.(this.consumerId);
  }

  /** One serial pass: checkout group, then issuer group (ruling 6: the two writers never interleave). */
  async _poll() {
    const groups = this.groups;
    let n = 0;
    for (const { topic, group } of groups) {
      const messages = (await group.poll(this.consumerId, this.batch)) || [];
      for (const m of messages) {
        try { await this.ingest(topic, m?.value); } catch { this.stats.failed++; }   // M5: one bad message never aborts the batch
        n++;
      }
    }
    return n;
  }

  _consumerReady() {
    if (!this.groups.length) return false;
    return this.groups.every(({ group }) => ('_kafkaConsumer' in group ? Boolean(group._kafkaConsumer) : true));
  }

  status() {
    const consumerReady = this._consumerReady();
    const { running, backoffMs, lastErrorCode } = this.loop.status();
    return {
      checkoutTopic: CHECKOUT_TOPIC, issuerTopic: ISSUER_TOPIC, groupId: this.groupId, keyId: this.hasher.keyId,
      consuming: Boolean(this.groups.length && running && consumerReady), consumerReady, pollBackoffMs: backoffMs, lastPollErrorCode: lastErrorCode,
      ...this.stats, agentTrustGuardOpen: this.trustGuard.openUntil !== null || this._trustCallsRefused(),   // open until a good answer closes it
      rejectedBy: { ...this.stats.rejectedBy }, latencyMs: percentiles(this.latencies), ...(this.linkage?.status?.() || {})
    };
  }
}

export function createPaymentsIngestion({ getDb, secret, scorer = null, weights = null, groupId, pollMs, log, clock, riskEventsEnabled = true, linkage, preventionTimeoutMs, model = null, intelligence = null, intelligenceTimeoutMs, getAgentTrust = null, agentTrustTimeoutMs } = {}) {
  const hasher = createKeyedHasher(secret);   // throws hash_key_invalid
  const stores = { checkouts: new CheckoutStore({ getDb }), scores: new ScoreStore({ getDb }), cards: new CardStore({ getDb }) };
  const atoLinkage = linkage === undefined ? new AtoLinkage({ getDb }) : linkage;
  return new PaymentsIngestion({
    stores, hasher, linkage: atoLinkage, history: new CheckoutHistory({ checkouts: stores.checkouts, linkage: atoLinkage }),
    scorer: scorer ?? createPaymentsScorer(weights ? { weights } : {}),
    riskEvents: createRiskEventWriter({ getDb, ...(clock ? { clock } : {}), enabled: riskEventsEnabled }),
    ...(groupId ? { groupId } : {}), ...(pollMs ? { pollMs } : {}), ...(log ? { log } : {}), ...(clock ? { clock } : {}), ...(preventionTimeoutMs ? { preventionTimeoutMs } : {}),
    ...(model ? { model } : {}), ...(intelligence ? { intelligence } : {}), ...(intelligenceTimeoutMs ? { intelligenceTimeoutMs } : {}),
    ...(getAgentTrust ? { getAgentTrust } : {}), ...(agentTrustTimeoutMs ? { agentTrustTimeoutMs } : {})
  });
}
