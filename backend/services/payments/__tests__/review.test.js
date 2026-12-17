// Plan P2 rulings 15-16 (R3): off by default; per-run, hourly and daily-dollar caps (reserve + reconcile against the cost
// tracker, the ATO-2 mechanism); concurrency 1; every review in the private scope with the review context; code-only results.
import { describe, it, expect, vi } from 'vitest';
import { PaymentsGreyReviewer, createPaymentsReviewer, REVIEW_DEFAULTS, verdictOf } from '../review.js';
import { inPrivateScope } from '../../../agents/core/private-scope.js';
import { currentReview } from '../agent/review-context.js';

const ctx = Object.freeze({ checkoutId: 'CHK-R-000001', score: 45, band: 'grey', factors: ['device_cards_h24'], amountBand: '25_to_100', resaleClass: 'high', cardType: 'credit', networkType: 'residential', shipKind: 'none', accountAgeBand: '365d_plus', channel: 'web', counts: {} });
const budget = (cap = 1) => { let spent = 0; return { canSpend: vi.fn(async (x) => spent + x <= cap), record: vi.fn(async (x) => { spent += x; }), spent: () => spent }; };
const limiter = (ok = true) => ({ tryAcquire: vi.fn(() => ok) });
const agentReturning = (action, seen = []) => ({ review: vi.fn(async (input) => { seen.push({ input, priv: inPrivateScope(), ctx: currentReview() }); return { result: { recommendation: { action, confidence: 0.7, reason: 'free text CHK-R-000001' } } }; }) });
const make = (over = {}) => new PaymentsGreyReviewer({ getAgent: async () => agentReturning('BLOCK'), buildContext: async () => ctx, budget: budget(), limiter: limiter(), enabled: true, config: { ...REVIEW_DEFAULTS }, log: () => {}, ...over });
const job = (i = 1, runId = 'PSIM-R') => ({ checkoutId: `CHK-R-${String(i).padStart(6, '0')}`, runId, raw: {} });
const drain = (r) => new Promise((resolve) => { const t = setInterval(() => { if (!r.inFlight && !r.queue.length) { clearInterval(t); resolve(); } }, 2); });

