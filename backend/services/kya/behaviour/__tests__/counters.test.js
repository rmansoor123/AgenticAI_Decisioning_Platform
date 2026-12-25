// plan K3 Task 4: the live counts of the core's plan, one run apart from another, and never a wrong number.
import { describe, it, expect } from 'vitest';
import { createBehaviourCounters, createRedisBehaviourStore, scopeOf, COUNTER_LIMITS, KYA_COUNTER_PREFIX } from '../counters.js';
import { counterPlan } from '../../../../agents/core/agent-identity/behaviour-features.js';
import { BEHAVIOUR } from '../../../../agents/core/agent-identity/__tests__/behaviour-helpers.js';
import { behaviourFeatures, countsOfRows } from '../../../../agents/core/agent-identity/behaviour-features.js';
import { RedisCounterStore } from '../../../ato/campaigns/redis-counter-store.js';
import { createRng } from '../../../ato/simulator/rng.js';
import { MemoryCounterStore } from '../../../../evaluation/shared/memory-counter-store.js';

const NOW = Date.parse('2026-12-24T12:00:00.000Z');
const CLOCK = () => NOW;
/** ioredis as far as the store uses it: `n` answers every count; `log` gets the commands. */
function redisDouble({ onKey = () => {}, log = [], n = 4 }) {
  const answer = (name, args) => { log.push([name, ...args]); onKey(args[0]); return name === 'zcount' ? (String(args[1]).startsWith('(') ? 0 : n) : name === 'zcard' ? n : name === 'zrange' ? ['m', '0'] : 1; };
  const names = ['zadd', 'zremrangebyrank', 'expire', 'zcount', 'zcard', 'zrange'];
  const pipeline = () => { const out = []; const p = { exec: async () => out }; for (const c of names) p[c] = (...a) => { out.push([null, answer(c, a)]); return p; }; return p; };
  return { log, client: { pipeline, ...Object.fromEntries(names.map(c => [c, async (...a) => answer(c, a)])) } };
}
const PLAN = Object.keys(counterPlan(BEHAVIOUR));
const row = (n, over = {}) => ({
  checkoutId: `CHK-${n}`, ts: new Date(Date.parse('2026-12-24T12:00:00.000Z') + n * 1000).toISOString(), operatorId: 'KOP-A', agentId: 'KAG-A', principalKey: `kpr_${n}`, instrumentKey: 'kin_a', deviceKey: 'kdv_a',
  destinationKey: 'kds_a', issuerRangeKey: 'kir_a', promoKey: 'kpm_a', counterpartyKey: 'kcp_a', amountCents: 100, resale: true, principalNew: true, runId: 'KSIM-1_a', ...over
});
const world = (over = {}) => { const store = new MemoryCounterStore(); return { store, counters: createBehaviourCounters({ store, config: BEHAVIOUR, clock: CLOCK, ...over }) }; };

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
    expect(r.outOfTime).toBe(false);
    expect(r).toMatchObject({ status: 'ok', capped: true });
    expect(Object.values(r.counts)).toContain(null);
    expect(Object.values(r.counts).every(n => n === null || n < 3)).toBe(true);
    expect(COUNTER_LIMITS.cap).toBeGreaterThanOrEqual(50000);
    expect(COUNTER_LIMITS.timeoutMs).toBeLessThan(80);
  });
  it('a store that throws, hangs or is overloaded answers with a code', async () => {
    const failing = (f) => createBehaviourCounters({ store: { addAndCount: f, count: f }, config: BEHAVIOUR, clock: CLOCK, limits: { ...COUNTER_LIMITS, timeoutMs: 10, maxInFlight: 1 } });
    expect(await failing(async () => { throw Object.assign(new Error('SECRET'), { code: 'redis_error' }); }).observe(row(1))).toEqual({ status: 'unavailable', reason: 'redis_error', capped: false, outOfTime: false, counts: {} });
    expect(await createBehaviourCounters({ store: { addAndCount: async () => undefined, count: async () => undefined }, config: BEHAVIOUR, clock: CLOCK }).observe(row(1))).toMatchObject({ status: 'ok', outOfTime: true });   // no answer is not a complete one
    const hangs = failing(() => new Promise(() => {}));
    expect((await hangs.observe(row(1))).reason).toBe('timeout');
    expect((await hangs.observe(row(2))).reason).toBe('overloaded');
  });
  it('in Redis: the KYA prefix; without Redis redis_unavailable', async () => {
    const keys = [];
    const { client } = redisDouble({ onKey: (k) => keys.push(k), n: 4 });
    const r = await createBehaviourCounters({ store: createRedisBehaviourStore({ getRedis: () => client, isAvailable: () => true }), config: BEHAVIOUR, clock: CLOCK }).observe(row(1));
    expect(Object.values(r.counts)).toEqual(PLAN.map(() => 4));
    expect(new Set(keys).size).toBe(PLAN.length);
    expect(keys.every(k => k.startsWith(`${KYA_COUNTER_PREFIX}:`))).toBe(true);
    const down = createBehaviourCounters({ store: createRedisBehaviourStore({ getRedis: () => null, isAvailable: () => false }), config: BEHAVIOUR });
    expect((await down.observe(row(1))).reason).toBe('redis_unavailable');
  });
});

