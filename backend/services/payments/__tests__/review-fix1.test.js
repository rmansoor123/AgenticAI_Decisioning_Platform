// Task 7 fix round 1. I-1: cost the tracker records AFTER the agent call settled (the safety runtime's fire-and-forget
// post-decision checks) is charged to the payments daily budget by the late reconcile, and the next review starts only
// after it. M-2: a new review never starts while an earlier timed-out call is in flight (agent_busy, refunded). M-3: stop()
// is checked after every await before the reserve and immediately before the agent call.
import { describe, it, expect, vi } from 'vitest';
import { PaymentsGreyReviewer, createPaymentsReviewer, REVIEW_DEFAULTS, REVIEW_LATE_RECONCILE_MS } from '../review.js';

const ctx = Object.freeze({ checkoutId: 'CHK-F-000001', score: 45, band: 'grey', factors: [], amountBand: null, resaleClass: null, cardType: null, networkType: null, shipKind: null, accountAgeBand: null, channel: null, counts: {} });
const budget = (cap = 5) => { let spent = 0; return { canSpend: vi.fn(async (x) => spent + x <= cap), record: vi.fn(async (x) => { spent += x; }), spent: () => spent }; };
const limiter = () => ({ tryAcquire: vi.fn(() => true) });
const make = (over = {}) => new PaymentsGreyReviewer({ getAgent: async () => ({ review: async () => ({ result: { recommendation: { action: 'BLOCK' } } }) }), buildContext: async () => ctx, budget: budget(), limiter: limiter(), enabled: true, config: { ...REVIEW_DEFAULTS }, log: () => {}, ...over });
const job = (i = 1) => ({ checkoutId: `CHK-F-${String(i).padStart(6, '0')}`, runId: 'PSIM-F', raw: {} });
const drain = (r) => new Promise((resolve) => { const t = setInterval(() => { if (!r.inFlight && !r.queue.length) { clearInterval(t); resolve(); } }, 2); });
const wait = (ms) => new Promise(r => setTimeout(r, ms));

describe('I-1: late-tracked cost is charged to the payments budget', () => {
  // the agent call settles at once; the safety runtime's post-decision checks record 0.05 in the tracker 20 ms later
  const lateSpender = (state) => ({ review: async () => { setTimeout(() => { state.cost += 0.05; }, 20); return { result: { recommendation: { action: 'BLOCK' } } }; } });
  it('a late reconcile charges cost tracked after the decision; without the wait it would be missed', async () => {
    const state = { cost: 1 };
    const b = budget();
    const r = make({ budget: b, costProbe: async () => state.cost, getAgent: async () => lateSpender(state), config: { ...REVIEW_DEFAULTS, lateReconcileMs: 60 } });
    const cb = vi.fn();
    r.enqueue(job(1), cb);
    await wait(10);
    expect(cb).toHaveBeenCalledWith({ status: 'done', verdict: 'BLOCK' });   // the decision does not wait for the reconcile
    expect(r.status().inFlight).toBe(1);                                       // the slot is held through the late window
    await drain(r);
    expect(r.status().chargedUsd).toBe(0.05);
    expect(b.spent()).toBeCloseTo(0.05, 6);
    // non-vacuity: with no late wait the same review is charged only the reserve
    const s2 = { cost: 1 };
    const r2 = make({ costProbe: async () => s2.cost, getAgent: async () => lateSpender(s2), config: { ...REVIEW_DEFAULTS, lateReconcileMs: 0 } });
    r2.enqueue(job(1), () => {});
    await drain(r2);
    expect(r2.status().chargedUsd).toBe(0.02);
  });
  it('the next review starts only after the previous late reconcile (disjoint windows, no double charge)', async () => {
    const state = { cost: 1 };
    const starts = [];
    const agent = { review: async () => { starts.push(Date.now()); setTimeout(() => { state.cost += 0.05; }, 10); return { result: { recommendation: { action: 'CHALLENGE' } } }; } };
    const r = make({ costProbe: async () => state.cost, getAgent: async () => agent, config: { ...REVIEW_DEFAULTS, lateReconcileMs: 40 } });
    r.enqueue(job(1), () => {}); r.enqueue(job(2), () => {});
    await drain(r);
    expect(starts).toHaveLength(2);
    expect(starts[1] - starts[0]).toBeGreaterThanOrEqual(35);
    expect(r.status().chargedUsd).toBe(0.1);                                   // 0.05 each, not 0.05 + 0.10
  });
  it('production default: createPaymentsReviewer waits 30 s before reconciling; stop() cuts the wait short and reconciles', async () => {
    expect(REVIEW_LATE_RECONCILE_MS).toBe(30000);
    const state = { cost: 1 };
    const r = createPaymentsReviewer({ env: { PAYMENTS_AGENT_REVIEW: 'true' }, getDb: () => ({}), redisProvider: () => null, costProbe: async () => state.cost, getAgent: async () => lateSpender(state), log: () => {} });
    expect(r.config.lateReconcileMs).toBe(30000);
    r.buildContext = async () => ctx;
    const cb = vi.fn();
    r.enqueue(job(1), cb);
    await vi.waitFor(() => expect(state.cost).toBe(1.05), { timeout: 10000, interval: 5 });   // booked: 20 ms after the call, later on a busy host
    expect(cb).toHaveBeenCalledWith({ status: 'done', verdict: 'BLOCK' });
    expect(r.status().chargedUsd).toBe(0);                                     // still inside the 30 s window
    await r.stop({ timeoutMs: 1000 });
    expect(r.status().chargedUsd).toBe(0.05);
  });
});