describe('PaymentsGreyReviewer', () => {
  it('off by default: createPaymentsReviewer is disabled unless PAYMENTS_AGENT_REVIEW is exactly "true"; a disabled reviewer never calls the agent', async () => {
    for (const env of [{}, { PAYMENTS_AGENT_REVIEW: 'false' }, { PAYMENTS_AGENT_REVIEW: 'TRUE' }, { PAYMENTS_AGENT_REVIEW: '1' }]) {
      expect(createPaymentsReviewer({ env, getDb: () => ({}), redisProvider: () => null, costProbe: null }).status().enabled).toBe(false);
    }
    expect(createPaymentsReviewer({ env: { PAYMENTS_AGENT_REVIEW: 'true' }, getDb: () => ({}), redisProvider: () => null, costProbe: null }).status().enabled).toBe(true);
    const getAgent = vi.fn();
    const r = make({ enabled: false, getAgent });
    const cb = vi.fn();
    r.enqueue(job(), cb);
    expect(cb).toHaveBeenCalledWith({ status: 'skipped', reason: 'disabled_by_env' });
    expect(getAgent).not.toHaveBeenCalled();
  });
  it('runs the agent in the private scope with the review context; the input is identity-free; the settled result is code-only', async () => {
    const seen = [];
    const r = make({ getAgent: async () => agentReturning('BLOCK', seen) });
    const cb = vi.fn();
    r.enqueue(job(), cb);
    await drain(r);
    expect(seen[0].priv).toBe(true);
    expect(seen[0].ctx).toBe(ctx);
    expect(JSON.stringify(seen[0].input)).not.toMatch(/CHK-|BYR-|SLR-|PSIM-/);
    expect(cb).toHaveBeenCalledWith({ status: 'done', verdict: 'BLOCK' });
    expect(JSON.stringify(cb.mock.calls)).not.toContain('free text');
  });
  it('per-run cap, hourly cap and queue cap are enforced at enqueue with their own skip reasons', async () => {
    const r = make({ config: { ...REVIEW_DEFAULTS, maxPerRun: 2, maxPerHour: 3, queueMax: 25 } });
    const reasons = [];
    for (let i = 1; i <= 3; i++) r.enqueue(job(i, 'PSIM-A'), (x) => reasons.push(x.reason ?? x.status));
    r.enqueue(job(4, 'PSIM-B'), (x) => reasons.push(x.reason ?? x.status));
    r.enqueue(job(5, 'PSIM-C'), (x) => reasons.push(x.reason ?? x.status));
    await drain(r);
    expect(reasons.filter(x => x === 'run_cap')).toHaveLength(1);
    expect(reasons.filter(x => x === 'hourly_cap')).toHaveLength(1);
    expect(r.status()).toMatchObject({ done: 3, hourlyUsed: 3, runsTracked: 2, caps: { maxPerRun: 2, maxPerHour: 3 } });
  });
  it('budget exhausted / rate limited / agent unavailable / no context skip with refunds (the slot is given back)', async () => {
    for (const [over, reason] of [[{ budget: budget(0) }, 'budget_exhausted'], [{ limiter: limiter(false) }, 'rate_limited'], [{ getAgent: async () => null }, 'agent_unavailable'], [{ buildContext: async () => null }, 'context_unavailable']]) {
      const r = make({ ...over, config: { ...REVIEW_DEFAULTS, maxPerRun: 1, maxPerHour: 1 } });
      const cb = vi.fn();
      r.enqueue(job(1), cb);
      await drain(r);
      expect(cb).toHaveBeenCalledWith({ status: 'skipped', reason });
      expect(r.status().hourlyUsed).toBe(0);
      const cb2 = vi.fn();
      r.enqueue(job(2), cb2);               // refunded: the same run may be offered again
      await drain(r);
      expect(cb2.mock.calls[0][0].reason).not.toBe('run_cap');
    }
  });
  it('reserve then reconcile: charges $0.02 per started review plus any tracked excess, never less than the reserve', async () => {
    let cost = 10;
    const b = budget(5);
    const r = make({ budget: b, costProbe: async () => cost, getAgent: async () => ({ review: async () => { cost += 0.05; return { result: { recommendation: { action: 'CHALLENGE' } } }; } }) });
    r.enqueue(job(1), () => {});
    await drain(r);
    expect(r.status().reservedUsd).toBe(0.02);
    expect(r.status().chargedUsd).toBe(0.05);
    expect(b.spent()).toBeCloseTo(0.05, 6);
    const cheap = make({ budget: budget(5), costProbe: async () => 1, getAgent: async () => agentReturning('CHALLENGE') });
    cheap.enqueue(job(1), () => {});
    await drain(cheap);
    expect(cheap.status().chargedUsd).toBe(0.02);
  });
  it('a timeout settles at once (skipped: timeout) but keeps the single slot until the agent settles; errors are codes', async () => {
    let release;
    const slow = { review: () => new Promise((res) => { release = () => res({ result: { recommendation: { action: 'BLOCK' } } }); }) };
    const r = make({ getAgent: async () => slow, config: { ...REVIEW_DEFAULTS, timeoutMs: 20 } });
    const a = vi.fn(); const b = vi.fn();
    r.enqueue(job(1), a); r.enqueue(job(2), b);
    await new Promise(res => setTimeout(res, 40));
    expect(a).toHaveBeenCalledWith({ status: 'skipped', reason: 'timeout' });
    expect(b).not.toHaveBeenCalled();                                  // concurrency 1 across the timeout
    release();
    await drain(r);
    const e = make({ getAgent: async () => ({ review: async () => { throw Object.assign(new Error('provider said CHK-R-000001'), { code: 'EPROVIDER' }); } }) });
    const cb = vi.fn();
    e.enqueue(job(1), cb);
    await drain(e);
    expect(cb).toHaveBeenCalledWith({ status: 'skipped', reason: 'agent_error' });
    expect(e.status().skippedBy).toMatchObject({ 'agent_error:EPROVIDER': 1 });
  });
  it('verdictOf accepts only APPROVE / CHALLENGE / BLOCK; stop skips the queue', async () => {
    expect(verdictOf({ result: { recommendation: { action: 'BLOCK' } } })).toBe('BLOCK');
    expect(verdictOf({ result: { decision: 'CHALLENGE' } })).toBe('CHALLENGE');
    for (const bad of [{ result: { recommendation: { action: 'REJECT' } } }, {}, null, { result: { recommendation: { action: 'block' } } }]) expect(verdictOf(bad)).toBeNull();
    const r = make({ getAgent: async () => ({ review: () => new Promise(() => {}) }), config: { ...REVIEW_DEFAULTS, timeoutMs: 10000 } });
    const later = vi.fn();
    r.enqueue(job(1), () => {}); r.enqueue(job(2), later);
    await r.stop({ timeoutMs: 10 });
    expect(later).toHaveBeenCalledWith({ status: 'skipped', reason: 'stopped' });
  });
  it('env overrides are clamped to REVIEW_LIMITS', () => {
    const r = createPaymentsReviewer({ env: { PAYMENTS_AGENT_REVIEW: 'true', PAYMENTS_REVIEW_DAILY_BUDGET_USD: '50', PAYMENTS_REVIEW_MAX_PER_HOUR: '-3', PAYMENTS_REVIEW_MAX_PER_RUN: '7', PAYMENTS_REVIEW_CALLS_PER_MINUTE: 'abc' }, getDb: () => ({}), redisProvider: () => null, costProbe: null });
    expect(r.status().caps).toEqual({ maxPerRun: 7, maxPerHour: REVIEW_DEFAULTS.maxPerHour, dailyBudgetUsd: REVIEW_DEFAULTS.dailyBudgetUsd, reserveUsd: 0.02 });
  });
});
