// backend/services/ato/prevention.js
/**
 * ATO prevention pipeline (spec §6-§7; plan ATO-2 rulings 5, 8, 12, 14). Called by the ingestion after an event's commit
 * marker (auth_events row) is written, with the event's raw features (never stored):
 *   kill chain advance -> effective band (max of event and chain band; kill-chain-v2 never reaches high without ACCESS)
 *   -> grey and reviewable: asynchronous agent review (the decision waits for the verdict or the skip; ingestion never
 *   waits) -> rules -> executor (policy mode, kill switch).
 * Per-seller serial: the kill-chain tracker is a read-modify-write with no lock (Task 2 carry), so every step for one
 * seller (chain advance and the decision, including a deferred one) runs on that seller's queue; sellers run in parallel.
 * Agent review (controller ruling P0): RAISE-ONLY (BLOCK -> high; ALLOW is recorded and never lowers a band). The review
 * object on decisions and action records keeps only { status, verdict, reason }: a well-formed verdict code and a reason
 * code, never free LLM text.
 * Step-up side effects (StepUpService) happen only inside the executor and only when the policy mode applies the action
 * (block); this module never calls StepUpService.issue()/resolve().
 * Never throws (failures counted, logged by code). Label-blind. The sweeper (every 10 min) expires due payout holds (each
 * expiry audited as payout_hold_changed, never awaited) and step-up challenges; the executor's would-have rollup is
 * flushed every 5 min and at stop. In ATO-2 every policy is shadow: only would-have records are written live.
 */
import { SessionStore } from '../../agents/core/account-security/sessions.js';
import { StepUpStore, StepUpService } from '../../agents/core/account-security/step-up.js';
import { IdentityStore } from './identity-store.js';
import { PayoutHoldStore } from './payout-holds.js';
import { ActionExecutor, ROLLUP_EVERY_MS } from './executor.js';
import { createKillChainTracker } from './kill-chain.js';
import { ACTION_RULES, effectiveBandOf, firedRules, reasonCode } from './decide.js';
import { ACCOUNT_FIELD, errorCode } from './constants.js';

export const SWEEP_EVERY_MS = 600000;
export const REVIEWABLE_TYPES = new Set(['LOGIN_SUCCESS', 'PASSWORD_RESET_COMPLETED', 'EMAIL_CHANGED', 'PHONE_CHANGED', 'MFA_RESET', 'BANK_CHANGED', 'PAYOUT_REQUESTED']);
/** The reviewer's verdict grammar (an upper-case action code, as the agent's decision actions are). */
export const REVIEW_VERDICT_RE = /^[A-Z_]{1,20}$/;
const REVIEW_STATUSES = new Set(['done', 'skipped']);

/** The review as stored and decided on: status, a well-formed verdict code (else null) and a reason code. Anything else
 *  the reviewer returns (rationales, explanations) is dropped. */
export function agentReviewOf(review) {
  if (!review || typeof review !== 'object') return null;
  const status = REVIEW_STATUSES.has(review.status) ? review.status : 'invalid';
  const verdict = typeof review.verdict === 'string' && REVIEW_VERDICT_RE.test(review.verdict) ? review.verdict : null;
  const reason = review.reason === undefined || review.reason === null ? null : (reasonCode(review.reason) || null);
  return { status, verdict, reason };
}

/** onSettled is honoured exactly once (reviewer contract); `claim()` takes the single slot without settling (true when
 *  it was still free), so a failing enqueue that already settled is never decided twice. */
const settledOnce = (fn) => {
  let done = false;
  const settle = (review) => {
    if (done) return Promise.resolve(null);
    done = true;
    return fn(review);
  };
  settle.claim = () => (done ? false : (done = true));
  return settle;
};

