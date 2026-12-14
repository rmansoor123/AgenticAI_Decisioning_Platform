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
 * Final fix I4: events written by POST /api/ato/evaluate (AEV-EVAL-) never advance a kill chain (an unauthenticated
 * caller could otherwise open ACCESS on any seller's live chain); they are decided on their own band only.
 * Never throws (failures counted, logged by code). Label-blind. The sweeper (every 10 min) expires due payout holds (each
 * expiry audited as payout_hold_changed, never awaited) and step-up challenges; the executor's would-have rollup is
 * flushed every 5 min and at stop. In ATO-2 every policy is shadow: only would-have records are written live.
 * ATO-3: boot hooks the recovery service's orphaned case-hold backstop into the sweeper (setHoldBackstop); it runs in its own
 * pass, so its failure (counted in sweepFailed) never skips the expiry passes.
 */
import { SessionStore } from '../../agents/core/account-security/sessions.js';
import { StepUpStore, StepUpService } from '../../agents/core/account-security/step-up.js';
import { IdentityStore } from './identity-store.js';
import { PayoutHoldStore } from './payout-holds.js';
import { ActionExecutor, ROLLUP_EVERY_MS } from './executor.js';
import { createKillChainTracker } from './kill-chain.js';
import { ACTION_RULES, effectiveBandOf, firedRules, reasonCode } from './decide.js';
import { ATO_POLICY_IDS } from './policies/ato-pack.js';
import { applyModel } from './model/blend.js';
import { WATCH_CONFIG, applyWatch, isWatched } from './watch.js';
import { CAMPAIGN_CONFIG } from './campaigns/config.js';
import { applyCampaign } from './campaigns/boost.js';
import { ACCOUNT_FIELD, EVALUATE_EVENT_PREFIX, VERDICT_CODE_RE, errorCode } from './constants.js';

export const SWEEP_EVERY_MS = 600000;
/** Re-review R3: bounds on queued prevention work (new events; deferred review decisions are bounded by the reviewer). */
export const QUEUE_LIMITS = Object.freeze({ perSeller: 50, total: 5000 });
export const QUEUE_FULL = 'prevention_queue_full';
export const REVIEWABLE_TYPES = new Set(['LOGIN_SUCCESS', 'PASSWORD_RESET_COMPLETED', 'EMAIL_CHANGED', 'PHONE_CHANGED', 'MFA_RESET', 'BANK_CHANGED', 'PAYOUT_REQUESTED']);
/** The reviewer's verdict grammar (an upper-case action code, as the agent's decision actions are). */
export const REVIEW_VERDICT_RE = VERDICT_CODE_RE;
/** A reviewer reason is accepted only when it already is a code (fix round 1, review I1); anything else is rejected as
 *  REASON_INVALID, never transformed (a slug of free text is still free text and could carry an email). */
export const REVIEW_REASON_RE = /^[a-z0-9_]{1,64}$/;
export const REASON_INVALID = 'reason_invalid';
const REVIEW_STATUSES = new Set(['done', 'skipped']);

/** The review as stored and decided on: status, a well-formed verdict code (else null) and a reason code (else
 *  REASON_INVALID). Anything else the reviewer returns (rationales, explanations) is dropped. */
export function agentReviewOf(review) {
  if (!review || typeof review !== 'object') return null;
  const status = REVIEW_STATUSES.has(review.status) ? review.status : 'invalid';
  const verdict = typeof review.verdict === 'string' && REVIEW_VERDICT_RE.test(review.verdict) ? review.verdict : null;
  const reason = review.reason === undefined || review.reason === null ? null
    : (typeof review.reason === 'string' && REVIEW_REASON_RE.test(review.reason) ? review.reason : REASON_INVALID);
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
  constructor({ tracker, executor, rules = ACTION_RULES, reviewer = null, stepUp = null, holds = null, getRegistry = () => null, clock = Date.now, log = (m) => console.warn(m), queueLimits = QUEUE_LIMITS, watchConfig = WATCH_CONFIG, campaignConfig = CAMPAIGN_CONFIG, onDecision = null }) {
    Object.assign(this, { tracker, executor, rules, reviewer, stepUp, holds, getRegistry, clock, log, watchConfig, campaignConfig, onDecision });
    this.queueLimits = { ...QUEUE_LIMITS, ...queueLimits };
    this.pending = new Map();   // sellerId -> queued (not yet settled) tasks
    this.pendingTotal = 0;
    this.timer = null;
    this.rollupTimer = null;
    this.stopped = false;
    this.sweeping = false;
    this.holdBackstop = null;
    this.queues = new Map();   // sellerId -> tail promise of that seller's serial queue (never rejects)
    this.stats = { handled: 0, chainsAdvanced: 0, reviewsQueued: 0, failed: 0, lastFailureCode: null, holdsExpired: 0, challengesExpired: 0, sweepFailed: 0, queueDropped: 0 };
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
    this.pending.set(key, (this.pending.get(key) ?? 0) + 1);
    this.pendingTotal++;
    const run = prev.then(fn);
    const release = () => {   // registered first on `run`, so the slot is free before the caller's await resumes
      this.pendingTotal--;
      const n = (this.pending.get(key) ?? 1) - 1;
      if (n > 0) this.pending.set(key, n); else this.pending.delete(key);
    };
    const tail = run.then(release, release);
    this.queues.set(key, tail);
    tail.then(() => { if (this.queues.get(key) === tail) this.queues.delete(key); });
    return run;
  }

  handle(event, { raw = null, watchUntil = null, campaign = null } = {}) {
    if (!event?.score) return Promise.resolve(null);
    const key = String(event[ACCOUNT_FIELD] ?? '');
    // Re-review R3: a full queue (per seller or in total) drops this event's prevention step with a code; never waits
    if ((this.pending.get(key) ?? 0) >= this.queueLimits.perSeller || this.pendingTotal >= this.queueLimits.total) {
      this.stats.queueDropped++;
      this.stats.lastFailureCode = QUEUE_FULL;
      this.log(`[ato] prevention for ${event.eventId}: ${QUEUE_FULL}`);
      return Promise.resolve({ skipped: QUEUE_FULL });
    }
    return this._serial(key, () => this._handle(event, raw, watchUntil, campaign));
  }

  async _handle(event, raw, watchUntil = null, campaign = null) {
    try {
      this.stats.handled++;
      const watched = isWatched(watchUntil, event.ts);
      const bands = event.score.bands;
      // Final fix I4: an /evaluate event (unauthenticated caller, chosen device) never advances a kill chain; it is
      // decided on its own band against an empty chain view (still scored and recorded).
      const chain = String(event.eventId).startsWith(EVALUATE_EVENT_PREFIX)
        ? { stage: 'NONE', score: 0, band: 'low', reasons: ['evaluate_path'], startedAt: null }
        : await this.tracker.advance(event, { band: event.score.band, raw, bands });
      if (chain.stage !== 'NONE') this.stats.chainsAdvanced++;
      const base = { eventBand: event.score.band, chainBand: chain.band, chainStage: chain.stage };
      if (effectiveBandOf(base).band === 'grey' && this.reviewer && REVIEWABLE_TYPES.has(event.type)) {
        const key = String(event[ACCOUNT_FIELD] ?? '');
        const onSettled = settledOnce((review) => this._serial(key, () => this._decide(event, chain, base, agentReviewOf(review), watched, campaign)));
        try {
          this.reviewer.enqueue({ event, chain, band: 'grey' }, onSettled);
        } catch (err) {
          // A reviewer that cannot take the job never costs the decision: decide on the score, recording why.
          this.log(`[ato] review enqueue failed for ${event.eventId}: ${errorCode(err)}`);
          if (!onSettled.claim()) return { deferred: true };   // it settled before throwing: that decision stands
          return await this._decide(event, chain, base, { status: 'skipped', verdict: null, reason: 'enqueue_failed' }, watched, campaign);
        }
        this.stats.reviewsQueued++;
        return { deferred: true };
      }
      return await this._decide(event, chain, base, null, watched, campaign);
    } catch (err) {
      return this._failed(event.eventId, err);
    }
  }

  async _decide(event, chain, base, review, watched = false, campaign = null) {
    try {
      // By design the watch runs after the agent review: it can re-raise a reviewer-cleared (ALLOW) event to grey (capped
      // at grey, never high). That is a stricter posture during the 14 days after an unlock; there is no second review.
      const watchedEff = applyWatch(effectiveBandOf({ ...base, review }), { watched, type: event.type, score: event.score.value, bands: event.score.bands, config: this.watchConfig });
      // ATO-4 ruling 11: TS-ATO-MODEL raises only above shadow; its mode comes through the executor (kill switch -> shadow)
      const modelMode = this.executor.modeOf?.(ATO_POLICY_IDS.MODEL)?.mode ?? 'shadow';
      // Like the watch, the boost can re-raise a reviewer-cleared (ALLOW) event to grey (capped at grey) without a second review.
      // ATO-4 ruling 15: watch -> campaign boost -> model blend; the boost is decision-time only (the reviewer condition
      // above is on the unboosted band) and never creates high
      const camp = applyCampaign(watchedEff, { hits: campaign?.hits ?? [], type: event.type, score: event.score.value, bands: event.score.bands, config: this.campaignConfig });
      const eff = { ...applyModel(camp, event.model ?? null, { mode: modelMode }), watchVersion: watchedEff.watchVersion, campaignVersion: camp.campaignVersion, campaignHits: camp.campaignHits };
      if (this.onDecision) { try { this.onDecision(event, { band: eff.band, watched, campaignHits: eff.campaignHits }); } catch { /* evaluation hook: never affects a decision */ } }
      const rules = firedRules(this.rules, { type: event.type, band: eff.band, stage: chain.stage, hasSession: Boolean(event.sessionId) });
      if (!rules.length) return [];
      const reasonCodes = [...new Set([
        ...eff.reasons,
        ...(event.score.critical || []).map(f => `critical_${f}`),
        ...(event.score.factors || []).slice(0, 3).map(f => `factor_${f.feature}`),
        ...(chain.reasons || [])
      ].map(reasonCode))];
      const decision = {
        score: event.score.value, effectiveBand: eff.band, chain: { stage: chain.stage, score: chain.score, startedAt: chain.startedAt ?? null, key: chain.chainKey ?? null, version: chain.configVersion ?? null },
        reasonCodes, agentReview: review ? { status: review.status, verdict: review.verdict ?? null, reason: review.reason ?? null } : null,
        weightsVersion: event.score.weightsVersion, watchVersion: eff.watchVersion, model: eff.model, campaignVersion: eff.campaignVersion, campaignHits: eff.campaignHits
      };
      const out = [];
      for (const rule of rules) {
        const r = await this.executor.execute({ rule, event, decision });
        if (r) out.push(r);
      }
      // After stop finished (an ingestion stop that timed out, or a late review): no rollup timer and no final flush
      // remain, so flush now rather than leave would-have counts buffered.
      if (this.stopped) this._flushRollup();
      return out;
    } catch (err) {
      return this._failed(event.eventId, err);
    }
  }

  _sweepFailed(err) {
    this.stats.sweepFailed++;
    this.log(`[ato] prevention sweep failed: ${errorCode(err)}`);
  }

  /** ATO-3: an async fn the sweeper calls in its own pass (the recovery orphaned case-hold backstop), or null. */
  setHoldBackstop(fn) { this.holdBackstop = typeof fn === 'function' ? fn : null; }

  /** Expires due holds (each audited) and due challenges, in separate passes (one failing never skips the other). A
   *  sweep still in flight makes the next call a no-op (no overlap). */
  async sweep() {
    if (this.sweeping) return;
    this.sweeping = true;
    try {
      const now = new Date(this.clock()).toISOString();
      if (this.holds) {
        try {
          for (const h of await this.holds.expireDue(now)) { this.stats.holdsExpired++; this.executor.auditHoldChange?.(h); }
        } catch (err) { this._sweepFailed(err); }
      }
      if (this.stepUp) {
        try { this.stats.challengesExpired += (await this.stepUp.expireDue(now)).length; } catch (err) { this._sweepFailed(err); }
      }
      if (this.holdBackstop) {
        try { await this.holdBackstop(); } catch (err) { this._sweepFailed(err); }
      }
    } finally {
      this.sweeping = false;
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

  /** Stops the timers, flushes the rollup (so the counts so far survive even if the caller's cap runs out), stops the
   *  reviewer (its pending jobs settle and decide) and waits for in-flight decisions, then flushes once more. One
   *  deadline (now + timeoutMs, wall clock) bounds the reviewer drain and the queue wait together. Never throws. */
  async stop({ timeoutMs = 5000 } = {}) {
    const deadline = Date.now() + Math.max(0, timeoutMs);
    if (this.timer) clearInterval(this.timer);
    if (this.rollupTimer) clearInterval(this.rollupTimer);
    this.timer = null;
    this.rollupTimer = null;
    this._flushRollup();
    let t;
    const cap = new Promise((resolve) => { t = setTimeout(resolve, Math.max(0, deadline - Date.now())); t.unref?.(); });
    try {
      const reviewerStop = Promise.resolve().then(() => this.reviewer?.stop?.({ timeoutMs: Math.max(0, deadline - Date.now()) }))
        .catch((err) => this.log(`[ato] reviewer stop: ${errorCode(err)}`));
      await Promise.race([reviewerStop, cap]);
      await Promise.race([Promise.all([...this.queues.values()]), cap]);
    } finally {
      clearTimeout(t);
      this._flushRollup();
      this.stopped = true;   // from now on every late decision flushes its own counts
    }
  }

  status() {
    const ex = this.executor.status?.() ?? {};
    const rv = this.reviewer?.status?.() ?? null;
    return {
      posture: this.getRegistry() ? 'registry' : 'shadow_fallback',
      killSwitch: typeof this.executor.killSwitchOn === 'function' ? this.executor.killSwitchOn() === true : true,
      handled: this.stats.handled, chainsAdvanced: this.stats.chainsAdvanced, reviewsQueued: this.stats.reviewsQueued,
      decided: ex.decided ?? 0, wouldHave: ex.wouldHave ?? 0, flagged: ex.flagged ?? 0, casesOpened: ex.casesOpened ?? 0, applied: ex.applied ?? 0,
      deduped: ex.deduped ?? 0, notifyFailed: ex.notifyFailed ?? 0, failed: this.stats.failed + (ex.failed ?? 0), lastFailureCode: this.stats.lastFailureCode ?? ex.lastFailureCode ?? null,
      holdsExpired: this.stats.holdsExpired, challengesExpired: this.stats.challengesExpired, sweepFailed: this.stats.sweepFailed,
      queueDropped: this.stats.queueDropped, queueDepth: this.pendingTotal,
      reviews: rv ? { queued: rv.queued ?? 0, inFlight: rv.inFlight ?? 0, done: rv.done ?? 0, skipped: rv.skipped ?? 0, reservedUsd: rv.reservedUsd ?? 0, chargedUsd: rv.chargedUsd ?? 0, hourlyUsed: rv.hourlyUsed ?? 0 } : null,
      reviewSkippedBy: rv?.skippedBy ?? null
    };
  }
}

/** Production wiring. `getControls` must return the real SafetyControls (boot passes the safety runtime's): null while a
 *  registry is present counts as kill switch ON in the executor, so nothing is applied before the safety bootstrap. */
export function createAtoPrevention({ getDb, getRegistry = () => null, getAudit = () => null, getControls = () => null, reviewer = null, onChallengeIssued = null, notifier = null, onDecision = null, clock = Date.now, log = (m) => console.warn(m) }) {
  const opts = { getDb, accountField: ACCOUNT_FIELD };
  const sessions = new SessionStore(opts);
  const stepUp = new StepUpService({ challenges: new StepUpStore(opts), sessions });
  const holds = new PayoutHoldStore({ getDb, clock });
  const executor = new ActionExecutor({ getDb, getRegistry, getAudit, getControls, stepUp, sessions, identities: new IdentityStore({ getDb }), holds, clock, log, onChallengeIssued, notifier });
  return new AtoPrevention({ tracker: createKillChainTracker({ getDb }), executor, reviewer, stepUp, holds, getRegistry, clock, log, onDecision });
}
