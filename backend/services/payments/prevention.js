// backend/services/payments/prevention.js
/**
 * Payments prevention pipeline (spec §6; plan P2 rulings 5, 9, 14, 16). Pass 1 runs inside ingestion's serial loop right
 * after the commit marker, on the deterministic band and the raw feature values ingestion holds in memory (never stored);
 * grey checkouts are offered to the capped grey-zone reviewer (off by default); the issuer merge settles pending liability.
 * Pass 2 (Task 7) runs only when the agent raises grey -> high. The executor writes pay_actions / pay_holds only. A rollup
 * timer flushes quiet would-have counts to the audit log; stop flushes and stops the reviewer. Never throws to ingestion
 * (the executor never throws; ingestion bounds and counts the hook).
 * Amendments: the executor always gets a canonical UTC ISO ts (A20; pay_actions.ts is compared as text); a pass 1 that
 * lands after the issuer merge settles its own pending rows from the stored checkout (A13); a decide_timeout is state
 * unknown, so a decision is never retried (A21: the executor answers [] and first-decision-wins still holds).
 * Circuit breaker (review I1): a step is skipped at once (no wait, no queue item, no review enqueue) while the executor
 * queue is full, or while the breaker is open after K consecutive slow / failed steps; after the cool-down one probe
 * half-opens it and its outcome closes or re-opens it. A skipped checkout gets no pass-1 record and a skipped settle leaves
 * its rows pending (an issuer redelivery re-drives it); both are counted by code only.
 */
import { canonicalInstant, AGENT_VERDICTS, agentBand } from '../../agents/core/payment-risk/actions.js';
import { PaymentsExecutor } from './executor.js';
import { CheckoutStore, ScoreStore } from './stores.js';
import { errorCode, AGENT_REVIEW_VERSION, REVIEW_AGENT_ID, PREVENTION_TIMEOUT_MS, PREVENTION_MAX_QUEUE_DEPTH, PREVENTION_BREAKER_FAILURES, PREVENTION_BREAKER_COOLDOWN_MS } from './constants.js';

export const ROLLUP_TIMER_MS = 60000;
const REASON_RE = /^[a-z0-9_]{1,64}$/;
export const BREAKER_DEFAULTS = Object.freeze({ slowMs: PREVENTION_TIMEOUT_MS, failuresToOpen: PREVENTION_BREAKER_FAILURES, cooldownMs: PREVENTION_BREAKER_COOLDOWN_MS, maxQueueDepth: PREVENTION_MAX_QUEUE_DEPTH });

export class PaymentsPrevention {
  constructor({ executor, checkouts, scores, reviewer = null, clock = Date.now, log = (m) => console.warn(m), breaker = {} }) {
    Object.assign(this, { executor, checkouts, scores, reviewer, clock, log });
    this.timer = null;
    this.stats = { checkouts: 0, issuers: 0, reviewsQueued: 0, agentStored: 0, agentRaised: 0, agentFailed: 0, skippedBreaker: 0, skippedQueueFull: 0, issuersSkipped: 0, breakerTrips: 0 };
    this.breakerConfig = { ...BREAKER_DEFAULTS, ...breaker };
    this.breaker = { state: 'closed', openUntil: 0, probing: false, consecutive: 0 };
  }

  _queueDepth() {
    try { const d = this.executor.status()?.queueDepth; return Number.isFinite(d) ? d : 0; } catch { return 0; }
  }
  _executorFailed() {
    try { const f = this.executor.status()?.failed; return Number.isFinite(f) ? f : 0; } catch { return 0; }
  }

  /** Admission: null (run; { probe } when it is the half-open probe) or the skip code. Never waits. */
  _admit() {
    const b = this.breaker;
    if (b.state === 'open') {
      if (this.clock() < b.openUntil) return { skip: 'breaker_open' };
      b.state = 'half_open';
      b.probing = false;
    }
    if (b.state === 'half_open' && b.probing) return { skip: 'breaker_open' };
    if (this._queueDepth() >= this.breakerConfig.maxQueueDepth) return { skip: 'queue_full' };
    if (b.state === 'half_open') { b.probing = true; return { probe: true }; }
    return { probe: false };
  }

  _trip() {
    const b = this.breaker;
    b.state = 'open';
    b.probing = false;
    b.openUntil = this.clock() + this.breakerConfig.cooldownMs;
    this.stats.breakerTrips++;
    this.log('[payments] prevention breaker open: consecutive_failures');
  }

  _outcome(ok, probe) {
    const b = this.breaker;
    if (ok) {
      b.consecutive = 0;
      if (probe && b.state === 'half_open') { b.state = 'closed'; b.probing = false; this.log('[payments] prevention breaker closed'); }
      return;
    }
    b.consecutive++;
    if (probe && b.state === 'half_open') this._trip();
    else if (b.state === 'closed' && b.consecutive >= this.breakerConfig.failuresToOpen) this._trip();
  }

  /** Runs one admitted step and judges it once: slow (the timer fires first, the same bound ingestion waits), an executor
   *  failure during the step, or a throw = failure; otherwise success. The step itself is never cut short here. */
  async _guarded(probe, fn) {
    let judged = false;
    const judge = (ok) => { if (!judged) { judged = true; this._outcome(ok, probe); } };
    const failedBefore = this._executorFailed();
    const timer = setTimeout(() => judge(false), this.breakerConfig.slowMs);
    timer.unref?.();
    try {
      const r = await fn();
      clearTimeout(timer);
      judge(this._executorFailed() === failedBefore);
      return r;
    } catch (err) {
      clearTimeout(timer);
      judge(false);
      throw err;
    }
  }

