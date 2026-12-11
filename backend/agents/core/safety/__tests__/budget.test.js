import { describe, it, expect } from 'vitest';
import { SafetyBudget } from '../budget.js';

function fakeRedis() {
  const store = new Map();
  return {
    store,
    async get(k) { return store.has(k) ? String(store.get(k)) : null; },
    async incrbyfloat(k, v) { const n = (store.get(k) || 0) + Number(v); store.set(k, n); return String(n); },
    async expire() { return 1; }
  };
}

describe('SafetyBudget', () => {
  const clock = () => Date.parse('2026-12-06T10:00:00Z');

  it('tracks spend per UTC day in Redis', async () => {
    const redis = fakeRedis();
    const budget = new SafetyBudget({ dailyCapUsd: 1, redisProvider: () => redis, clock });
    await budget.record(0.4);
    await budget.record(0.35);
    expect(await budget.spentToday()).toBeCloseTo(0.75);
    expect(redis.store.has('safety:spend:2026-12-06')).toBe(true);
    expect(await budget.canSpend(0.2)).toBe(true);
    expect(await budget.canSpend(0.3)).toBe(false);
  });

  it('falls back to a per-process counter when Redis is unavailable', async () => {
    const budget = new SafetyBudget({ dailyCapUsd: 0.01, redisProvider: () => null, clock });
    await budget.record(0.02);
    expect(await budget.canSpend(0)).toBe(false);
  });

  it('ignores non-finite or negative costs', async () => {
    const budget = new SafetyBudget({ dailyCapUsd: 1, redisProvider: () => null, clock });
    await budget.record(NaN);
    await budget.record(-5);
    expect(await budget.spentToday()).toBe(0);
  });

  it('treats a Redis failure as fail-closed for canSpend', async () => {
    const broken = { get: async () => { throw new Error('down'); }, incrbyfloat: async () => { throw new Error('down'); }, expire: async () => 1 };
    const budget = new SafetyBudget({ dailyCapUsd: 1, redisProvider: () => broken, clock });
    expect(await budget.canSpend(0)).toBe(false);
  });

  it('accepts an async provider', async () => {
    const redis = fakeRedis();
    const budget = new SafetyBudget({ dailyCapUsd: 1, redisProvider: async () => redis, clock });
    await budget.record(0.3);
    expect(redis.store.get('safety:spend:2026-12-06')).toBeCloseTo(0.3);
    expect(await budget.spentToday()).toBeCloseTo(0.3);
  });

  it('flushes local spend into Redis on the next successful record', async () => {
    const redis = fakeRedis();
    let up = false;
    const calls = [];
    const orig = redis.incrbyfloat;
    redis.incrbyfloat = async (k, v) => { calls.push(v); return orig(k, v); };
    const budget = new SafetyBudget({ dailyCapUsd: 5, redisProvider: async () => (up ? redis : null), clock });
    await budget.record(0.5);
    expect(redis.store.size).toBe(0);
    up = true;
    await budget.record(0.25);
    expect(calls).toEqual([0.75]);
    expect(redis.store.get('safety:spend:2026-12-06')).toBeCloseTo(0.75);
    expect(budget.local.size).toBe(0);
  });

  it('spentToday includes pending local spend', async () => {
    const redis = fakeRedis();
    redis.store.set('safety:spend:2026-12-06', 1);
    const budget = new SafetyBudget({ dailyCapUsd: 5, redisProvider: () => redis, clock });
    budget.local.set('safety:spend:2026-12-06', 0.4);
    expect(await budget.spentToday()).toBeCloseTo(1.4);
  });

  it('flushes pending local spend exactly once under parallel records', async () => {
    const redis = fakeRedis();
    const calls = [];
    const orig = redis.incrbyfloat;
    redis.incrbyfloat = async (k, v) => { calls.push(v); await new Promise(r => setTimeout(r, 10)); return orig(k, v); };
    const budget = new SafetyBudget({ dailyCapUsd: 5, redisProvider: async () => redis, clock });
    budget.local.set('safety:spend:2026-12-06', 0.5);
    await Promise.all([budget.record(0.1), budget.record(0.2)]);
    expect(calls.reduce((a, b) => a + b, 0)).toBeCloseTo(0.8);
    expect(redis.store.get('safety:spend:2026-12-06')).toBeCloseTo(0.8);
    expect(budget.local.get('safety:spend:2026-12-06') || 0).toBe(0);
  });

  it('an expire failure does not re-add the amount locally', async () => {
    const redis = fakeRedis();
    redis.expire = async () => { throw new Error('expire down'); };
    const budget = new SafetyBudget({ dailyCapUsd: 5, redisProvider: () => redis, clock });
    await budget.record(0.3);
    expect(redis.store.get('safety:spend:2026-12-06')).toBeCloseTo(0.3);
    expect(budget.local.size).toBe(0);
    expect(await budget.spentToday()).toBeCloseTo(0.3);
  });

  it('restores claimed pending spend locally when incrbyfloat fails', async () => {
    const redis = fakeRedis();
    redis.incrbyfloat = async () => { throw new Error('down'); };
    const budget = new SafetyBudget({ dailyCapUsd: 5, redisProvider: () => redis, clock });
    budget.local.set('safety:spend:2026-12-06', 0.5);
    await budget.record(0.2);
    expect(budget.local.get('safety:spend:2026-12-06')).toBeCloseTo(0.7);
  });
});

