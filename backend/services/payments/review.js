// backend/services/payments/review.js
/**
 * Grey-zone agent review for payments (spec §6; plan P2 rulings 12-16; R3). Off by default: enabled only when
 * PAYMENTS_AGENT_REVIEW is exactly 'true'. Grey checkouts are reviewed asynchronously (ingestion never waits) by the
 * adapter around payment-risk-agent, inside the core private scope and with the review context (features, reasons, coarse
 * context; no identity value). Hard caps: per simulator run (PAYMENTS_REVIEW_MAX_PER_RUN, default 10), per process and
 * rolling hour (PAYMENTS_REVIEW_MAX_PER_HOUR, default 10) and per day in dollars (own SafetyBudget partition
 * safety:spend:payments_review, PAYMENTS_REVIEW_DAILY_BUDGET_USD default $0.25, at most $2), charged with a $0.02 reserve
 * per started review and reconciled against the cost tracker (the ATO-2 mechanism, services/ato/review.js:119-157); own
 * rate limiter (PAYMENTS_REVIEW_CALLS_PER_MINUTE, default 6: one token per REVIEW started, so it limits reviews per
 * minute, not LLM calls; the env name is pinned by the plan); queue 25; timeout 60 s; concurrency 1. A budget, rate,
 * agent, context, busy or stop skip refunds the run and hourly slots. Settled results are code-only:
 * { status: 'done', verdict } or { status: 'skipped', reason }. The Redis provider is the one ATO-2 uses
 * (services/ato/review.js:36).
 * Amendment A22: the base agent's cross-agent judge (an extra LLM call on a confident BLOCK, base-agent.js:864-876) is
 * switched off for grey reviews (the per-instance agentJudge hook). The safety runtime's own paid checks on the agent
 * (llm-judge, grounding, semantic entropy, trajectory judge) are NOT bypassed: they are platform oversight, gated by the
 * safety budgets, not by this partition's caps. Their tracked cost is charged here after the fact (fix round 1, I-1):
 * reconcile runs once per review, lateReconcileMs after the agent call settled (production 30 s), so the post-decision
 * fire-and-forget checks land inside the window; the next review starts only after it. Reconcile measures the cost
 * tracker's process-wide total, not the PAYMENT_RISK entry: the shared LLM client records an agent's calls under 'SYSTEM'
 * unless it runs in native mode (llm-client.js:192), so a per-agent delta would always read 0. Concurrent unrelated
 * spend in the window is charged to this partition too (errs toward the cap).
 * Fix round 1, M-2: a new review never starts on the agent while an earlier (timed-out) call is still in flight: the
 * slot is held up to one more timeoutMs, then later reviews are skipped 'agent_busy' (refunded) until that call settles
 * and is reconciled. M-3: stop() is checked after every await before the reserve and immediately before the agent call.
 * Amendment A23: the reviewer publishes nothing itself; the adapter (agent/grey-review-agent.js) suppresses the six
 * active-learning topics, so a review opens no live cases row.
 */
import { platformAnswersLocally } from '../../agents/core/llm-fallback.js';
import { SafetyBudget } from '../../agents/core/safety/budget.js';
import { SafetyRateLimiter } from '../../agents/core/safety/llm-rate-limiter.js';
import { getRedisClient, isRedisAvailable } from '../../shared/common/redis-client.js';
import { runPrivate } from '../../agents/core/private-scope.js';
import { AGENT_VERDICTS } from '../../agents/core/payment-risk/actions.js';
import { errorCode, ESCALATION_CODE_RE, REVIEW_AGENT_ID } from './constants.js';
import { CheckoutStore, ScoreStore } from './stores.js';
import { buildReviewContext, reviewInput, runWithReview } from './agent/review-context.js';

export const REVIEW_BUDGET_PREFIX = 'safety:spend:payments_review';
export const REVIEW_DEFAULTS = Object.freeze({ maxPerHour: 10, maxPerRun: 10, queueMax: 25, timeoutMs: 60000, localTimeoutMs: 600000, reserveUsd: 0.02, dailyBudgetUsd: 0.25, callsPerMinute: 6 });
export const REVIEW_LIMITS = Object.freeze({ maxPerHour: [0, 100], maxPerRun: [0, 100], dailyBudgetUsd: [0, 2], callsPerMinute: [1, 60] });
export const JUDGE_DISABLED_CODE = 'judge_disabled_for_grey_review';
/** Production delay between the agent call settling and the reconcile (I-1): the safety runtime's post-decision checks
 *  (semantic entropy, trajectory judge, background judge) are fire-and-forget and land after the decision. */