  async onCheckout({ checkout, score, raw = null }) {
    this.stats.checkouts++;
    const adm = this._admit();
    if (adm.skip) { this.stats[adm.skip === 'queue_full' ? 'skippedQueueFull' : 'skippedBreaker']++; return []; }
    return this._guarded(adm.probe, () => this._pass1({ checkout, score, raw }));
  }

  async _pass1({ checkout, score, raw }) {
    // A20: canonical UTC ISO (Z, milliseconds) or null; a null instant prices the row but places no hold (executor fail safe).
    const c = { ...checkout, ts: canonicalInstant(checkout?.ts) };
    const records = await this.executor.decide({ checkout: c, score, band: score?.band, basis: 'deterministic', raw });
    // A13: rows priced before the issuer result are 'pending'; if the issuer merged while pass 1 ran (or timed out in
    // ingestion and settled late), its onIssuer settle found nothing to settle, so settle from the stored row now.
    if (records.some(r => r.liability?.carrier === 'pending')) {
      try {
        const latest = await this.checkouts.get(c.checkoutId);
        if (latest?.issuer) await this.executor.settleLiability(latest);
      } catch (err) { this.log(`[payments] prevention settle read failed for ${c.checkoutId}: ${errorCode(err)}`); }
    }
    if (score?.band === 'grey' && this.reviewer) {
      this.stats.reviewsQueued++;
      try {
        this.reviewer.enqueue({ checkoutId: c.checkoutId, runId: c.runId ?? null, raw }, (review) => this.onReviewSettled(c.checkoutId, review));
      } catch (err) { this.log(`[payments] review enqueue failed for ${c.checkoutId}: ${errorCode(err)}`); }
    }
    return records;
  }

  async onIssuer(checkout) {
    this.stats.issuers++;
    const adm = this._admit();
    if (adm.skip) { this.stats.issuersSkipped++; return 0; }
    return this._guarded(adm.probe, () => this.executor.settleLiability(checkout));
  }

  /** Plan P2 rulings 14, 16: stores the agent result beside the deterministic score; only BLOCK on a grey checkout raises
   *  (to high) and runs pass 2 (band rules only; one row per policy). Skips and failures change nothing else; no risk event
   *  is written. Pass 2 gets the canonical UTC ts like pass 1 (A20). Never throws. */
  async onReviewSettled(checkoutId, review) {
    try {
      const score = await this.scores.get(checkoutId);
      if (!score) return null;
      const done = review?.status === 'done';
      const verdict = done && AGENT_VERDICTS.includes(review.verdict) ? review.verdict : null;
      const reason = review?.reason == null ? null : (typeof review.reason === 'string' && REASON_RE.test(review.reason) ? review.reason : 'reason_invalid');
      const band = agentBand({ verdict, band: score.band });
      const agent = { version: AGENT_REVIEW_VERSION, agentId: REVIEW_AGENT_ID, status: done ? 'done' : 'skipped', verdict, reason, band, raised: band !== score.band, reviewedAt: new Date(this.clock()).toISOString() };
      await this.scores.setAgent(checkoutId, agent);
      this.stats.agentStored++;
      if (agent.raised) {
        this.stats.agentRaised++;
        const checkout = await this.checkouts.get(checkoutId);
        if (checkout?.eventId) {
          await this.executor.decide({ checkout: { ...checkout, ts: canonicalInstant(checkout.ts) }, score, band, basis: 'agent_raise', raw: null });
          const latest = await this.checkouts.get(checkoutId);   // the issuer may have merged meanwhile
          if (latest?.issuer) await this.executor.settleLiability(latest);
        }
      }
      return agent;
    } catch (err) {
      this.stats.agentFailed++;
      this.log(`[payments] agent result failed for ${checkoutId}: ${errorCode(err)}`);
      return null;
    }
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => { try { this.executor.flushRollup(); } catch { /* counted by the executor */ } }, ROLLUP_TIMER_MS);
    this.timer.unref?.();
  }

  async stop({ timeoutMs = 5000 } = {}) {
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    try { await this.reviewer?.stop?.({ timeoutMs }); } catch (err) { this.log(`[payments] reviewer stop failed: ${errorCode(err)}`); }
    // Review M2: queued decisions (e.g. steps ingestion stopped waiting for) land before the final flush, bounded.
    try { if (typeof this.executor.drain === 'function' && (await this.executor.drain({ timeoutMs })) === 'timeout') this.log('[payments] prevention drain: drain_timeout'); } catch (err) { this.log(`[payments] prevention drain failed: ${errorCode(err)}`); }
    this.executor.flushRollup();
  }

  status() {
    let review = null;
    try { review = this.reviewer?.status?.() ?? null; } catch { review = { statusError: 'reviewer_status_failed' }; }
    return { ...this.executor.status(), ...this.stats, breakerState: this.breaker.state, consecutiveFailures: this.breaker.consecutive, killSwitch: this.executor.killSwitchOn(), review };
  }
}

/** `breaker` (optional) overrides BREAKER_DEFAULTS; production passes none. The offline evaluation (P2 Task 8) passes an
 *  explicit disabled breaker and still fails loudly on any skip. */
export function createPaymentsPrevention({ getDb, getRegistry = () => null, getControls = () => null, getAudit = () => null, reviewer = null, config, clock, log, breaker }) {
  const executor = new PaymentsExecutor({ getDb, getRegistry, getControls, getAudit, ...(config ? { config } : {}), ...(clock ? { clock } : {}), ...(log ? { log } : {}) });
  return new PaymentsPrevention({ executor, checkouts: new CheckoutStore({ getDb }), scores: new ScoreStore({ getDb }), reviewer, ...(clock ? { clock } : {}), ...(log ? { log } : {}), ...(breaker ? { breaker } : {}) });
}