describe('PartitionedSafetyBudget (A3)', () => {
  it('exhausting the message partition leaves agent checkpoints unaffected', async () => {
    const { PartitionedSafetyBudget, SafetyBudget, createSafetyBudget } = await import('../budget.js');
    const { partitionFor } = await import('../constants.js');
    const b = new PartitionedSafetyBudget({
      base: new SafetyBudget({ dailyCapUsd: 5 }),
      partitions: { message: new SafetyBudget({ dailyCapUsd: 0.01, keyPrefix: 'safety:spend:message' }) }
    });
    await partitionFor(b, 'message').record(0.01);
    expect(await partitionFor(b, 'message').canSpend(0.001)).toBe(false);
    expect(await partitionFor(b, 'agent_input').canSpend(0.001)).toBe(true);
    expect(await b.canSpend(0.001)).toBe(true);
    expect(await b.spentToday()).toBe(0);
    expect(await b.partitionSnapshot()).toEqual({ message: { capUsd: 0.01, spentTodayUsd: 0.01 } });
    const created = createSafetyBudget(() => null, { SAFETY_DAILY_BUDGET_USD: '5', SAFETY_MESSAGE_DAILY_BUDGET_USD: '2' });
    expect(created.dailyCapUsd).toBe(5);
    expect(created.forCheckpoint('message').dailyCapUsd).toBe(2);
    expect(created.forCheckpoint('message')._key()).toMatch(/^safety:spend:message:\d{4}-\d{2}-\d{2}$/);
    expect(created.forCheckpoint('llm_output')._key()).toMatch(/^safety:spend:\d{4}-/);
    expect(createSafetyBudget(() => null, {}).forCheckpoint('message').dailyCapUsd).toBe(2);
  });
});