export const REVIEW_LATE_RECONCILE_MS = 30000;
const HOUR = 3600000;
const round6 = (n) => Math.round(n * 1e6) / 1e6;

const actionOf = (v) => (v && typeof v === 'object' ? v.action : v);
const noOutcome = () => ({ verdict: null, escalated: false, overriddenBy: [] });

/**
 * Live fix (root cause 1): the agent's own verdict and whether platform governance escalated it, from the real result
 * shape. PaymentRiskAgent.observe returns `decision` as an object ({ action, confidence, reason }); the base agent's
 * escalations replace the final action with REVIEW and keep the agent's action as `originalAction` (an object or a
 * string): the policy engine (policyOverride, recommendation.overriddenBy = policy ids, policy-engine.js:211-220,
 * base-agent.js:836-841), the citation gate (base-agent.js:603-610), the judge (base-agent.js:889-896) and the safety
 * final-decision checkpoint (result.safetyOverride.originalAction, base-agent.js:221-225). REVIEW is not an agent
 * verdict, so an escalated review records the agent's own action with a code-only marker (`escalated`, `overriddenBy`);
 * the caller never raises on it (agentBand). A REVIEW chosen by the agent's own reflection is not an escalation: no verdict.
 */
export function reviewOutcome(res) {
  const r = res?.result;
  if (!r || typeof r !== 'object') return noOutcome();
  const rec = r.recommendation && typeof r.recommendation === 'object' ? r.recommendation : null;
  const final = actionOf(rec ?? r.decision);
  if (AGENT_VERDICTS.includes(final)) return { verdict: final, escalated: false, overriddenBy: [] };
  if (final !== 'REVIEW') return noOutcome();
  const by = [];
  if (r.policyOverride === true) by.push(...(Array.isArray(rec?.overriddenBy) ? rec.overriddenBy : []).filter(c => typeof c === 'string' && ESCALATION_CODE_RE.test(c)));
  if (rec?.citationDowngrade === true || r._citationDowngrade === true) by.push('citation_downgrade');
  if (rec?.judgeOverturned === true || r._judgeOverturned === true) by.push('judge_overturn');
  if (r.safetyOverride && typeof r.safetyOverride === 'object') by.push('safety_override');
  if (r.policyOverride === true && !by.length) by.push('policy_override');
  if (!by.length) return noOutcome();
  // the safety checkpoint runs last and records the action it overrode; otherwise the escalation kept it as originalAction
  const original = r.safetyOverride && typeof r.safetyOverride === 'object' ? actionOf(r.safetyOverride.originalAction) : actionOf(rec?.originalAction);
  return { verdict: AGENT_VERDICTS.includes(original) ? original : null, escalated: true, overriddenBy: [...new Set(by)].slice(0, 5) };
}

/** The agent's own verdict (APPROVE / CHALLENGE / BLOCK), also when governance escalated the final action to REVIEW. */
export function verdictOf(result) {
  return reviewOutcome(result).verdict;
}

export class PaymentsGreyReviewer {
  constructor({ getAgent, buildContext, budget, limiter, costProbe = null, isFree = () => false, enabled = false, config = REVIEW_DEFAULTS, clock = Date.now, log = (m) => console.warn(m) }) {
    Object.assign(this, { getAgent, buildContext, budget, limiter, costProbe, isFree, enabled, config, clock, log });
    this.queue = [];
    this.inFlight = 0;
    this.current = null;
    this.hourly = [];
    this.perRun = new Map();
    this.stopped = false;
    this.agentBusy = false;
    this._pendingReconcile = null;
    this._wakeLate = null;
    this.stats = { queuedTotal: 0, done: 0, escalated: 0, skipped: 0, skippedBy: {}, reservedUsd: 0, chargedUsd: 0 };
  }

