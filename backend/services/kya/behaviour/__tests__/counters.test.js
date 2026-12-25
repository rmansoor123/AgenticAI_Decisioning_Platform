// plan K3 Task 4: the live counts of the core's plan, one run apart from another, and never a wrong number.
import { describe, it, expect } from 'vitest';
import { createBehaviourCounters, createRedisBehaviourStore, scopeOf, runKeysPattern, COUNTER_LIMITS, KYA_COUNTER_PREFIX } from '../counters.js';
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
const world = (over = {}) => { const store = new MemoryCounterStore(); return { store, counters: createBehaviourCounters({ store, config: BEHAVIOUR, settled: true, clock: CLOCK, ...over }) }; };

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
  it('the pattern of a run finds each of its keys as they are in Redis, and none of another run or the live rows', async () => {
    const RUN = 'KSIM-3063_20261225T1600'; const { client, log } = redisDouble({});
    const counters = createBehaviourCounters({ store: createRedisBehaviourStore({ getRedis: () => client, isAvailable: () => true }), config: BEHAVIOUR, settled: true, clock: CLOCK });
    const keysOf = async (runId) => { log.length = 0; await counters.observe(row(1, { runId })); return [...new Set(log.map(([, key]) => key))]; };
    const pattern = new RegExp(`^${runKeysPattern(RUN).replace(/[.+?^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*')}$`);   // Redis: only * ? [ ] \ are special
    const own = await keysOf(RUN);
    expect(own).toHaveLength(PLAN.length);
    expect(own.filter(k => !pattern.test(k))).toEqual([]);
    for (const other of [null, 'KSIM-3063_20261225T1601', 'KSIM-3032_20261225T1030']) expect((await keysOf(other)).filter(k => pattern.test(k)), String(other)).toEqual([]);
    for (const bad of ['', null, '*', 'KSIM-3063_*', 'KSIM-3063']) expect(() => runKeysPattern(bad), String(bad)).toThrow('run_id_invalid');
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
    const failing = (f) => createBehaviourCounters({ store: { addAndCount: f, count: f }, config: BEHAVIOUR, settled: true, clock: CLOCK, limits: { ...COUNTER_LIMITS, timeoutMs: 10, maxInFlight: 1 } });
    expect(await failing(async () => { throw Object.assign(new Error('SECRET'), { code: 'redis_error' }); }).observe(row(1))).toEqual({ status: 'unavailable', reason: 'redis_error', capped: false, outOfTime: false, counts: {} });
    expect(await createBehaviourCounters({ store: { addAndCount: async () => undefined, count: async () => undefined }, config: BEHAVIOUR, settled: true, clock: CLOCK }).observe(row(1))).toMatchObject({ status: 'ok', outOfTime: true });   // no answer is not a complete one
    const hangs = failing(() => new Promise(() => {}));
    expect((await hangs.observe(row(1))).reason).toBe('timeout');
    expect((await hangs.observe(row(2))).reason).toBe('overloaded');
  });
  it('in Redis: the KYA prefix; without Redis redis_unavailable', async () => {
    const keys = [];
    const { client } = redisDouble({ onKey: (k) => keys.push(k), n: 4 });
    const r = await createBehaviourCounters({ store: createRedisBehaviourStore({ getRedis: () => client, isAvailable: () => true }), config: BEHAVIOUR, settled: true, clock: CLOCK }).observe(row(1));
    expect(Object.values(r.counts)).toEqual(PLAN.map(() => 4));
    expect(new Set(keys).size).toBe(PLAN.length);
    expect(keys.every(k => k.startsWith(`${KYA_COUNTER_PREFIX}:`))).toBe(true);
    const down = createBehaviourCounters({ store: createRedisBehaviourStore({ getRedis: () => null, isAvailable: () => false }), config: BEHAVIOUR, settled: true, clock: CLOCK });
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

  /** Plays [row, arrival time] on a clock that moves with the arrivals. -> per checkout the answer and whether a count of it is lower or
   *  higher than the core's over all rows. */
  async function play(rows, arrivals, over = {}) {
    let now = 0; const { counters } = world({ clock: () => now, settled: false, ...over });
    const sorted = [...rows].sort((a, b) => (a.ts < b.ts ? -1 : 1)); const want = countsOfRows(sorted, BEHAVIOUR); const wanted = new Map(sorted.map((r, i) => [r.checkoutId, want[i]]));
    const out = [];
    for (const [r, at] of arrivals) {
      now = at; const got = await counters.observe(r); const w = wanted.get(r.checkoutId);
      const given = Object.entries(got.counts).filter(([, n]) => n !== null);
      out.push({ row: r, at, got, numbers: !got.outOfTime, low: given.some(([id, n]) => n < w[id]), high: given.some(([id, n]) => n > (w[id] ?? 0)), late: at - Date.parse(r.ts) > 60000 });
    }
    return out;
  }
  it.each([[10, '2163:a'], [30, '2163:b'], [60, '2163:c']])('three hours of backlog after a start, a purchase every %i s, four partitions one after another: no count is wrong, and a minute after the last late one they are back', async (sec, seed) => {
    const backlog = history(3 * 3600 / sec, sec * 1000, seed); const start = Date.parse(backlog.at(-1).ts) + 1000;
    const live = history(60, 5000, `${seed}:live`).map((r, i) => ({ ...r, checkoutId: `CHK-LIVE${i}`, ts: new Date(start + 5000 + i * 5000).toISOString() }));
    let at = start; const arrivals = [];
    for (const part of [2, 0, 3, 1]) for (const [i, r] of backlog.entries()) if (i % 4 === part) arrivals.push([r, at += 2]);
    for (const r of live) arrivals.push([r, Math.max(at += 2, Date.parse(r.ts) + 50)]);
    const played = await play([...backlog, ...live], arrivals);
    expect(played.filter(p => p.high || p.low).map(p => p.row.checkoutId)).toEqual([]);
    const onTime = played.filter(p => !p.late && !p.row.checkoutId.includes('LIVE'));
    expect(onTime.length).toBeGreaterThanOrEqual(1);   // these would be too low without the rule
    expect(onTime.filter(p => p.numbers)).toEqual([]);
    expect(onTime.map(p => p.got.catchingUp)).toEqual(onTime.map(() => true));
    const lastLate = Math.max(...played.filter(p => p.late).map(p => p.at));
    for (const p of played.filter(q => q.row.checkoutId.includes('LIVE'))) expect(p.numbers, p.row.checkoutId).toBe(p.at - lastLate >= 60000);
    expect(played.filter(p => p.numbers).length).toBeGreaterThan(40);
  });
  it('one partition ten minutes behind: nearly all counts are withheld; the rest can be too low and carry no mark (a known limit), never too high', async () => {
    const rows = history(1500, 10000, '2164:lag'); const rng = createRng('2164:part');
    const arrivals = rows.map(r => [r, Date.parse(r.ts) + (rng.chance(0.25) ? 600000 : 50)]).sort((a, b) => a[1] - b[1]);
    const played = await play(rows, arrivals);
    expect(played.filter(p => p.high)).toEqual([]);
    const low = played.filter(p => p.numbers && p.low).length;
    expect(low).toBeGreaterThan(0);
    expect(low).toBeLessThan(played.length / 4);
  });
  it('after a start: from a minute after the first event that is on time, whatever the operator; a late one of anybody starts the minute again', async () => {
    let now = NOW; const { counters } = world({ clock: () => now, settled: false }); let n = 0;
    const ask = (lagMs = 0, over = {}) => counters.observe(row(0, { checkoutId: `CHK-S${n++}`, ts: new Date(now - lagMs).toISOString(), ...over }));
    const state = async (...a) => { const r = await ask(...a); return r.catchingUp ? 'withheld' : r.outOfTime ? 'late' : 'given'; };
    expect([counters.waiting(), counters.lateEvents()]).toEqual([true, 0]);
    counters.arrived('no time'); expect(counters.waiting()).toBe(true);
    expect(await state(70000)).toBe('late');
    expect([counters.waiting(), counters.lateEvents()]).toEqual([false, 1]);
    expect(await state(-70000)).toBe('late');   // one from the future does not start the minute
    now += 3600e3; expect(await state()).toBe('withheld');   // the first on time, however long after the late one
    now += 59999; expect(await state()).toBe('withheld');
    now += 1; expect(await state()).toBe('given');
    expect(await state(60001, { operatorId: 'KOP-B', runId: 'KSIM-2_b' })).toBe('late');
    now += 59999; expect(await state()).toBe('withheld');
    now += 1; expect(await state()).toBe('given');
    now += 1000; expect(await state(-70000)).toBe('late');   // from the future: says nothing about the stream
    expect(await state()).toBe('given');
    counters.arrived(new Date(now - 90000).toISOString());   // one that was not observed
    expect([await state(), counters.catchingUp()]).toEqual(['withheld', true]);
    now += 60000; expect(counters.catchingUp()).toBe(false);
    // what was withheld is counted all the same
    const r = await ask(); expect(Math.max(...Object.values(r.counts))).toBeGreaterThan(3);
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