export class AtoPrevention {
  constructor({ tracker, executor, rules = ACTION_RULES, reviewer = null, stepUp = null, holds = null, getRegistry = () => null, clock = Date.now, log = (m) => console.warn(m) }) {
    Object.assign(this, { tracker, executor, rules, reviewer, stepUp, holds, getRegistry, clock, log });
    this.timer = null;
    this.rollupTimer = null;
    this.queues = new Map();   // sellerId -> tail promise of that seller's serial queue (never rejects)
    this.stats = { handled: 0, chainsAdvanced: 0, reviewsQueued: 0, failed: 0, lastFailureCode: null, holdsExpired: 0, challengesExpired: 0, sweepFailed: 0 };
  }

  _failed(eventId, err) {
    this.stats.failed++;
    this.stats.lastFailureCode = errorCode(err);
    this.log(`[ato] prevention failed for ${eventId}: ${errorCode(err)}`);
    return null;
  }

  /** Runs fn after every earlier task of the same seller settled. fn never throws (each step catches its own errors). */
  _serial(key, fn) {
    const prev = this.queues.get(key) ?? Promise.resolve();
    const run = prev.then(fn);
    const tail = run.then(() => {}, () => {});
    this.queues.set(key, tail);
    tail.then(() => { if (this.queues.get(key) === tail) this.queues.delete(key); });
    return run;
  }

  handle(event, { raw = null } = {}) {
    if (!event?.score) return Promise.resolve(null);
    return this._serial(String(event[ACCOUNT_FIELD] ?? ''), () => this._handle(event, raw));
  }

  async _handle(event, raw) {
    try {
      this.stats.handled++;
      const bands = event.score.bands;
      const chain = await this.tracker.advance(event, { band: event.score.band, raw, bands });
      if (chain.stage !== 'NONE') this.stats.chainsAdvanced++;
      const base = { eventBand: event.score.band, chainBand: chain.band, chainStage: chain.stage };
      if (effectiveBandOf(base).band === 'grey' && this.reviewer && REVIEWABLE_TYPES.has(event.type)) {
        const key = String(event[ACCOUNT_FIELD] ?? '');
        const onSettled = settledOnce((review) => this._serial(key, () => this._decide(event, chain, base, agentReviewOf(review))));
        try {
          this.reviewer.enqueue({ event, chain, band: 'grey' }, onSettled);
        } catch (err) {
          // A reviewer that cannot take the job never costs the decision: decide on the score, recording why.
          this.log(`[ato] review enqueue failed for ${event.eventId}: ${errorCode(err)}`);
          if (!onSettled.claim()) return { deferred: true };   // it settled before throwing: that decision stands
          return await this._decide(event, chain, base, { status: 'skipped', verdict: null, reason: 'enqueue_failed' });
        }
        this.stats.reviewsQueued++;
        return { deferred: true };
      }
      return await this._decide(event, chain, base, null);
    } catch (err) {
      return this._failed(event.eventId, err);
    }
  }

  async _decide(event, chain, base, review) {
    try {
      const eff = effectiveBandOf({ ...base, review });
      const rules = firedRules(this.rules, { type: event.type, band: eff.band, stage: chain.stage, hasSession: Boolean(event.sessionId) });
      if (!rules.length) return [];
      const reasonCodes = [...new Set([
        ...eff.reasons,
        ...(event.score.critical || []).map(f => `critical_${f}`),
        ...(event.score.factors || []).slice(0, 3).map(f => `factor_${f.feature}`),
        ...(chain.reasons || [])
      ].map(reasonCode))];
      const decision = {
        score: event.score.value, effectiveBand: eff.band, chain: { stage: chain.stage, score: chain.score, startedAt: chain.startedAt ?? null },
        reasonCodes, agentReview: review ? { status: review.status, verdict: review.verdict ?? null, reason: review.reason ?? null } : null,
        weightsVersion: event.score.weightsVersion
      };
      const out = [];
      for (const rule of rules) {
        const r = await this.executor.execute({ rule, event, decision });
        if (r) out.push(r);
      }
      return out;
    } catch (err) {
      return this._failed(event.eventId, err);
    }
  }