describe('shared scan partition (b2b)', () => {
  it('registers one scan budget under every scan checkpoint and reports it once', async () => {
    const { createSafetyBudget } = await import('../budget.js');
    const b = createSafetyBudget(() => null, {});
    const scan = b.forCheckpoint('listing');
    for (const cp of ['image', 'document', 'review']) expect(b.forCheckpoint(cp)).toBe(scan);
    expect(scan).not.toBe(b.forCheckpoint('message'));
    expect(scan).not.toBe(b.base);
    expect(scan).not.toBe(b.forCheckpoint('agent_input'));
    expect(scan.dailyCapUsd).toBe(2);
    expect(scan._key()).toMatch(/^safety:spend:scan:\d{4}-\d{2}-\d{2}$/);
    await scan.record(0.25);
    const snap = await b.partitionSnapshot();
    expect(Object.keys(snap).sort()).toEqual(['message', 'scan', 'semantic_entropy', 'trajectory']);
    expect(snap.scan).toEqual({ capUsd: 2, spentTodayUsd: 0.25 });
    expect(snap.message).toEqual({ capUsd: 2, spentTodayUsd: 0 });
    expect(createSafetyBudget(() => null, { SAFETY_SCAN_DAILY_BUDGET_USD: '3.5' }).forCheckpoint('review').dailyCapUsd).toBe(3.5);
  });
});

describe('semantic entropy partition (c1 ruling extra)', () => {
  it('has its own budget (SAFETY_SEMANTIC_ENTROPY_DAILY_BUDGET_USD, default 0.5) that cannot consume the judge/grounding base', async () => {
    const { createSafetyBudget, SEMANTIC_ENTROPY_PARTITION } = await import('../budget.js');
    const { partitionFor } = await import('../constants.js');
    expect(SEMANTIC_ENTROPY_PARTITION).toBe('semantic_entropy');
    const b = createSafetyBudget(() => null, {});
    const se = partitionFor(b, SEMANTIC_ENTROPY_PARTITION);
    expect(se).not.toBe(b.base);
    expect(se).not.toBe(b.forCheckpoint('message'));
    expect(se).not.toBe(b.forCheckpoint('listing'));
    expect(se.dailyCapUsd).toBe(0.5);
    expect(se._key()).toMatch(/^safety:spend:semantic_entropy:\d{4}-\d{2}-\d{2}$/);
    // Exhaust the SE partition: the judge/grounding (base, final_decision) budget is untouched.
    await se.record(0.5);
    expect(await se.canSpend(0.001)).toBe(false);
    expect(await partitionFor(b, 'final_decision').canSpend(0.001)).toBe(true);
    expect(await b.base.spentToday()).toBe(0);
    expect((await b.partitionSnapshot()).semantic_entropy).toEqual({ capUsd: 0.5, spentTodayUsd: 0.5 });
    expect(createSafetyBudget(() => null, { SAFETY_SEMANTIC_ENTROPY_DAILY_BUDGET_USD: '1.25' }).forCheckpoint('semantic_entropy').dailyCapUsd).toBe(1.25);
    expect(createSafetyBudget(() => null, { SAFETY_SEMANTIC_ENTROPY_DAILY_BUDGET_USD: 'abc' }).forCheckpoint('semantic_entropy').dailyCapUsd).toBe(0.5);
  });
});
describe('trajectory partition (plan d1 ruling 5)', () => {
  it('has its own daily budget (SAFETY_TRAJECTORY_DAILY_BUDGET_USD, default 0.25), apart from the judge/grounding base', async () => {
    const { createSafetyBudget, TRAJECTORY_PARTITION } = await import('../budget.js');
    const { partitionFor } = await import('../constants.js');
    expect(TRAJECTORY_PARTITION).toBe('trajectory');
    const b = createSafetyBudget(() => null, {});
    const t = partitionFor(b, TRAJECTORY_PARTITION);
    expect(t).not.toBe(b.base);
    expect(t.dailyCapUsd).toBe(0.25);
    expect(t._key()).toMatch(/^safety:spend:trajectory:\d{4}-\d{2}-\d{2}$/);
    await t.record(0.25);
    expect(await t.canSpend(0.001)).toBe(false);
    expect(await b.base.spentToday()).toBe(0);
    expect(createSafetyBudget(() => null, { SAFETY_TRAJECTORY_DAILY_BUDGET_USD: '0.5' }).forCheckpoint('trajectory').dailyCapUsd).toBe(0.5);
  });
});