  _settle(cb, review) {
    try { const r = cb(review); if (r && typeof r.then === 'function') r.then(undefined, () => {}); } catch { /* the prevention path counts its own failures */ }
  }
  _skip(cb, reason, statKey = reason) {
    this.stats.skipped++;
    const k = String(statKey).slice(0, 80);
    this.stats.skippedBy[k] = (this.stats.skippedBy[k] || 0) + 1;
    this._settle(cb, { status: 'skipped', reason });
  }
  /** Gives back the run and hourly slots this job took at enqueue (no review happened). */
  _refund(item) {
    const i = this.hourly.indexOf(item.at);
    if (i >= 0) this.hourly.splice(i, 1);
    const n = this.perRun.get(item.runKey) || 0;
    if (n <= 1) this.perRun.delete(item.runKey); else this.perRun.set(item.runKey, n - 1);
  }

  enqueue(job, onSettled) {
    if (!this.enabled) return this._skip(onSettled, 'disabled_by_env');
    if (this.stopped) return this._skip(onSettled, 'stopped');
    const now = this.clock();
    const runKey = typeof job?.runId === 'string' ? job.runId : 'none';
    if ((this.perRun.get(runKey) || 0) >= this.config.maxPerRun) return this._skip(onSettled, 'run_cap');
    this.hourly = this.hourly.filter(t => now - t < HOUR);
    if (this.hourly.length >= this.config.maxPerHour) return this._skip(onSettled, 'hourly_cap');
    if (this.queue.length >= this.config.queueMax) return this._skip(onSettled, 'queue_full');
    this.perRun.set(runKey, (this.perRun.get(runKey) || 0) + 1);
    this.hourly.push(now);
    this.queue.push({ job, cb: onSettled, at: now, runKey });
    this.stats.queuedTotal++;
    this._pump();
  }

  _pump() {
    if (this.inFlight > 0 || !this.queue.length || this.stopped) return;
    const item = this.queue.shift();
    this.inFlight++;
    this.current = this._run(item).finally(() => { this.inFlight--; this.current = null; this._pump(); });
  }

  /** Refund + skip; used for every skip before the agent call starts. */
  _abort(item, reason, statKey = reason) { this._refund(item); return this._skip(item.cb, reason, statKey); }

  async _run(item) {
    if (this.stopped) return this._abort(item, 'stopped');
    if (this.agentBusy) return this._abort(item, 'agent_busy');   // M-2: an earlier call is still running
    let agent = null;
    try { agent = await this.getAgent?.(); } catch { agent = null; }
    if (this.stopped) return this._abort(item, 'stopped');
    if (!agent || typeof agent.review !== 'function') return this._abort(item, 'agent_unavailable');
    let ctx = null;
    try { ctx = await this.buildContext(item.job); } catch (err) { return this._abort(item, 'context_unavailable', `context_unavailable:${errorCode(err)}`); }
    if (this.stopped) return this._abort(item, 'stopped');
    if (!ctx) return this._abort(item, 'context_unavailable');
    const terms = this._terms();
    let canSpend = terms.free;
    if (!canSpend) { try { canSpend = await this.budget.canSpend(terms.reserveUsd); } catch { canSpend = false; } }
    if (this.stopped) return this._abort(item, 'stopped');
    if (!canSpend) return this._abort(item, 'budget_exhausted');
    if (!this.limiter.tryAcquire()) return this._abort(item, 'rate_limited');
    const before = await this._probeCost();
    if (this.stopped) return this._abort(item, 'stopped');
    try { if (!terms.free) await this.budget.record(terms.reserveUsd); this.stats.reservedUsd = round6(this.stats.reservedUsd + terms.reserveUsd); } catch { /* best effort */ }
    let charged = false;
    const reconcileOnce = async () => { if (charged) return; charged = true; await this._reconcile(before, terms); };
    // M-3: the last check before the first paid call (synchronous with the call start)
    if (this.stopped) { await reconcileOnce(); return this._abort(item, 'stopped'); }
    await this._review(item, agent, ctx, reconcileOnce, terms);
  }