describe('events out of time order', () => {
  /** Purchases of one operator, `stepMs` apart; people, cards, devices and shops come back. */
  const history = (n, stepMs, seed = '2160:order') => {
    const rng = createRng(seed); const of = (p, k) => `${p}${rng.int(0, k)}`;
    return Array.from({ length: n }, (_, i) => row(0, {
      checkoutId: `CHK-${i}`, ts: new Date(NOW + i * stepMs).toISOString(), agentId: of('KAG-', 1), principalKey: of('kpr_', 9), instrumentKey: of('kin_', 7), deviceKey: of('kdv_', 5), destinationKey: of('kds_', 5),
      issuerRangeKey: of('kir_', 2), promoKey: rng.chance(0.5) ? of('kpm_', 1) : null, counterpartyKey: of('kcp_', 3), amountCents: rng.chance(0.6) ? 300 : 3000, resale: rng.chance(0.5), principalNew: rng.chance(0.3), runId: null
    }));
  };
  const featuresOf = (counts) => behaviourFeatures({ counts, facts: { answered: 100, declined: 35, mandateHeadroom: 0.5 } }).raw;
  /** Every feature is the wanted one or missing; -> how many are missing. */
  const sameOrMissing = (got, want, text) => Object.entries(want).reduce((n, [id, v]) => { if (got[id] === null && v !== null) return n + 1; expect(got[id], `${text} ${id}`).toBe(v); return n; }, 0);

  it.each([1, 3, 6])('a backlog of %i h in four partitions: the features of the right order, or missing ones; afterwards they are complete', async (hours) => {
    const rows = history(hours * 20, 3 * 60000); const drained = Date.parse(rows.at(-1).ts) + 5 * 60000;
    const { counters } = world({ clock: () => drained });
    const want = countsOfRows(rows, BEHAVIOUR);
    for (const part of [2, 0, 3, 1]) {
      for (const [i, r] of rows.entries()) if (i % 4 === part) sameOrMissing(featuresOf((await counters.observe(r)).counts), featuresOf(want[i]), r.checkoutId);
    }
    const next = row(0, { ...rows.at(-1), checkoutId: 'CHK-NEXT', ts: new Date(drained).toISOString() });
    const r = await counters.observe(next);
    expect(r).toMatchObject({ status: 'ok', outOfTime: false });
    expect(featuresOf(r.counts)).toEqual(featuresOf(countsOfRows([...rows, next], BEHAVIOUR).at(-1)));
  });
  it('a small disorder: what the core counts of the events that have arrived, or missing; never more', async () => {
    const rng = createRng('2161:order'); let missing = 0; let checked = 0;
    for (let round = 0; round < 30; round++) {
      const rows = history(40, 700, `2162:${round}`);
      const { counters } = world({ clock: () => NOW + 30000 });
      const arrived = []; const order = rows.map((r, i) => [i + rng.int(0, 8), r]).sort((a, b) => a[0] - b[0]).map(([, r]) => r);
      for (const r of order) {
        arrived.push(r);
        const sorted = [...arrived].sort((a, b) => (a.ts < b.ts ? -1 : 1));
        const got = await counters.observe(r);
        const n = sameOrMissing(featuresOf(got.counts), featuresOf(countsOfRows(sorted, BEHAVIOUR)[sorted.indexOf(r)]), `${round} ${r.checkoutId}`);
        if (n) expect(got.outOfTime).toBe(true);
        missing += n ? 1 : 0; checked++;
      }
    }
    expect(missing).toBeGreaterThan(50);
    expect(checked - missing).toBeGreaterThan(200);
  });
  it('older members trimmed: missing, never too low; a full set whose rest is older than the window is exact', async () => {
    const limits = { ...COUNTER_LIMITS, cap: 10 };
    const rows = history(30, 1000); const { counters } = world({ limits });
    for (const r of rows.slice(5)) await counters.observe(r);
    const late = await counters.observe(rows[4]); const want = countsOfRows([...rows.slice(5), rows[4]].sort((a, b) => (a.ts < b.ts ? -1 : 1)), BEHAVIOUR)[0];
    expect(late.outOfTime).toBe(true);
    for (const [id, n] of Object.entries(late.counts)) if (n !== null) expect(n, id).toBe(want[id]);
    let now = NOW; const slow = world({ limits, clock: () => now });
    let last; for (let i = 0; i < 40; i++) { now = NOW + i * 8 * 24 * 3600e3; last = await slow.counters.observe(row(0, { checkoutId: `CHK-${i}`, principalKey: `kpr_${i}`, ts: new Date(now).toISOString() })); }
    expect(last).toMatchObject({ capped: false, outOfTime: false });
    expect(Math.max(...Object.values(last.counts))).toBe(1);
  });
  it('an event from the future is not counted: it would make every later one uncertain', async () => {
    const { store, counters } = world();
    expect(await counters.observe(row(0, { ts: new Date(NOW + 3600e3).toISOString() }))).toMatchObject({ status: 'ok', outOfTime: true });
    expect(store.sets.size).toBe(0);
    expect((await counters.observe(row(1))).outOfTime).toBe(false);
  });
  it('ATO and Payments pass no bound: same commands, same counts as before', async () => {
    const log = []; const { client } = redisDouble({ log }); const store = new RedisCounterStore({ getRedis: () => client, isAvailable: () => true });
    expect(await store.addAndCount('k', 'm', 5000, { windowMs: 1000, ttlSec: 60, cap: 9 })).toBe(4);
    expect(await store.count('k', 4000)).toBe(4);
    expect(log).toEqual([['zadd', 'ato:infra:v1:k', 'GT', 5000, 'm'], ['zremrangebyrank', 'ato:infra:v1:k', 0, -10], ['expire', 'ato:infra:v1:k', 60], ['zcount', 'ato:infra:v1:k', 4000, '+inf'], ['zcount', 'ato:infra:v1:k', 4000, '+inf']]);
    const memory = new MemoryCounterStore();
    await memory.addAndCount('k', 'later', 9000, { windowMs: 1000, cap: 9 });
    expect(await memory.addAndCount('k', 'm', 5000, { windowMs: 1000, cap: 9 })).toBe(2);   // open to the right
    expect(await memory.count('k', 4000)).toBe(2);
  });
  it('Redis and the memory store answer a bounded count alike', async () => {
    const log = []; const { client } = redisDouble({ log }); const store = new RedisCounterStore({ getRedis: () => client, isAvailable: () => true, prefix: 'p' });
    expect(await store.count('k', 4000, { untilMs: 5000, once: false, cap: 9 })).toBe(4);
    expect(log).toEqual([['zcount', 'p:k', 4000, 5000], ['zcount', 'p:k', '(5000', '+inf'], ['zcard', 'p:k'], ['zrange', 'p:k', 0, 0, 'WITHSCORES']]);
    expect(await store.count('k', 0, { untilMs: 5000, once: true, cap: 4 })).toBe(4);   // full: the caller sees the cap
    const memory = new MemoryCounterStore(); const bound = { untilMs: 5000, once: false, cap: 9 };
    await memory.addAndCount('k', 'a', 4500, { windowMs: 1000, cap: 9 });
    expect(await memory.count('k', 4000, bound)).toBe(1);
    await memory.addAndCount('k', 'b', 6000, { windowMs: 1000, cap: 9 });
    expect([await memory.count('k', 4000, bound), await memory.count('k', 4000, { ...bound, once: true })]).toEqual([null, 1]);
    expect(await memory.count('k', 4000, { ...bound, once: true, cap: 2 })).toBeNull();   // full, its oldest inside the window, and newer ones may have pushed others out
  });
});
