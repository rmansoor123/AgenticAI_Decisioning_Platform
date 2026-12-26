// backend/services/ato/review.js
/**
 * Grey-zone agent review (spec §6; R6; plan ATO-2 ruling 12). Grey, reviewable events go to the existing (privileged)
 * ATO agent asynchronously; ingestion never waits. Paid calls are bounded by this reviewer's own SafetyBudget (Redis key
 * prefix safety:spend:account_review, daily cap ATO_REVIEW_DAILY_BUDGET_USD, default $0.50, at most $3) charged with a
 * fixed $0.02 reserve per started review (the agent's calls go through the shared LLM client; their true cost is in the
 * cost tracker under ATO_DETECTION), its own SafetyRateLimiter (ATO_REVIEW_CALLS_PER_MINUTE, default 6, at least 1),
 * at most ATO_REVIEW_MAX_PER_HOUR (default 20) reviews per rolling hour, one review per session per 24 h (later grey events
 * of the session reuse the verdict), a queue of 50, a 60 s timeout and concurrency 1. Every skip is settled with a reason;
 * the agent input never carries userAgent, deviceFingerprint or IP (they stay quarantined). In ATO-2 the verdict informs
 * would-have actions only.
 * Controller rulings (Task 9):
 *  - M3: a budget or rate-limit skip refunds the session dedupe mark and the hourly slot (no review happened, so the
 *    session may be reviewed once budget/rate allow).
 *  - The settled review carries only { status, verdict?, reason? }: a verdict code and a code-shaped reason
 *    (/^[a-z0-9_]{1,64}$/, what agentReviewOf accepts) — never free LLM text or an error message. An agent error settles
 *    as `agent_error`; its error code is kept in status().skippedBy (`agent_error:<code>`) and the log only.
 *  - Raise-only is the decision path's job (decide.js): a verdict, fresh or dedupe-reused, can only raise a band.
 *  - Fix round 1 m8: reserve, then reconcile. The $0.02 reserve is charged when a review starts; when it ends the
 *    actual cost (the delta of the reviewing agent's cumulative cost in the shared cost tracker, ATO_DETECTION) is
 *    reconciled: the excess over the reserve is charged too, so the daily cap holds on actual spend (a review that
 *    starts under the cap can overshoot it by at most its own cost). Never charged less than the reserve (SafetyBudget
 *    cannot refund); an unavailable tracker falls back to the reserve. Concurrent ATO_DETECTION calls from other paths
 *    during a review are attributed to it (over-charge, the safe side). status().chargedUsd reports the total.
 *  - Fix round 1 m4: the agent is resolved first; agent_unavailable refunds the session mark and hourly slot (as M3)
 *    and takes no rate-limit token.
 *  - Final fix I1-I3: the agent call runs inside the core private scope (runPrivate): the ATO agent publishes only a
 *    whitelist of agent:* fields, safety verdict broadcasts (bus and Kafka) carry no content preview, the shared KB and
 *    vector store are not written and the paid eval-service tracker is not called. The decision path (onSettled) runs
 *    outside the scope.
 *  - Concurrency 1 also across a timeout: the timed-out review settles at once (skipped: timeout) but keeps the single
 *    slot until the agent call settles, at most one more timeoutMs, so two agent runs never overlap within that bound.
 */
import { platformAnswersLocally } from '../../agents/core/llm-fallback.js';
import { SafetyBudget } from '../../agents/core/safety/budget.js';
import { SafetyRateLimiter } from '../../agents/core/safety/llm-rate-limiter.js';
import { getRedisClient, isRedisAvailable } from '../../shared/common/redis-client.js';
import { GREY_REVIEW_TYPE } from '../../agents/specialized/session-timeline.js';
import { runPrivate } from '../../agents/core/private-scope.js';
import { errorCode, EVALUATE_EVENT_PREFIX, VERDICT_CODE_RE } from './constants.js';

export { EVALUATE_EVENT_PREFIX };
export const REVIEW_BUDGET_PREFIX = 'safety:spend:account_review';
export const REVIEW_AGENT_ID = 'ATO_DETECTION';
export const REVIEW_DEFAULTS = Object.freeze({ maxPerHour: 20, sessionDedupeMs: 86400000, queueMax: 50, timeoutMs: 60000, localTimeoutMs: 600000, reserveUsd: 0.02, dailyBudgetUsd: 0.5, callsPerMinute: 6 });
const HOUR = 3600000;
const round6 = (n) => Math.round(n * 1e6) / 1e6;

export function reviewInput({ event, chain, band }) {
  return {
    type: GREY_REVIEW_TYPE, sellerId: event.sellerId, sessionId: event.sessionId ?? null, eventId: event.eventId, eventType: event.type,
    score: event.score?.value ?? null, band, killChainStage: chain?.stage ?? 'NONE',
    factors: (event.score?.factors || []).slice(0, 5).map(f => f.feature), submittedAt: event.ts
  };
}

export function verdictOf(result) {
  const rec = result?.result?.recommendation || result?.result?.decision;
  const action = rec && typeof rec === 'object' ? rec.action : rec;
  return typeof action === 'string' && VERDICT_CODE_RE.test(action) ? action : null;
}

