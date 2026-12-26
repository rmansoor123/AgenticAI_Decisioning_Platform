// backend/services/payments/disputes/drafter.js
/**
 * The representment drafter (spec §7 "Real LLM, paid, capped; failure leaves the case for a manual packet"; plan P3 R3-R5).
 * NOT an agent: one structured call through a private, attempt-capped LLMClient (drafter-client.js), so no learning,
 * feedback, messenger, threshold, active-learning, policy-engine or judge path exists. Off unless PAYMENTS_DISPUTE_DRAFTER is
 * exactly 'true' (read once, at construction). Caps: per simulator run, per process-hour (both in-process), a Redis-backed
 * daily dollar budget (own partition safety:spend:payments_drafter), a rate limiter, a per-draft worst-case cap on every
 * provider attempt and at most maxAttempts attempts; a $0.01 reserve per started draft reconciled lateReconcileMs after the
 * call settles against the cost tracker's PAYMENTS_DRAFTER entry (exact). Every skip before the call refunds the run and
 * hourly slots. Concurrency 1: a new draft starts only after the previous call settled and was reconciled. The attempt id is
 * handed to onStart (the service writes it before the call); a timeout settles the attempt at once as `timeout` and the
 * late result is never settled (R5). The result carries the sanitized output and the check codes whether it passed or not.
 */
import { platformAnswersLocally } from '../../../agents/core/llm-fallback.js';
import { randomBytes } from 'crypto';
import { SafetyBudget } from '../../../agents/core/safety/budget.js';
import { SafetyRateLimiter } from '../../../agents/core/safety/llm-rate-limiter.js';
import { getRedisClient, isRedisAvailable } from '../../../shared/common/redis-client.js';
import { checkPacket, sanitizePacket, approvedPacket } from '../../../agents/core/payment-risk/representment.js';
import { parseDraftOutput } from './drafter-prompt.js';
import { createDraftClient } from './drafter-client.js';
import { phrasesFor } from './evidence-config.js';
import { toLetters } from '../../../agents/core/payment-risk/hashing.js';

export const DRAFTER_AGENT_ID = 'PAYMENTS_DRAFTER';
export const DRAFTER_BUDGET_PREFIX = 'safety:spend:payments_drafter';
export const DRAFTER_DEFAULTS = Object.freeze({ maxPerRun: 5, maxPerHour: 10, dailyBudgetUsd: 0.25, callsPerMinute: 6, reserveUsd: 0.01, perDraftCapUsd: 0.02, maxAttempts: 2, maxTokens: 900, timeoutMs: 45000, localTimeoutMs: 300000, lateReconcileMs: 30000, queueMax: 25 });
export const DRAFTER_LIMITS = Object.freeze({ maxPerRun: [0, 50], maxPerHour: [0, 100], dailyBudgetUsd: [0, 1], callsPerMinute: [1, 60] });
const HOUR = 3600000;
const round6 = (n) => Math.round(n * 1e6) / 1e6;

export class RepresentmentDrafter {
  constructor({ createClient, budget, limiter, costProbe = null, isFree = () => false, enabled = false, config = DRAFTER_DEFAULTS, phrases = null, clock = Date.now, log = (m) => console.warn(m) }) {
    Object.assign(this, { createClient, budget, limiter, costProbe, isFree, phrases, enabled: enabled === true, config: { ...DRAFTER_DEFAULTS, ...config }, clock, log });
    this.queue = [];
    this.busy = false;
    this.current = null;
    this.hourly = [];
    this.perRun = new Map();
    this.stopped = false;
    this._wakeLate = null;
    this.stats = { queuedTotal: 0, done: 0, passed: 0, rejected: 0, failed: 0, timeouts: 0, skipped: 0, skippedBy: {}, reservedUsd: 0, chargedUsd: 0 };
  }

  _settle(fn, result) { try { const r = fn?.(result); if (r && typeof r.then === 'function') r.then(undefined, () => {}); } catch { /* the service counts its own failures */ } }
  _count(reason) {
    this.stats.skipped++;
    this.stats.skippedBy[reason] = (this.stats.skippedBy[reason] || 0) + 1;
  }
  _skip(cbs, reason) {
    this._count(reason);
    this._settle(cbs.onSettled, { status: 'skipped', reason });
  }
  _refund(item) {
    const i = this.hourly.indexOf(item.at);
    if (i >= 0) this.hourly.splice(i, 1);
    const n = this.perRun.get(item.runKey) || 0;
    if (n <= 1) this.perRun.delete(item.runKey); else this.perRun.set(item.runKey, n - 1);
  }
  _abort(item, reason) { this._refund(item); this._skip(item.cbs, reason); }