  /** While the local model answers (llm-fallback.js) a call costs nothing and takes minutes: no reserve, a longer limit. What the
   *  cost probe finds afterwards is charged in any case. */
  _terms() {
    let free = false;
    try { free = this.isFree() === true; } catch { free = false; }
    return free ? { free, reserveUsd: 0, timeoutMs: this.config.localTimeoutMs ?? this.config.timeoutMs } : { free, reserveUsd: this.config.reserveUsd, timeoutMs: this.config.timeoutMs };
  }

  async _probeCost() {
    if (typeof this.costProbe !== 'function') return null;
    try { const v = Number(await this.costProbe()); return Number.isFinite(v) && v >= 0 ? v : null; } catch { return null; }
  }

  /** Actual cost = the tracker delta across the review (else the reserve), never less than the reserve; the excess is charged. */
  async _reconcile(before, { reserveUsd }) {
    const after = before === null ? null : await this._probeCost();
    const actual = before !== null && after !== null && after >= before ? after - before : reserveUsd;
    const extra = round6(Math.max(0, actual - reserveUsd));
    this.stats.chargedUsd = round6(this.stats.chargedUsd + reserveUsd + extra);
    if (extra > 0) { try { await this.budget.record(extra); } catch { /* best effort */ } }
  }

  /** I-1: waits lateReconcileMs after the agent call settled (stop() cuts the wait short), then reconciles once. */
  _lateWait() {
    const ms = Number(this.config.lateReconcileMs) || 0;
    if (ms <= 0 || this.stopped) return Promise.resolve();
    return new Promise((resolve) => {
      const t = setTimeout(done, ms);
      t.unref?.();
      function done() { clearTimeout(t); resolve(); }
      this._wakeLate = done;
    });
  }

  async _review({ cb }, agent, ctx, reconcileOnce, { timeoutMs }) {
    // the agent call, then (whenever it settles, even after a timeout) the late reconcile; agentBusy spans both (M-2)
    const call = Promise.resolve().then(() => runPrivate(() => runWithReview(ctx, () => agent.review(reviewInput(ctx)))));
    this.agentBusy = true;
    this._pendingReconcile = reconcileOnce;
    const finish = call.then(() => {}, () => {}).then(() => this._lateWait()).then(reconcileOnce)
      .finally(() => { this.agentBusy = false; this._pendingReconcile = null; this._wakeLate = null; });
    let timer;
    const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve('timeout'), timeoutMs); timer.unref?.(); });
    try {
      const res = await Promise.race([call, timeout]);
      if (res === 'timeout') {
        this._skip(cb, 'timeout');
        // concurrency 1 across a timeout: the slot is held up to one more timeoutMs; after that the agentBusy guard
        // skips later reviews until the call settles
        let grace;
        await Promise.race([finish, new Promise(r => { grace = setTimeout(r, timeoutMs); grace.unref?.(); })]);
        clearTimeout(grace);
        return;
      }
      this.stats.done++;
      const out = reviewOutcome(res);
      if (out.escalated) this.stats.escalated++;
      this._settle(cb, out.escalated ? { status: 'done', verdict: out.verdict, escalated: true, overriddenBy: out.overriddenBy } : { status: 'done', verdict: out.verdict });
    } catch (err) {
      this.log(`[payments] grey-zone review failed for ${ctx.checkoutId}: ${errorCode(err)}`);
      this._skip(cb, 'agent_error', `agent_error:${errorCode(err)}`);
    } finally {
      clearTimeout(timer);
    }
    await finish;   // the next review starts only after this one's late reconcile (disjoint windows)
  }

  async stop({ timeoutMs = 5000 } = {}) {
    this.stopped = true;
    for (const item of this.queue.splice(0)) this._skip(item.cb, 'stopped');
    this._wakeLate?.();
    const pending = [this.current, this._pendingReconcile?.()].filter(Boolean);
    if (pending.length) {
      let t;
      await Promise.race([Promise.allSettled(pending), new Promise(r => { t = setTimeout(r, timeoutMs); t.unref?.(); })]);
      clearTimeout(t);
    }
  }

  status() {
    const now = this.clock();
    return {
      enabled: this.enabled, queued: this.queue.length, inFlight: this.inFlight, done: this.stats.done, escalated: this.stats.escalated, skipped: this.stats.skipped,
      skippedBy: { ...this.stats.skippedBy }, reservedUsd: this.stats.reservedUsd, chargedUsd: this.stats.chargedUsd,
      hourlyUsed: this.hourly.filter(t => now - t < HOUR).length, runsTracked: this.perRun.size,
      caps: { maxPerRun: this.config.maxPerRun, maxPerHour: this.config.maxPerHour, dailyBudgetUsd: this.config.dailyBudgetUsd, reserveUsd: this.config.reserveUsd }
    };
  }
}