export class GreyZoneReviewer {
  constructor({ getAgent, budget, limiter, costProbe = null, isFree = () => false, enabled = true, config = REVIEW_DEFAULTS, clock = Date.now, log = (m) => console.warn(m) }) {
    Object.assign(this, { getAgent, budget, limiter, costProbe, isFree, enabled, config, clock, log });
    this.queue = [];
    this.inFlight = 0;
    this.current = null;
    this.hourly = [];
    this.sessions = new Map();
    this.stopped = false;
    this.stats = { queuedTotal: 0, done: 0, skipped: 0, skippedBy: {}, reservedUsd: 0, chargedUsd: 0 };
  }

  _settle(cb, review) {
    try { const r = cb(review); if (r && typeof r.then === 'function') r.then(undefined, () => {}); } catch { /* the decision path counts its own failures */ }
  }

  /** `reason` is what the decision path sees (a code); `statKey` (default: the reason) is what status() counts. */
  _skip(cb, reason, verdict, statKey = reason) {
    this.stats.skipped++;
    const k = String(statKey).slice(0, 80);
    this.stats.skippedBy[k] = (this.stats.skippedBy[k] || 0) + 1;
    this._settle(cb, verdict ? { status: 'skipped', reason, verdict } : { status: 'skipped', reason });
  }

  /** M3: give back the session mark and the hourly slot this job took at enqueue (only if they are still its own). */
  _refund(item) {
    if (this.sessions.get(item.key) === item.mark) this.sessions.delete(item.key);
    const i = this.hourly.indexOf(item.mark.at);
    if (i >= 0) this.hourly.splice(i, 1);
  }

  enqueue(job, onSettled) {
    if (!this.enabled) return this._skip(onSettled, 'disabled_by_env');
    if (this.stopped) return this._skip(onSettled, 'stopped');
    if (String(job.event.eventId).startsWith(EVALUATE_EVENT_PREFIX)) return this._skip(onSettled, 'evaluate_path');
    const key = job.event.sessionId ?? `event:${job.event.eventId}`;
    const now = this.clock();
    const prior = this.sessions.get(key);
    if (prior && now - prior.at < this.config.sessionDedupeMs) return this._skip(onSettled, 'session_reviewed', prior.verdict ?? undefined);
    this.hourly = this.hourly.filter(t => now - t < HOUR);
    if (this.hourly.length >= this.config.maxPerHour) return this._skip(onSettled, 'hourly_cap');
    if (this.queue.length >= this.config.queueMax) return this._skip(onSettled, 'queue_full');
    const mark = { at: now, verdict: null };
    this.sessions.set(key, mark);
    this.hourly.push(now);
    this.queue.push({ job, cb: onSettled, key, mark });
    this.stats.queuedTotal++;
    this._pump();
  }

  _pump() {
    if (this.inFlight > 0 || !this.queue.length || this.stopped) return;
    const item = this.queue.shift();
    this.inFlight++;
    this.current = this._run(item).finally(() => { this.inFlight--; this.current = null; this._pump(); });
  }

  async _run(item) {
    const { cb } = item;
    // fix m4: the agent first, so an unavailable agent takes no rate-limit token; like budget/rate skips it refunds (M3)
    let agent = null;
    try { agent = await this.getAgent?.(); } catch { agent = null; }
    if (!agent || typeof agent.evaluateEvent !== 'function') { this._refund(item); return this._skip(cb, 'agent_unavailable'); }
    const terms = this._terms();
    let canSpend = terms.free;
    if (!canSpend) { try { canSpend = await this.budget.canSpend(terms.reserveUsd); } catch { canSpend = false; } }
    if (!canSpend) { this._refund(item); return this._skip(cb, 'budget_exhausted'); }
    if (!this.limiter.tryAcquire()) { this._refund(item); return this._skip(cb, 'rate_limited'); }
    const before = await this._probeCost();
    try { if (!terms.free) await this.budget.record(terms.reserveUsd); this.stats.reservedUsd = round6(this.stats.reservedUsd + terms.reserveUsd); } catch { /* the reserve is best effort */ }
    try {
      await this._review(item, agent, terms);
    } finally {
      await this._reconcile(before, terms);
    }
  }

  /** While the local model answers (llm-fallback.js) a call costs nothing and takes minutes: no reserve, a longer limit. What the
   *  cost probe finds afterwards is charged in any case. */
  _terms() {
    let free = false;
    try { free = this.isFree() === true; } catch { free = false; }
    return free ? { free, reserveUsd: 0, timeoutMs: this.config.localTimeoutMs ?? this.config.timeoutMs } : { free, reserveUsd: this.config.reserveUsd, timeoutMs: this.config.timeoutMs };
  }

  /** The reviewing agent's cumulative tracked cost (USD), or null when the tracker is unavailable or returns junk. */
  async _probeCost() {
    if (typeof this.costProbe !== 'function') return null;
    try { const v = Number(await this.costProbe()); return Number.isFinite(v) && v >= 0 ? v : null; } catch { return null; }
  }