  enqueue(job, cbs) {
    if (!this.enabled) return this._skip(cbs, 'disabled_by_env');
    if (this.stopped) return this._skip(cbs, 'stopped');
    const now = this.clock();
    const runKey = typeof job?.runId === 'string' ? job.runId : 'none';
    if ((this.perRun.get(runKey) || 0) >= this.config.maxPerRun) return this._skip(cbs, 'run_cap');
    this.hourly = this.hourly.filter(t => now - t < HOUR);
    if (this.hourly.length >= this.config.maxPerHour) return this._skip(cbs, 'hourly_cap');
    if (this.queue.length >= this.config.queueMax) return this._skip(cbs, 'queue_full');
    this.perRun.set(runKey, (this.perRun.get(runKey) || 0) + 1);
    this.hourly.push(now);
    this.queue.push({ job, cbs, at: now, runKey, settled: false });
    this.stats.queuedTotal++;
    this._pump();
  }

  _pump() {
    if (this.busy || !this.queue.length || this.stopped) return;
    const item = this.queue.shift();
    this.busy = true;
    this.current = this._run(item).catch((err) => this.log(`[payments] drafter run failed: ${err?.code || err?.name || 'error'}`))
      .finally(() => { this.busy = false; this.current = null; this._pump(); });
  }

  /** While the local model answers (llm-fallback.js) a call costs nothing and takes minutes: no reserve, a longer limit. What the
   *  cost probe finds afterwards is charged in any case. */
  _terms() {
    let free = false;
    try { free = this.isFree() === true; } catch { free = false; }
    return free ? { free, reserveUsd: 0, timeoutMs: this.config.localTimeoutMs ?? this.config.timeoutMs } : { free, reserveUsd: this.config.reserveUsd, timeoutMs: this.config.timeoutMs };
  }

  async _probe() {
    if (typeof this.costProbe !== 'function') return null;
    try { const v = Number(await this.costProbe()); return Number.isFinite(v) && v >= 0 ? v : null; } catch { return null; }
  }

  async _reconcile(before, { reserveUsd }) {
    const after = before === null ? null : await this._probe();
    const actual = before !== null && after !== null && after >= before ? after - before : reserveUsd;
    const extra = round6(Math.max(0, actual - reserveUsd));
    this.stats.chargedUsd = round6(this.stats.chargedUsd + reserveUsd + extra);
    if (extra > 0) { try { await this.budget.record(extra); } catch { /* best effort */ } }
  }

  _lateWait() {
    const ms = Number(this.config.lateReconcileMs) || 0;
    if (ms <= 0 || this.stopped) return Promise.resolve();
    return new Promise((resolve) => {
      const t = setTimeout(done, ms);
      t.unref?.();
      const self = this;
      function done() { clearTimeout(t); self._wakeLate = null; resolve(); }
      this._wakeLate = done;
    });
  }

  _settleAttempt(item, result) {
    if (item.settled) return;
    item.settled = true;
    this._settle(item.cbs.onSettled, result);
  }

  async _run(item) {
    if (this.stopped) return this._abort(item, 'stopped');
    const terms = this._terms();
    let canSpend = terms.free;
    if (!canSpend) { try { canSpend = await this.budget.canSpend(terms.reserveUsd); } catch { canSpend = false; } }
    if (!canSpend) return this._abort(item, 'budget_exhausted');
    if (!this.limiter.tryAcquire()) return this._abort(item, 'rate_limited');
    const attemptId = `PDA-${toLetters(randomBytes(8).toString('hex'))}`;   // random, digit-free (16 letters a-p)
    let started = false;
    try { started = (await item.cbs.onStart?.(attemptId)) === true; } catch { started = false; }
    if (!started) return this._abort(item, 'not_needed');
    if (this.stopped) { this._refund(item); this._count('stopped'); return this._settleAttempt(item, { status: 'skipped', reason: 'stopped', attemptId }); }
    // The private client first: a disabled LLM (no key, USE_LLM unset) is skipped before any reserve and refunds the slots.
    let client = null;
    try { client = this.createClient({ capUsd: this.config.perDraftCapUsd, maxAttempts: this.config.maxAttempts }); } catch { client = null; }
    const { llm, cap } = client ?? {};
    if (!llm?.enabled || typeof llm.complete !== 'function') { this._refund(item); this._count('llm_disabled'); return this._settleAttempt(item, { status: 'skipped', reason: 'llm_disabled', attemptId }); }
    const before = await this._probe();
    try { if (!terms.free) await this.budget.record(terms.reserveUsd); this.stats.reservedUsd = round6(this.stats.reservedUsd + terms.reserveUsd); } catch { /* best effort */ }
    const { system, user } = item.job.prompt;
    const call = Promise.resolve().then(() => llm.complete(system, user, { maxTokens: this.config.maxTokens, temperature: 0.2, skipCache: true, phase: 'payments_representment' }));
    const finish = call.then(() => {}, () => {}).then(() => this._lateWait()).then(() => this._reconcile(before, terms));
    let timer;
    const timeout = new Promise((r) => { timer = setTimeout(() => r('timeout'), terms.timeoutMs); timer.unref?.(); });
    let res;
    try { res = await Promise.race([call, timeout]); } catch { res = null; } finally { clearTimeout(timer); }
    const costUsd = round6(cap?.spentUsd ?? 0);
    if (res === 'timeout') {
      this.stats.timeouts++;
      this._settleAttempt(item, { status: 'timeout', reason: 'timeout', attemptId, costUsd });
    } else if (!res || typeof res.content !== 'string') {
      this.stats.failed++;
      this._settleAttempt(item, { status: 'failed', reason: (cap?.refused ?? 0) > 0 ? 'cap_reached' : 'llm_failed', attemptId, costUsd });
    } else {
      this.stats.done++;
      const parsed = parseDraftOutput(res.content);
      if (!parsed.ok) {
        this.stats.rejected++;
        this._settleAttempt(item, { status: 'rejected', reason: 'checks_failed', codes: [parsed.code], output: null, attemptId, costUsd });
      } else {
        let check;
        let { packet } = parsed;
        try {
          const phrases = this.phrases ?? phrasesFor(item.job.facts);
          check = checkPacket(packet, item.job.facts, { phrases });
          if (check.ok) packet = approvedPacket(packet, item.job.facts, { phrases });
        } catch { check = { ok: false, codes: ['check_error'] }; }
        this.stats[check.ok ? 'passed' : 'rejected']++;
        this._settleAttempt(item, { status: check.ok ? 'passed' : 'rejected', reason: check.ok ? null : 'checks_failed', codes: check.codes, output: sanitizePacket(packet), attemptId, costUsd });
      }
    }
    await finish;   // the next draft starts only after this call settled and was reconciled
  }

