// backend/services/payments/prevention.js
/**
 * Payments prevention pipeline (spec §6; plan P2 rulings 5, 9, 14, 16). Pass 1 runs right after the commit marker, on the
 * deterministic band and the raw feature values ingestion holds in memory (never stored); grey checkouts are offered to the
 * capped grey-zone reviewer (off by default); the issuer merge settles pending liability. Pass 2 (Task 7) runs only when the
 * agent raises grey -> high. The executor writes pay_actions / pay_holds only. A timer flushes quiet would-have counts to the
 * audit log and sweeps liability the breaker left pending; stop drains and flushes and stops the reviewer. Never throws to
 * ingestion.
 * Hand-off (final fix I1): ingestion waits only for the synchronous admission of a step (breaker check + enqueue into the
 * executor's serial FIFO; admitCheckout / admitIssuer), never for its database reads and writes. Order is kept by the FIFO:
 * items run one at a time in ingestion order, so hold matching sees every earlier decision and an issuer settle runs after
 * its checkout's pass 1. The breaker's queue bound (PREVENTION_MAX_QUEUE_DEPTH, 5,000 steps) caps the backlog. Still at-most-once.
 * Amendments: the executor always gets a canonical UTC ISO ts (A20; pay_actions.ts is compared as text); a pass 1 that
 * lands after the issuer merge settles its own pending rows from the stored checkout (A13); a decide_timeout is state
 * unknown, so a decision is never retried (A21: the executor answers [] and first-decision-wins still holds).
 * Circuit breaker (review I1): a step is skipped at once (no queue item, no review enqueue) while the executor queue is
 * full, or while the breaker is open after K consecutive slow / failed steps; a step is slow when its OWN run in the queue
 * (from its start, not from admission) exceeds slowMs. After the cool-down one probe half-opens it and its outcome closes or
 * re-opens it. A skipped checkout gets no pass-1 record; a skipped settle leaves its rows pending until the settle sweep
 * (final fix M6) or an issuer redelivery settles them; all counted by code only. Step durations feed stepLatencyMs.
 */
import { canonicalInstant, AGENT_VERDICTS, agentBand } from '../../agents/core/payment-risk/actions.js';
import { percentiles } from '../../agents/core/account-security/stats.js';
import { PaymentsExecutor } from './executor.js';
import { CheckoutStore, ScoreStore } from './stores.js';
import { errorCode, AGENT_REVIEW_VERSION, ESCALATION_CODE_RE, REVIEW_AGENT_ID, PREVENTION_TIMEOUT_MS, PREVENTION_MAX_QUEUE_DEPTH, PREVENTION_BREAKER_FAILURES, PREVENTION_BREAKER_COOLDOWN_MS } from './constants.js';

export const ROLLUP_TIMER_MS = 60000;
const REASON_RE = /^[a-z0-9_]{1,64}$/;
export const BREAKER_DEFAULTS = Object.freeze({ slowMs: PREVENTION_TIMEOUT_MS, failuresToOpen: PREVENTION_BREAKER_FAILURES, cooldownMs: PREVENTION_BREAKER_COOLDOWN_MS, maxQueueDepth: PREVENTION_MAX_QUEUE_DEPTH });
/** Rolling window of step durations behind stepLatencyMs (code-only numbers). */
export const STEP_LATENCY_WINDOW = 1000;
/** Settle sweep (final fix M6): on the timer, read the newest SWEEP_SCAN action rows of the last SWEEP_WINDOW_MS (event
 *  time), and settle at most SWEEP_MAX_CHECKOUTS checkouts with a pending row whose stored checkout has an issuer result. */
export const SETTLE_SWEEP = Object.freeze({ windowMs: 24 * 3600000, scan: 1000, maxCheckouts: 50 });
const now = () => performance.now();