  async sweep() {
    const now = new Date(this.clock()).toISOString();
    try {
      if (this.holds) for (const h of await this.holds.expireDue(now)) { this.stats.holdsExpired++; this.executor.auditHoldChange?.(h); }
      if (this.stepUp) this.stats.challengesExpired += (await this.stepUp.expireDue(now)).length;
    } catch (err) {
      this.stats.sweepFailed++;
      this.log(`[ato] prevention sweep failed: ${errorCode(err)}`);
    }
  }

  _flushRollup() {
    try { this.executor.flushRollup?.(); } catch (err) { this.log(`[ato] rollup flush failed: ${errorCode(err)}`); }
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => { void this.sweep(); }, SWEEP_EVERY_MS);
    this.timer.unref?.();
    this.rollupTimer = setInterval(() => this._flushRollup(), ROLLUP_EVERY_MS);
    this.rollupTimer.unref?.();
  }

  /** Stops the timers, the reviewer (its pending jobs settle and decide), waits for in-flight decisions (bounded by
   *  timeoutMs), then flushes the would-have rollup once more. Never throws. */
  async stop({ timeoutMs = 5000 } = {}) {
    if (this.timer) clearInterval(this.timer);
    if (this.rollupTimer) clearInterval(this.rollupTimer);
    this.timer = null;
    this.rollupTimer = null;
    try { await this.reviewer?.stop?.({ timeoutMs }); } catch (err) { this.log(`[ato] reviewer stop: ${errorCode(err)}`); }
    let t;
    const cap = new Promise((resolve) => { t = setTimeout(resolve, timeoutMs); t.unref?.(); });
    await Promise.race([Promise.all([...this.queues.values()]), cap]);
    clearTimeout(t);
    this._flushRollup();
  }

  status() {
    const ex = this.executor.status?.() ?? {};
    const rv = this.reviewer?.status?.() ?? null;
    return {
      posture: this.getRegistry() ? 'registry' : 'shadow_fallback',
      handled: this.stats.handled, chainsAdvanced: this.stats.chainsAdvanced, reviewsQueued: this.stats.reviewsQueued,
      decided: ex.decided ?? 0, wouldHave: ex.wouldHave ?? 0, flagged: ex.flagged ?? 0, casesOpened: ex.casesOpened ?? 0, applied: ex.applied ?? 0,
      deduped: ex.deduped ?? 0, failed: this.stats.failed + (ex.failed ?? 0), lastFailureCode: this.stats.lastFailureCode ?? ex.lastFailureCode ?? null,
      holdsExpired: this.stats.holdsExpired, challengesExpired: this.stats.challengesExpired, sweepFailed: this.stats.sweepFailed,
      reviews: rv ? { queued: rv.queued ?? 0, inFlight: rv.inFlight ?? 0, done: rv.done ?? 0, skipped: rv.skipped ?? 0, reservedUsd: rv.reservedUsd ?? 0, hourlyUsed: rv.hourlyUsed ?? 0 } : null,
      reviewSkippedBy: rv?.skippedBy ?? null
    };
  }
}

/** Production wiring. `getControls` must return the real SafetyControls (boot passes the safety runtime's): null while a
 *  registry is present counts as kill switch ON in the executor, so nothing is applied before the safety bootstrap. */
export function createAtoPrevention({ getDb, getRegistry = () => null, getAudit = () => null, getControls = () => null, reviewer = null, onChallengeIssued = null, clock = Date.now, log = (m) => console.warn(m) }) {
  const opts = { getDb, accountField: ACCOUNT_FIELD };
  const sessions = new SessionStore(opts);
  const stepUp = new StepUpService({ challenges: new StepUpStore(opts), sessions });
  const holds = new PayoutHoldStore({ getDb, clock });
  const executor = new ActionExecutor({ getDb, getRegistry, getAudit, getControls, stepUp, sessions, identities: new IdentityStore({ getDb }), holds, clock, log, onChallengeIssued });
  return new AtoPrevention({ tracker: createKillChainTracker({ getDb }), executor, reviewer, stepUp, holds, getRegistry, clock, log });
}