  async stop({ timeoutMs = 5000 } = {}) {
    this.stopped = true;
    for (const item of this.queue.splice(0)) this._abort(item, 'stopped');
    this._wakeLate?.();
    if (this.current) {
      let t;
      await Promise.race([this.current, new Promise(r => { t = setTimeout(r, timeoutMs); t.unref?.(); })]);
      clearTimeout(t);
    }
  }

  status() {
    const now = this.clock();
    return {
      enabled: this.enabled, queued: this.queue.length, inFlight: this.busy ? 1 : 0, done: this.stats.done, passed: this.stats.passed, rejected: this.stats.rejected,
      failed: this.stats.failed, timeouts: this.stats.timeouts, skipped: this.stats.skipped, skippedBy: { ...this.stats.skippedBy },
      reservedUsd: this.stats.reservedUsd, chargedUsd: this.stats.chargedUsd, hourlyUsed: this.hourly.filter(t => now - t < HOUR).length, runsTracked: this.perRun.size,
      caps: { maxPerRun: this.config.maxPerRun, maxPerHour: this.config.maxPerHour, dailyBudgetUsd: this.config.dailyBudgetUsd, reserveUsd: this.config.reserveUsd, perDraftCapUsd: this.config.perDraftCapUsd, maxAttempts: this.config.maxAttempts }
    };
  }
}

const bounded = (v, dflt, [min, max]) => { const n = Number(v); return v !== undefined && v !== '' && Number.isFinite(n) && n >= min && n <= max ? n : dflt; };
export const drafterCostProbe = () => async () => (await import('../../../agents/core/cost-tracker.js')).getCostTracker().getAgentCost(DRAFTER_AGENT_ID)?.totalCostUsd ?? 0;

export function createRepresentmentDrafter({ env = process.env, log = (m) => console.warn(m), clock = Date.now, redisProvider = () => (isRedisAvailable() ? getRedisClient() : null), costProbe = drafterCostProbe(), createClient = null } = {}) {
  const config = {
    ...DRAFTER_DEFAULTS,
    maxPerRun: bounded(env.PAYMENTS_DRAFTER_MAX_PER_RUN, DRAFTER_DEFAULTS.maxPerRun, DRAFTER_LIMITS.maxPerRun),
    maxPerHour: bounded(env.PAYMENTS_DRAFTER_MAX_PER_HOUR, DRAFTER_DEFAULTS.maxPerHour, DRAFTER_LIMITS.maxPerHour),
    dailyBudgetUsd: bounded(env.PAYMENTS_DRAFTER_DAILY_BUDGET_USD, DRAFTER_DEFAULTS.dailyBudgetUsd, DRAFTER_LIMITS.dailyBudgetUsd),
    callsPerMinute: bounded(env.PAYMENTS_DRAFTER_CALLS_PER_MINUTE, DRAFTER_DEFAULTS.callsPerMinute, DRAFTER_LIMITS.callsPerMinute)
  };
  const budget = new SafetyBudget({ dailyCapUsd: config.dailyBudgetUsd, redisProvider, keyPrefix: DRAFTER_BUDGET_PREFIX, defaultCapUsd: DRAFTER_DEFAULTS.dailyBudgetUsd, clock });
  const limiter = new SafetyRateLimiter({ perMinute: config.callsPerMinute, clock });
  return new RepresentmentDrafter({
    createClient: createClient ?? ((o) => createDraftClient({ agentId: DRAFTER_AGENT_ID, ...o })),
    budget, limiter, costProbe, isFree: () => platformAnswersLocally(env), enabled: env.PAYMENTS_DISPUTE_DRAFTER === 'true', config, clock, log
  });
}
