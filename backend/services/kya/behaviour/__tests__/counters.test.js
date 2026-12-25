// plan K3 Task 4: the live counts of the core's plan, one run apart from another, and never a wrong number.
import { describe, it, expect } from 'vitest';
import { createBehaviourCounters, createRedisBehaviourStore, scopeOf, COUNTER_LIMITS, KYA_COUNTER_PREFIX } from '../counters.js';
import { counterPlan } from '../../../../agents/core/agent-identity/behaviour-features.js';
import { BEHAVIOUR } from '../../../../agents/core/agent-identity/__tests__/behaviour-helpers.js';
import { MemoryCounterStore } from '../../../../evaluation/shared/memory-counter-store.js';

const PLAN = Object.keys(counterPlan(BEHAVIOUR));
const row = (n, over = {}) => ({
  checkoutId: `CHK-${n}`, ts: new Date(Date.parse('2026-12-24T12:00:00.000Z') + n * 1000).toISOString(), operatorId: 'KOP-A', agentId: 'KAG-A', principalKey: `kpr_${n}`, instrumentKey: 'kin_a', deviceKey: 'kdv_a',
  destinationKey: 'kds_a', issuerRangeKey: 'kir_a', promoKey: 'kpm_a', counterpartyKey: 'kcp_a', amountCents: 100, resale: true, principalNew: true, runId: 'KSIM-1_a', ...over
});
const world = (over = {}) => { const store = new MemoryCounterStore(); return { store, counters: createBehaviourCounters({ store, config: BEHAVIOUR, ...over }) }; };

describe('the behaviour counters', () => {
  it('answer every count of the plan, the same checkout counted once', async () => {
    const { counters } = world();
    await counters.observe(row(1)); await counters.observe(row(2));
    const third = await counters.observe(row(3));
    expect(third).toMatchObject({ status: 'ok', reason: null, capped: false });
    expect(Object.keys(third.counts).sort()).toEqual([...PLAN].sort());
    expect(Math.max(...Object.values(third.counts))).toBe(3);
    expect(await counters.observe(row(3))).toEqual(third);
  });
  it('every key, also that of an agent and a principal, starts with its run: runs and live never meet', async () => {
    const { store, counters } = world();
    for (let i = 0; i < 5; i++) await counters.observe(row(i));
    const other = await counters.observe(row(6, { runId: 'KSIM-2_b' }));
    const live = await counters.observe(row(7, { runId: null }));
    for (const r of [other, live]) expect(Math.max(...Object.values(r.counts))).toBe(1);
    const scopes = [...store.sets.keys()].map(k => k.slice(k.indexOf(':') + 1));
    expect(scopes.every(k => /^(sim:KSIM-1_a|sim:KSIM-2_b|live)\|/.test(k))).toBe(true);
    expect([scopeOf('KSIM-1_a'), scopeOf(null), scopeOf(undefined)]).toEqual(['sim:KSIM-1_a', 'live', 'live']);
  });
  it('a count at the cap is missing, not too low; the cap is far above a day of one operator', async () => {
    const { counters } = world({ limits: { ...COUNTER_LIMITS, cap: 3 } });
    for (let i = 0; i < 4; i++) await counters.observe(row(i));
    const r = await counters.observe(row(5));
    expect(r).toMatchObject({ status: 'ok', capped: true });
    expect(Object.values(r.counts)).toContain(null);
    expect(Object.values(r.counts).every(n => n === null || n < 3)).toBe(true);
    expect(COUNTER_LIMITS.cap).toBeGreaterThanOrEqual(50000);
    expect(COUNTER_LIMITS.timeoutMs).toBeLessThan(80);
  });
  it('a store that throws, hangs or is overloaded answers with a code', async () => {
    const failing = (f) => createBehaviourCounters({ store: { addAndCount: f, count: f }, config: BEHAVIOUR, limits: { ...COUNTER_LIMITS, timeoutMs: 10, maxInFlight: 1 } });
    expect(await failing(async () => { throw Object.assign(new Error('SECRET'), { code: 'redis_error' }); }).observe(row(1))).toEqual({ status: 'unavailable', reason: 'redis_error', capped: false, counts: {} });
    const hangs = failing(() => new Promise(() => {}));
    expect((await hangs.observe(row(1))).reason).toBe('timeout');
    expect((await hangs.observe(row(2))).reason).toBe('overloaded');
  });
  it('in Redis: the KYA prefix; without Redis redis_unavailable', async () => {
    const keys = [];
    const pipeline = () => { const p = {}; for (const c of ['zremrangebyrank', 'expire', 'zcount']) p[c] = () => p; p.zadd = (k) => { keys.push(k); return p; }; p.exec = async () => [[null, 1], [null, 0], [null, 1], [null, 4]]; return p; };
    const client = { pipeline, zcount: async (k) => { keys.push(k); return 4; } };
    const r = await createBehaviourCounters({ store: createRedisBehaviourStore({ getRedis: () => client, isAvailable: () => true }), config: BEHAVIOUR }).observe(row(1));
    expect(Object.values(r.counts)).toEqual(PLAN.map(() => 4));
    expect(keys.length).toBe(PLAN.length);
    expect(keys.every(k => k.startsWith(`${KYA_COUNTER_PREFIX}:`))).toBe(true);
    const down = createBehaviourCounters({ store: createRedisBehaviourStore({ getRedis: () => null, isAvailable: () => false }), config: BEHAVIOUR });
    expect((await down.observe(row(1))).reason).toBe('redis_unavailable');
  });
});