describe('M-2: single in-flight agent call', () => {
  it('after a timeout plus grace, later reviews are skipped agent_busy (refunded) while the call never settles', async () => {
    let calls = 0;
    const hung = { review: () => { calls++; return new Promise(() => {}); } };   // a never-resolving LLM call
    const r = make({ getAgent: async () => hung, config: { ...REVIEW_DEFAULTS, timeoutMs: 15, maxPerRun: 5 } });
    const a = vi.fn(); const b = vi.fn(); const c = vi.fn();
    r.enqueue(job(1), a); r.enqueue(job(2), b);
    await wait(60);
    expect(a).toHaveBeenCalledWith({ status: 'skipped', reason: 'timeout' });
    expect(b).toHaveBeenCalledWith({ status: 'skipped', reason: 'agent_busy' });
    r.enqueue(job(3), c);
    await drain(r);
    expect(c).toHaveBeenCalledWith({ status: 'skipped', reason: 'agent_busy' });
    expect(calls).toBe(1);                                                    // no second agent run on the instance
    expect(r.status()).toMatchObject({ hourlyUsed: 1, skippedBy: { agent_busy: 2, timeout: 1 } });
  });
  it('once the timed-out call settles (and is reconciled), reviews run again', async () => {
    let release;
    let calls = 0;
    const slow = { review: () => { calls++; return calls === 1 ? new Promise((res) => { release = () => res({ result: { recommendation: { action: 'BLOCK' } } }); }) : Promise.resolve({ result: { recommendation: { action: 'APPROVE' } } }); } };
    const r = make({ getAgent: async () => slow, config: { ...REVIEW_DEFAULTS, timeoutMs: 15 } });
    r.enqueue(job(1), () => {});
    await wait(50);
    release();
    await wait(5);
    const cb = vi.fn();
    r.enqueue(job(2), cb);
    await drain(r);
    expect(cb).toHaveBeenCalledWith({ status: 'done', verdict: 'APPROVE' });
    expect(calls).toBe(2);
  });
});

describe('M-3: stop before the first paid call', () => {
  for (const [stage, over] of [
    ['getAgent', (gate, review) => ({ getAgent: async () => { await gate; return { review }; } })],
    ['buildContext', (gate) => ({ buildContext: async () => { await gate; return ctx; } })],
    ['canSpend', (gate) => ({ budget: { canSpend: async () => { await gate; return true; }, record: vi.fn(async () => {}) } })]
  ]) {
    it(`a stop while ${stage} is pending: no reserve, no agent call, settled stopped and refunded`, async () => {
      let open;
      const gate = new Promise(r => { open = r; });
      const review = vi.fn(async () => ({ result: { recommendation: { action: 'BLOCK' } } }));
      const base = over(gate, review);
      const b = base.budget ?? budget();
      const r = make({ getAgent: async () => ({ review }), ...base, budget: b });
      const cb = vi.fn();
      r.enqueue(job(1), cb);
      await wait(5);
      const stopping = r.stop({ timeoutMs: 200 });
      open();
      await stopping;
      await drain(r);
      expect(cb).toHaveBeenCalledWith({ status: 'skipped', reason: 'stopped' });
      expect(review).not.toHaveBeenCalled();
      expect(b.record).not.toHaveBeenCalled();
      expect(r.status()).toMatchObject({ hourlyUsed: 0, reservedUsd: 0, chargedUsd: 0 });
    });
  }
  it('a stop during the cost probe (the last await before the reserve) starts no agent call', async () => {
    let open;
    const gate = new Promise(r => { open = r; });
    const review = vi.fn(async () => ({ result: { recommendation: { action: 'BLOCK' } } }));
    const b = budget();
    const r = make({ getAgent: async () => ({ review }), budget: b, costProbe: async () => { await gate; return 1; } });
    const cb = vi.fn();
    r.enqueue(job(1), cb);
    await wait(5);
    const stopping = r.stop({ timeoutMs: 200 });
    open();
    await stopping;
    await drain(r);
    expect(cb).toHaveBeenCalledWith({ status: 'skipped', reason: 'stopped' });
    expect(review).not.toHaveBeenCalled();
    expect(b.record).not.toHaveBeenCalled();
  });
});