const bounded = (v, dflt, [min, max]) => { const n = Number(v); return v !== undefined && v !== '' && Number.isFinite(n) && n >= min && n <= max ? n : dflt; };

/** One agent's cumulative cost in the shared cost tracker (only meaningful where its calls are recorded under its id). */
export const trackerCostProbe = (agentId = REVIEW_AGENT_ID) => async () => (await import('../../agents/core/cost-tracker.js')).getCostTracker().getAgentCost(agentId)?.totalCostUsd ?? 0;
/** The cost tracker's process-wide cumulative cost: covers the review's calls whichever id they are recorded under. */
export const systemCostProbe = () => async () => (await import('../../agents/core/cost-tracker.js')).getCostTracker().getSystemCost()?.totalCostUsd ?? 0;

/** A22: a judge that never calls an LLM. base-agent records the JUDGE step as skipped with this code and keeps the verdict. */
export const GREY_REVIEW_JUDGE = Object.freeze({ evaluate: async () => { throw Object.assign(new Error(JUDGE_DISABLED_CODE), { code: JUDGE_DISABLED_CODE }); } });

/** The dedicated adapter instance with the judge switched off (A22). The reasoning-graph path calls the process judge
 *  directly (reasoning-graph.js:209), so an instance on that path is refused (agent_unavailable). */
export async function loadGreyReviewAgent(load = async () => (await import('./agent/grey-review-agent.js')).getPaymentsGreyReviewAgent()) {
  const agent = await load();
  if (!agent || agent.useReasoningGraph === true) return null;
  agent.agentJudge = GREY_REVIEW_JUDGE;
  return agent;
}

export function createPaymentsReviewer({ env = process.env, getDb, getAgent = () => loadGreyReviewAgent(), log = (m) => console.warn(m), clock = Date.now, redisProvider = () => (isRedisAvailable() ? getRedisClient() : null), costProbe = systemCostProbe() } = {}) {
  const config = {
    ...REVIEW_DEFAULTS,
    lateReconcileMs: REVIEW_LATE_RECONCILE_MS,
    maxPerRun: bounded(env.PAYMENTS_REVIEW_MAX_PER_RUN, REVIEW_DEFAULTS.maxPerRun, REVIEW_LIMITS.maxPerRun),
    maxPerHour: bounded(env.PAYMENTS_REVIEW_MAX_PER_HOUR, REVIEW_DEFAULTS.maxPerHour, REVIEW_LIMITS.maxPerHour),
    dailyBudgetUsd: bounded(env.PAYMENTS_REVIEW_DAILY_BUDGET_USD, REVIEW_DEFAULTS.dailyBudgetUsd, REVIEW_LIMITS.dailyBudgetUsd),
    callsPerMinute: bounded(env.PAYMENTS_REVIEW_CALLS_PER_MINUTE, REVIEW_DEFAULTS.callsPerMinute, REVIEW_LIMITS.callsPerMinute)
  };
  const budget = new SafetyBudget({ dailyCapUsd: config.dailyBudgetUsd, redisProvider, keyPrefix: REVIEW_BUDGET_PREFIX, defaultCapUsd: REVIEW_DEFAULTS.dailyBudgetUsd });
  const limiter = new SafetyRateLimiter({ perMinute: config.callsPerMinute });
  const checkouts = new CheckoutStore({ getDb });
  const scores = new ScoreStore({ getDb });
  return new PaymentsGreyReviewer({
    getAgent, budget, limiter, costProbe, isFree: () => platformAnswersLocally(env), config, clock, log, enabled: env.PAYMENTS_AGENT_REVIEW === 'true',
    buildContext: (job) => buildReviewContext({ checkouts, scores, checkoutId: job.checkoutId, raw: job.raw })
  });
}
