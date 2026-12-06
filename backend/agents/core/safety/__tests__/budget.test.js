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
});