export class PaymentsPrevention {
  constructor({ executor, checkouts, scores, actions = executor?.actions ?? null, reviewer = null, clock = Date.now, log = (m) => console.warn(m), breaker = {}, sweep = {} }) {
    Object.assign(this, { executor, checkouts, scores, actions, reviewer, clock, log });
    this.timer = null;
    this.stats = { checkouts: 0, issuers: 0, reviewsQueued: 0, agentStored: 0, agentRaised: 0, agentFailed: 0, agentRowMissing: 0, skippedBreaker: 0, skippedQueueFull: 0, issuersSkipped: 0, breakerTrips: 0, passFailed: 0, sweeps: 0, settleSwept: 0, sweepSkipped: 0, sweepFailed: 0 };
    this.breakerConfig = { ...BREAKER_DEFAULTS, ...breaker };
    this.sweepConfig = { ...SETTLE_SWEEP, ...sweep };
    this.breaker = { state: 'closed', openUntil: 0, probing: false, consecutive: 0 };
    this.latencies = [];
    this._inflight = new Set();
    this._sweeping = null;
    this.stopped = false;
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

  /** Judges one admitted step once: slow (its own run exceeds slowMs: the timer starts when the executor starts the item,
   *  never at admission), an executor failure during its run, or a rejection = failure; otherwise success. The step itself
   *  is never cut short here. Its duration (start -> end) enters the latency window. */
  _tracker(probe) {
    let judged = false;
    let started = null;
    let timer = null;
    let failedBefore = this._executorFailed();
    const judge = (ok) => { if (!judged) { judged = true; this._outcome(ok, probe); } };
    return {
      hooks: {
        onStart: () => {
          if (started !== null) return;
          started = now();
          failedBefore = this._executorFailed();
          timer = setTimeout(() => judge(false), this.breakerConfig.slowMs);
          timer.unref?.();
        }
      },
      end: (rejected) => {
        clearTimeout(timer);
        if (started !== null) { this.latencies.push(now() - started); if (this.latencies.length > STEP_LATENCY_WINDOW) this.latencies.shift(); }
        judge(!rejected && this._executorFailed() === failedBefore);
      }
    };
  }

  /** Keeps a background promise visible to drain()/stop() until it settles. */
  _track(promise) {
    this._inflight.add(promise);
    promise.finally(() => this._inflight.delete(promise)).catch(() => {});
    return promise;
  }

  /** Enqueues one executor step behind the breaker; synchronous. `run(hooks)` must enqueue at once (executor.decide /
   *  settleLiability do). Returns { admitted, skip?, done } where done resolves to the step's result (fallback on skip). */
  _enqueue(run, fallback) {
    const adm = this._admit();
    if (adm.skip) return { admitted: false, skip: adm.skip, done: Promise.resolve(fallback) };
    const t = this._tracker(adm.probe);
    let step;
    try { step = Promise.resolve(run(t.hooks)); } catch (err) { step = Promise.reject(err); }
    return { admitted: true, done: step.then((r) => { t.end(false); return r; }, (err) => { t.end(true); throw err; }) };
  }

  /** Final fix I1: what ingestion waits for. Breaker check + enqueue of pass 1, both synchronous; the step and its
   *  follow-ups (A13 settle, review enqueue) run in the background. Never throws. */
  admitCheckout({ checkout, score, raw = null, model = null, campaign = null }) {
    this.stats.checkouts++;
    // A20: canonical UTC ISO (Z, milliseconds) or null; a null instant prices the row but places no hold (executor fail safe).
    const c = { ...checkout, ts: canonicalInstant(checkout?.ts) };
    // P4: the model result (and Task 9's campaign hits) ride along to the executor, which blends inside its one snapshot.
    // The reviewer condition below stays on the deterministic band: a model raise never routes a checkout to the paid reviewer.
    const s = this._enqueue((hooks) => this.executor.decide({ checkout: c, score, band: score?.band, basis: 'deterministic', raw, model, campaign }, hooks), []);
    if (!s.admitted) { this.stats[s.skip === 'queue_full' ? 'skippedQueueFull' : 'skippedBreaker']++; return { admitted: false, skip: s.skip, done: s.done }; }
    const done = this._track(s.done.then((records) => this._afterPass1(c, score, raw, records)).catch((err) => {
      this.stats.passFailed++;
      this.log(`[payments] prevention pass failed for ${c.checkoutId ?? 'a checkout'}: ${errorCode(err)}`);
      return [];
    }));
    return { admitted: true, done };
  }

  /** Pass 1 to completion (admission + the queued step + its follow-ups): the records. */
  onCheckout(args) { return this.admitCheckout(args).done; }

  async _afterPass1(c, score, raw, records) {
    // A13: rows priced before the issuer result are 'pending'; if the issuer merged while pass 1 waited or ran, its onIssuer
    // settle found nothing to settle (or ran first), so settle from the stored row now.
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

  /** The issuer settle, admitted like pass 1 (synchronous admission; the settle runs in the FIFO after earlier items). */
  admitIssuer(checkout) {
    this.stats.issuers++;
    const s = this._enqueue((hooks) => this.executor.settleLiability(checkout, hooks), 0);
    if (!s.admitted) { this.stats.issuersSkipped++; return { admitted: false, skip: s.skip, done: s.done }; }
    return { admitted: true, done: this._track(s.done.catch((err) => { this.stats.passFailed++; this.log(`[payments] prevention settle failed for ${checkout?.checkoutId ?? 'a checkout'}: ${errorCode(err)}`); return 0; })) };
  }

  onIssuer(checkout) { return this.admitIssuer(checkout).done; }

  /** Final fix M6: settles liability the breaker (or a lost settle) left pending. Reads the newest `scan` action rows of the
   *  last `windowMs` (event time; db_ops.query is bounded by ts), picks at most `maxCheckouts` checkouts with a pending row,
   *  re-reads each stored checkout and settles those with an issuer result through the breaker and the executor FIFO. Stops
   *  at the first breaker refusal (sweepSkipped). One sweep at a time; never throws; counted by code only (settleSwept rows). */
  sweepPending() {
    if (this._sweeping || this.stopped || !this.actions || typeof this.actions.listWindow !== 'function') return this._sweeping ?? Promise.resolve(0);
    this._sweeping = this._track(this._sweep().finally(() => { this._sweeping = null; }));
    return this._sweeping;
  }

  async _sweep() {
    this.stats.sweeps++;
    try {
      const { windowMs, scan, maxCheckouts } = this.sweepConfig;
      const sinceIso = new Date(this.clock() - windowMs).toISOString();
      const { actions } = await this.actions.listWindow({ sinceIso, limit: scan });
      const ids = [...new Set(actions.filter(a => a?.liability?.carrier === 'pending' && typeof a.checkoutId === 'string').map(a => a.checkoutId))].slice(0, maxCheckouts);
      let n = 0;
      for (const id of ids) {
        if (this.stopped) break;
        const latest = await this.checkouts.get(id);
        if (!latest?.eventId || !latest.issuer) continue;   // still awaiting its issuer result: nothing to settle yet
        const s = this._enqueue((hooks) => this.executor.settleLiability(latest, hooks), 0);
        if (!s.admitted) { this.stats.sweepSkipped++; break; }
        const settled = await s.done;
        n += Number.isFinite(settled) ? settled : 0;
      }
      this.stats.settleSwept += n;
      return n;
    } catch (err) {
      this.stats.sweepFailed++;
      this.log(`[payments] prevention settle sweep failed: ${errorCode(err)}`);
      return 0;
    }
  }

  /** Waits for every background pass (and its follow-ups) admitted before or during the wait, then for the executor queue;
   *  bounded by timeoutMs in total: 'drained' | 'timeout'. Never throws. */
  async drain({ timeoutMs = 5000 } = {}) {
    const deadline = now() + timeoutMs;
    if ((await this.drainPasses({ timeoutMs })) === 'timeout') return 'timeout';
    if (typeof this.executor.drain !== 'function') return 'drained';
    try { return await this.executor.drain({ timeoutMs: Math.max(0, deadline - now()) }); } catch { return 'drained'; }
  }

  /** The background passes only (including those admitted while waiting), bounded: 'drained' | 'timeout'. */
  async drainPasses({ timeoutMs = 5000 } = {}) {
    const deadline = now() + timeoutMs;
    while (this._inflight.size) {
      let timer;
      const r = await Promise.race([Promise.allSettled([...this._inflight]).then(() => 'drained'), new Promise((resolve) => { timer = setTimeout(() => resolve('timeout'), Math.max(0, deadline - now())); timer.unref?.(); })]);
      clearTimeout(timer);
      if (r === 'timeout') return 'timeout';
    }
    return 'drained';
  }

  /** Plan P2 rulings 14, 16: stores the agent result beside the deterministic score; only a non-escalated BLOCK on a grey
   *  checkout raises (to high) and runs pass 2 (band rules only; one row per policy). Skips and failures change nothing else; no risk event
   *  is written. Pass 2 gets the canonical UTC ts like pass 1 (A20). Never throws. Final fix M3: the agent key is written
   *  update-only; when the score or checkout row is gone (the run was cleaned meanwhile) nothing is written and pass 2 does
   *  not run, so a late review never re-creates rows. */
  async onReviewSettled(checkoutId, review) {
    try {
      const score = await this.scores.get(checkoutId);
      if (!score) { this.stats.agentRowMissing++; return null; }
      const done = review?.status === 'done';
      const verdict = done && AGENT_VERDICTS.includes(review.verdict) ? review.verdict : null;
      const reason = review?.reason == null ? null : (typeof review.reason === 'string' && REASON_RE.test(review.reason) ? review.reason : 'reason_invalid');
      // Live fix: a review whose final action platform governance escalated to REVIEW keeps the agent's own verdict with a
      // code-only marker; an escalated review never raises the band (agentBand).
      const escalated = done && review.escalated === true;
      const overriddenBy = escalated && Array.isArray(review.overriddenBy) ? review.overriddenBy.filter(c => typeof c === 'string' && ESCALATION_CODE_RE.test(c)).slice(0, 5) : [];
      const band = agentBand({ verdict, band: score.band, escalated });
      const agent = { version: AGENT_REVIEW_VERSION, agentId: REVIEW_AGENT_ID, status: done ? 'done' : 'skipped', verdict, reason, escalated, overriddenBy, band, raised: band !== score.band, reviewedAt: new Date(this.clock()).toISOString() };
      if ((await this.scores.setAgent(checkoutId, agent)) !== 'updated') { this.stats.agentRowMissing++; return null; }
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

  /** The timer: flush quiet would-have counts, then one bounded settle sweep (M6). */
  start() {
    if (this.timer) return;
    this.stopped = false;
    this.timer = setInterval(() => {
      try { this.executor.flushRollup(); } catch { /* counted by the executor */ }
      this.sweepPending();
    }, ROLLUP_TIMER_MS);
    this.timer.unref?.();
  }

  /** Order: no new sweep; background passes admitted before the stop and their follow-ups (A13 settles, review enqueues)
   *  land first (bounded); then the reviewer stops (its last results may queue pass 2); then the executor queue drains
   *  (bounded) and the rollup is flushed. Ingestion is stopped before this (boot.js), so nothing new is admitted. */
  async stop({ timeoutMs = 5000 } = {}) {
    this.stopped = true;
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    try { if ((await this.drainPasses({ timeoutMs })) === 'timeout') this.log('[payments] prevention drain: passes_timeout'); } catch (err) { this.log(`[payments] prevention drain failed: ${errorCode(err)}`); }
    try { await this.reviewer?.stop?.({ timeoutMs }); } catch (err) { this.log(`[payments] reviewer stop failed: ${errorCode(err)}`); }
    // Review M2: queued decisions (e.g. steps ingestion stopped waiting for) land before the final flush, bounded.
    try { if (typeof this.executor.drain === 'function' && (await this.executor.drain({ timeoutMs })) === 'timeout') this.log('[payments] prevention drain: drain_timeout'); } catch (err) { this.log(`[payments] prevention drain failed: ${errorCode(err)}`); }
    this.executor.flushRollup();
  }

  status() {
    let review = null;
    try { review = this.reviewer?.status?.() ?? null; } catch { review = { statusError: 'reviewer_status_failed' }; }
    return { ...this.executor.status(), ...this.stats, inFlight: this._inflight.size, stepLatencyMs: percentiles(this.latencies), breakerState: this.breaker.state, consecutiveFailures: this.breaker.consecutive, killSwitch: this.executor.killSwitchOn(), review };
  }
}

/** `breaker` / `sweep` (optional) override BREAKER_DEFAULTS / SETTLE_SWEEP; production passes none. The offline evaluation
 *  (P2 Task 8) passes an explicit disabled breaker and still fails loudly on any skip. */
export function createPaymentsPrevention({ getDb, getRegistry = () => null, getControls = () => null, getAudit = () => null, reviewer = null, config, clock, log, breaker, sweep }) {
  const executor = new PaymentsExecutor({ getDb, getRegistry, getControls, getAudit, ...(config ? { config } : {}), ...(clock ? { clock } : {}), ...(log ? { log } : {}) });
  return new PaymentsPrevention({ executor, checkouts: new CheckoutStore({ getDb }), scores: new ScoreStore({ getDb }), actions: executor.actions, reviewer, ...(clock ? { clock } : {}), ...(log ? { log } : {}), ...(breaker ? { breaker } : {}), ...(sweep ? { sweep } : {}) });
}