  /** fix m8: the review's actual cost = the tracker delta across it (else the reserve), never less than the reserve
   *  already charged (SafetyBudget cannot refund); the excess over the reserve is charged now, so the partition's
   *  daily cap holds on actual spend. Never throws. */
  async _reconcile(before, { reserveUsd }) {
    const after = before === null ? null : await this._probeCost();
    const actual = before !== null && after !== null && after >= before ? after - before : reserveUsd;
    const extra = round6(Math.max(0, actual - reserveUsd));
    this.stats.chargedUsd = round6(this.stats.chargedUsd + reserveUsd + extra);
    if (extra > 0) { try { await this.budget.record(extra); } catch { /* best effort, like the reserve */ } }
  }

  async _review({ job, cb, key }, agent, { timeoutMs }) {
    let timer;
    const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve('timeout'), timeoutMs); timer.unref?.(); });
    let call = null;
    try {
      const input = reviewInput(job);
      // final fix I1-I3: the whole agent run (and every continuation it starts) is in the core private scope: the agent
      // publishes whitelisted event fields only, verdict broadcasts carry no preview, no KB/vector write-back, no eval call
      call = Promise.resolve().then(() => runPrivate(() => agent.evaluateEvent(input.sellerId, input, { evaluationType: GREY_REVIEW_TYPE, entityId: job.event.eventId })));
      const res = await Promise.race([call, timeout]);
      if (res === 'timeout') {
        this._skip(cb, 'timeout');
        // concurrency 1 across a timeout: hold the slot until the agent settles, at most one more timeoutMs
        let grace;
        await Promise.race([call.then(() => {}, () => {}), new Promise(r => { grace = setTimeout(r, timeoutMs); grace.unref?.(); })]);
        clearTimeout(grace);
        return;
      }
      const verdict = verdictOf(res);
      this.sessions.set(key, { at: this.clock(), verdict });
      this.stats.done++;
      this._settle(cb, { status: 'done', verdict });
    } catch (err) {
      const code = errorCode(err);
      this.log(`[ato] grey-zone review failed for ${job.event.eventId}: ${code}`);
      this._skip(cb, 'agent_error', undefined, `agent_error:${code}`);
    } finally {
      clearTimeout(timer);
    }
  }

  async stop({ timeoutMs = 5000 } = {}) {
    this.stopped = true;
    for (const item of this.queue.splice(0)) this._skip(item.cb, 'stopped');
    if (this.current) {
      let t;
      await Promise.race([this.current, new Promise(r => { t = setTimeout(r, timeoutMs); t.unref?.(); })]);
      clearTimeout(t);
    }
  }

  status() {
    const now = this.clock();
    return {
      enabled: this.enabled, queued: this.queue.length, inFlight: this.inFlight, done: this.stats.done, skipped: this.stats.skipped,
      skippedBy: { ...this.stats.skippedBy }, reservedUsd: this.stats.reservedUsd, chargedUsd: this.stats.chargedUsd, hourlyUsed: this.hourly.filter(t => now - t < HOUR).length
    };
  }
}

const bounded = (v, dflt, min, max) => { const n = Number(v); return v !== undefined && v !== '' && Number.isFinite(n) && n >= min && n <= max ? n : dflt; };

/** The reviewing agent's cumulative cost in the shared cost tracker (its LLM calls are recorded under its agent id). */
export const trackerCostProbe = (agentId = REVIEW_AGENT_ID) => async () => (await import('../../agents/core/cost-tracker.js')).getCostTracker().getAgentCost(agentId)?.totalCostUsd ?? 0;

export function createGreyZoneReviewer({ env = process.env, getAgent, log = (m) => console.warn(m), clock = Date.now, redisProvider = () => (isRedisAvailable() ? getRedisClient() : null), costProbe = trackerCostProbe() } = {}) {
  const config = {
    ...REVIEW_DEFAULTS,
    maxPerHour: bounded(env.ATO_REVIEW_MAX_PER_HOUR, REVIEW_DEFAULTS.maxPerHour, 0, 1000),
    dailyBudgetUsd: bounded(env.ATO_REVIEW_DAILY_BUDGET_USD, REVIEW_DEFAULTS.dailyBudgetUsd, 0, 3),
    callsPerMinute: bounded(env.ATO_REVIEW_CALLS_PER_MINUTE, REVIEW_DEFAULTS.callsPerMinute, 1, 120)
  };
  const budget = new SafetyBudget({ dailyCapUsd: config.dailyBudgetUsd, redisProvider, keyPrefix: REVIEW_BUDGET_PREFIX, defaultCapUsd: REVIEW_DEFAULTS.dailyBudgetUsd });
  const limiter = new SafetyRateLimiter({ perMinute: config.callsPerMinute });
  return new GreyZoneReviewer({ getAgent, budget, limiter, costProbe, isFree: () => platformAnswersLocally(env), enabled: String(env.ATO_AGENT_REVIEW ?? 'true').toLowerCase() !== 'false', config, clock, log });
}
