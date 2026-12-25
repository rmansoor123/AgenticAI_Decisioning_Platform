// plan K3 Task 4: the observer behind the real resolver. Whatever fails in it, Payments gets the K2 answer; when it works, the
// numbers of an answer are on a stored row; nothing raw leaves it.
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { k3World, gate, purchaseAt, RAW, HASHER } from '../../__tests__/helpers/k3-world.js';
import { MERCHANT, OPERATOR, RUN } from '../../__tests__/helpers/k2-world.js';
import { MemoryCounterStore } from '../../../../evaluation/shared/memory-counter-store.js';
import { trustResultOf } from '../../../../agents/core/agent-identity/reason-codes.js';
import { behaviourIdFor } from '../ids.js';

const K2_KEYS = ['version', 'result', 'mandateCheck', 'headroom', 'operatorStanding', 'hijackLevel', 'codes'];
const NUMBERS = ['behaviourRisk', 'operatorReputation'];
const err = (code) => Object.assign(new Error(`SECRET ${RAW.instrument}`), { code });
const unhandled = []; const onUnhandled = (e) => unhandled.push(String(e?.code ?? e));
beforeAll(() => process.on('unhandledRejection', onUnhandled)); afterAll(() => process.off('unhandledRejection', onUnhandled));
const until = (check) => vi.waitFor(() => { if (!check()) throw new Error('not yet'); }, { timeout: 2000, interval: 5 });
/** The K2 answer to the same question: no `purchase`, so nobody observes. */
const k2Of = (w, c) => w.ask(c, {}, { purchase: null });
const dump = (w) => JSON.stringify({ rows: w.behaviour(), keys: [...w.store.sets].map(([k, m]) => [k, [...m]]), logs: w.logs, status: [w.observer.status(), w.reputation.status()] });

describe('a verified checkout', () => {
  it('is answered with two numbers, on one complete row of hashed values', async () => {
    const w = await k3World(); const c = await w.make({ row: { promoKey: HASHER.hash('promo', RAW.promo) } });
    const answer = await w.ask(c, { units: 2, resale: true });
    expect(Object.keys(answer)).toEqual([...K2_KEYS, ...NUMBERS]);
    expect(answer).toEqual({ ...(await k2Of(w, c)), behaviourRisk: expect.any(Number), operatorReputation: 0 });
    const [row, ...more] = w.behaviour();
    expect(more).toEqual([]);
    expect(row).toMatchObject({
      behaviourId: behaviourIdFor(c.requestId), requestId: c.requestId, checkoutId: c.checkoutId, operatorId: OPERATOR, principalKey: HASHER.hash('principal', RAW.principal), instrumentKey: HASHER.hash('instrument', RAW.instrument),
      deviceKey: HASHER.hash('device', RAW.device), destinationKey: HASHER.hash('destination', RAW.destination), issuerRangeKey: HASHER.hash('issuer_range', RAW.issuerRange), promoKey: HASHER.hash('promo', RAW.promo),
      counterpartyKey: HASHER.hash('counterparty', MERCHANT), amountCents: 100, units: 2, resale: true, principalNew: true, operatorReputation: 0, codes: [], status: 'ok', model: null, farmId: null,
      decision: { base: 'allow', would: 'allow', raised: false, mode: 'shadow', reasons: [] }, runId: RUN, simulated: true
    });
    expect(answer.behaviourRisk).toBe(Number(row.families.testing.value.toFixed(4)));
  });
  it('a family that only the farm job can judge is marked on the row and adds nothing to the number (ruling S28)', async () => {
    // six people buy what sells on, with one code, on one device: live it looks like three families at full value
    const w = await k3World();
    let answer; let first;
    for (let i = 0; i < 6; i++) {
      const mandateId = await w.addMandate({ name: `buyer${i}`, cap: 1000000, principalHash: HASHER.hash('principal', `buyer ${i}`) });
      const c = await w.make({ mandateId, row: { promoKey: HASHER.hash('promo', RAW.promo) } });
      answer = await w.ask(c, { resale: true });
      first ??= [c, answer];
    }
    const { families } = w.behaviour().at(-1);
    for (const f of ['scalping', 'promo_abuse', 'reselling']) expect(families[f], f).toMatchObject({ value: 1, groupUnknown: true });
    expect(families.testing).toEqual({ value: 0, met: false });
    expect(answer.behaviourRisk).toBe(0);
    expect(await w.ask(first[0], { resale: true })).toEqual(first[1]);   // answered from the stored row by the same rule
  });
  it('the operator\'s stored reputation is the second number', async () => {
    const w = await k3World();
    await w.registry.recordReputation(OPERATOR, { state: 'rated', score: 35, reasons: [], version: 'kya-reputation-v1', computedAt: new Date(w.clock()).toISOString() });
    expect(await w.ask(await w.make())).toMatchObject({ operatorReputation: 0.65 });
  });
  it('no raw value is in a counter key or member, row, log or status', async () => {
    const w = await k3World();
    for (let i = 0; i < 3; i++) await w.ask(await w.make({ row: { promoKey: HASHER.hash('promo', RAW.promo) } }));
    w.store.addAndCount = async () => { throw err('redis_error'); };
    await w.ask(await w.make());
    const text = dump(w);
    expect(text.length).toBeGreaterThan(2000);
    for (const v of [...Object.values(RAW), MERCHANT, 'SECRET']) expect(text, v).not.toContain(v);
  });
  it('a repeated question: same answer, one row, no count moved; a parallel one shares the work', async () => {
    const w = await k3World(); const c = await w.make();
    const [a, b] = await Promise.all([w.ask(c), w.ask(c)]);
    const before = dump({ ...w, observer: { status: () => 0 } });
    expect(await w.ask(c)).toEqual(a);
    expect(b).toEqual(a);
    expect(dump({ ...w, observer: { status: () => 0 } })).toBe(before);
    expect(w.behaviour()).toHaveLength(1);
    expect(w.observer.status()).toMatchObject({ observed: 3, ok: 3, repeated: 1, pending: 0 });
  });
});

describe('who is not observed', () => {
  it('an invalid, unverified, mismatched, duplicate or unknown checkout, or one without a purchase or merchant', async () => {
    const w = await k3World(); const observe = vi.spyOn(w.observer, 'observe'); const c = await w.make();
    const bad = await w.make({ row: { verdict: 'invalid', codes: ['signature_invalid'], operatorId: OPERATOR, reservationId: null } });
    const unverified = await w.make({ row: { verdict: 'unverified', codes: ['replay_check_unavailable'], reservationId: null } });
    for (const ask of [() => w.ask(bad), () => w.ask(unverified), () => w.ask(c, {}, { amountCents: 101 }), () => w.ask(c, {}, { runId: null }), () => w.ask(c, {}, { merchantId: 'SLR-OTHER' }), () => w.ask(c, {}, { merchantId: undefined }), () => w.ask(c, {}, { purchase: null }), () => w.ask({ ...c, requestId: 'KRQ-PPPPPPPPPPPPPPPP' })]) {
      expect(Object.keys((await ask()) ?? {})).not.toContain('behaviourRisk');
    }
    expect(observe).not.toHaveBeenCalled();
    expect([w.behaviour(), w.store.sets.size]).toEqual([[], 0]);
  });
  it('nobody without an observer', async () => {
    const w = await k3World(); const c = await w.make(); w.runtime.intelligence = null;
    expect(Object.keys(await w.ask(c))).toEqual(K2_KEYS);
  });
});

describe('failure isolation: the K2 answer, a code in the status, nothing thrown', () => {
  const never = () => new Promise(() => {});
  const storeOf = (f) => Object.assign(new MemoryCounterStore(), { addAndCount: f, count: f });
  const failingTable = (table, op, f) => (w) => { const real = w.db[op].bind(w.db); w.db[op] = (t, ...a) => (t === table ? f() : real(t, ...a)); };
  it.each([
    ['the counters throw', { store: storeOf(async () => { throw err('redis_error'); }) }, null, 'counters_unavailable', 'unavailable'],
    ['the counters hang', { store: storeOf(never), limits: { timeoutMs: 15, maxInFlight: 32, cap: 100, ttlSlackMinutes: 1 } }, null, 'counters_unavailable', 'unavailable'],
    ['no Redis', { redis: { getRedis: () => null, isRedisAvailable: () => false } }, null, 'counters_unavailable', 'unavailable'],
    ['the hasher throws', { hasher: { hash: () => { throw err('hash_value_invalid'); } } }, null, 'hash_value_invalid', null],
    ['the row cannot be written', {}, failingTable('kya_behaviour', 'insert', async () => { throw err('ECONNREFUSED'); }), 'ECONNREFUSED', null],
    ['the row cannot be looked up', {}, failingTable('kya_behaviour', 'getById', async () => { throw err('ECONNREFUSED'); }), 'ECONNREFUSED', null],
    ['Payments\' table cannot be read', {}, failingTable('pay_checkouts', 'query', async () => { throw err('ECONNREFUSED'); }), 'facts_unavailable', 'partial'],
    ['the facts reject', {}, (w) => { w.observer.facts = { of: async () => { throw err('ECONNRESET'); } }; }, 'facts_unavailable', 'partial'],
    ['the facts reject and the row cannot be looked up', {}, (w) => { w.observer.facts = { of: async () => { throw err('ECONNRESET'); } }; failingTable('kya_behaviour', 'getById', async () => { throw err('ECONNREFUSED'); })(w); }, 'ECONNREFUSED', null],
    ['the write never ends', { observer: { timeoutMs: 80 } }, failingTable('kya_behaviour', 'insert', never), 'observer_timeout', null]
  ])('%s', async (_name, options, change, code, status) => {
    const w = await k3World(options);
    if (code === 'facts_unavailable') await w.ask(await w.make());   // so that there is a checkout to look up
    const c = await w.make(); const plain = await k2Of(w, c);
    if (code === 'facts_unavailable') w.advance(61000);
    change?.(w);
    const startedAt = performance.now();
    expect(await w.ask(c)).toEqual(plain);
    expect(performance.now() - startedAt).toBeLessThan(1000);   // the exact bound: gateway/__tests__/agent-behaviour-bound.test.js
    const s = w.observer.status();
    expect([s.lastFailureCode, ...Object.keys(s.codes)]).toContain(code);
    const row = w.behaviour().find(r => r.requestId === c.requestId);
    expect(row?.status ?? null).toBe(status);
    if (status === 'unavailable') expect([row.features, row.families]).toEqual([null, null]);
    if (status) expect(row.codes).toContain(code);
    await new Promise((r) => { setTimeout(r, 5); });
    expect(unhandled.splice(0)).toEqual([]);
  });
  it('a read that outlives the wait for it, started after the checkout had failed, still holds the place', async () => {
    const w = await k3World(); const c = await w.make(); const g = gate(); let waited = false;
    w.db.getById = ((real) => (t, ...a) => (t === 'kya_behaviour' ? Promise.reject(err('ECONNREFUSED')) : real(t, ...a)))(w.db.getById.bind(w.db));
    w.observer.facts = { of: async (row, { watch }) => {
      const answers = (async () => { await new Promise((r) => { setTimeout(r, 15); }); watch(g.promise); await new Promise((r) => { setTimeout(r, 15); }); waited = true; throw err('kya_store_timeout'); })();
      watch(answers); return answers;
    } };
    expect(Object.keys(await w.ask(c))).toEqual(K2_KEYS);
    await until(() => waited); await new Promise((r) => { setTimeout(r, 20); });
    expect(w.observer.status().pending).toBe(1);
    g.open(); await until(() => w.observer.status().pending === 0);
  });
  it('a read that starts only after the checkout has failed belongs to it as well', async () => {
    const w = await k3World({ observer: { maxPending: 3 } }); await w.ask(await w.make()); w.advance(61000);
    const base = w.behaviour()[0]; const all = []; for (let i = 0; i < 20; i++) all.push(await w.make());
    const g = gate(); let open = 0; let i = 0;
    const real = { getById: w.db.getById.bind(w.db), query: w.db.query.bind(w.db) }; const verification = w.stores.verifications.get.bind(w.stores.verifications);
    w.stores.verifications.get = async (id) => ({ ...(await verification(id)), operatorId: `KOP-${'ABCDEFGHIJKLMNOPABCD'[i]}${i++ < 16 ? 'A' : 'B'}${'A'.repeat(14)}` });   // everybody loads for themselves
    w.db.getById = (t, ...a) => (['kya_behaviour', 'kya_operators'].includes(t) ? Promise.reject(err('ECONNREFUSED')) : real.getById(t, ...a));
    w.db.query = async (t, sql, p, ...a) => {
      if (t === 'pay_checkouts') { open++; return g.promise.then(() => []); }
      if (t !== 'kya_behaviour') return real.query(t, sql, p, ...a);
      await new Promise((r) => { setTimeout(r, 20); });
      return [{ data: { ...base, operatorId: p[0], ts: new Date(w.clock() - 1000).toISOString() } }];
    };
    for (const c of all) { expect(Object.keys(await w.ask(c))).toEqual(K2_KEYS); await new Promise((r) => { setTimeout(r, 8); }); }
    await new Promise((r) => { setTimeout(r, 60); });
    expect(open).toBeGreaterThan(0);
    expect(open).toBeLessThanOrEqual(3);
    expect(w.observer.status().pending).toBe(open);
    g.open(); await until(() => w.observer.status().pending === 0);
    expect(unhandled.splice(0)).toEqual([]);
  });
  it.each([['kya_operators', 'getById'], ['kya_behaviour', 'query']])('a checkout that failed at once keeps its place while a read of %s it started goes on, also after the wait for that read', async (table, op) => {
    const w = await k3World({ observer: { maxPending: 3 } }); const all = []; for (let i = 0; i < 20; i++) all.push(await w.make());
    w.stores.operators.readTimeoutMs = 10; w.k3.stores.behaviour.readTimeoutMs = 10;
    const g = gate(); let open = 0;
    const real = { getById: w.db.getById.bind(w.db), query: w.db.query.bind(w.db) };
    const held = (name) => (t, ...a) => {
      if (name === 'getById' && t === 'kya_behaviour') return Promise.reject(err('ECONNREFUSED'));
      if (t === table && name === op) { open++; return g.promise.then(() => real[name](t, ...a)); }
      return real[name](t, ...a);
    };
    w.db.getById = held('getById'); w.db.query = held('query');
    for (const c of all) { expect(Object.keys(await w.ask(c))).toEqual(K2_KEYS); await new Promise((r) => { setTimeout(r, 3); }); }
    await new Promise((r) => { setTimeout(r, 30); });
    expect(open).toBeGreaterThan(0);
    expect(open).toBeLessThanOrEqual(3);
    expect(w.observer.status().pending).toBe(open);   // whoever shares another's read does not hold it
    if (open === 3) expect(w.observer.status().overloaded).toBeGreaterThan(5);
    g.open();
    await until(() => w.observer.status().pending === 0);
  });
  it('a purchase with a missing or wrong value is not observed', async () => {
    const w = await k3World(); const c = await w.make();
    for (const over of [{ instrument: null }, { device: '' }, { destination: undefined }, { issuerRange: 990001 }, { units: 0 }, { units: 1.5 }, { resale: 'yes' }, { ts: 'today' }]) expect(Object.keys(await w.ask(c, over)), JSON.stringify(over)).toEqual(K2_KEYS);
    expect(w.observer.status()).toMatchObject({ lastFailureCode: 'purchase_invalid', failed: 8 });
    expect([w.behaviour(), w.store.sets.size]).toEqual([[], 0]);
  });
  it('an observer that throws does not reach Payments', async () => {
    const w = await k3World(); const c = await w.make(); const plain = await k2Of(w, c);
    for (const observe of [() => { throw err('x'); }, async () => { throw err('x'); }, async () => null]) { w.runtime.intelligence = { observer: { observe } }; expect(await w.ask(c)).toEqual(plain); }
  });
});

describe('late work', () => {
  /** A world whose counters wait for `g`. */
  async function slow(over = {}) {
    const g = gate(); const inner = new MemoryCounterStore();
    const store = Object.assign(new MemoryCounterStore(), { addAndCount: async (...a) => { await g.promise; return inner.addAndCount(...a); }, count: async (...a) => { await g.promise; return inner.count(...a); } });
    const w = await k3World({ store, limits: { timeoutMs: 5000, maxInFlight: 100, cap: 1000, ttlSlackMinutes: 1 }, ...over });
    return { ...w, g };
  }
  it('the answer leaves at 80 ms; the row follows, says so, and answers a later question the same way', async () => {
    const w = await slow(); const c = await w.make(); const plain = await k2Of(w, c);
    const startedAt = performance.now();
    expect(await w.ask(c)).toEqual(plain);
    expect(performance.now() - startedAt).toBeGreaterThanOrEqual(70);
    expect(w.behaviour()).toEqual([]);
    w.g.open();
    await until(() => w.observer.status().pending === 0);
    expect(w.behaviour()).toMatchObject([{ status: 'partial', codes: ['observer_timeout'] }]);
    expect(w.behaviour()[0].features).not.toBeNull();
    expect(await w.ask(c)).toEqual(plain);
    expect(w.observer.status()).toMatchObject({ timeouts: 1, lateRows: 1, partial: 1, ok: 0 });
  });
  it('a row that was being written when the time ran out is corrected', async () => {
    const w = await k3World(); const c = await w.make(); const g = gate();
    const insert = w.db.insert.bind(w.db); let writes = 0;
    w.db.insert = async (t, ...a) => { if (t === 'kya_behaviour' && writes++ === 0) await g.promise; return insert(t, ...a); };
    expect(Object.keys(await w.ask(c))).toEqual(K2_KEYS);
    g.open();
    await until(() => w.observer.status().pending === 0);
    expect(writes).toBe(2);
    expect(w.behaviour()).toMatchObject([{ status: 'partial', codes: ['observer_timeout'] }]);
  });
  it('is bounded in number: one more checkout is not observed', async () => {
    const w = await slow({ observer: { maxPending: 2 } }); const all = []; for (let i = 0; i < 4; i++) all.push(await w.make());
    const answers = await Promise.all(all.map(c => w.ask(c)));
    expect(answers.every(a => !('behaviourRisk' in a))).toBe(true);
    expect(w.observer.status()).toMatchObject({ overloaded: 2, pending: 2 });
    w.g.open();
    await until(() => w.observer.status().pending === 0);
    expect(w.behaviour()).toHaveLength(2);
  });
  it('all places held by writes that never end: the status says so', async () => {
    let now = 0; const w = await k3World({ observer: { maxPending: 2, lateMs: 100, now: () => now } }); const all = []; for (let i = 0; i < 3; i++) all.push(await w.make());
    expect(w.observer.status()).toMatchObject({ available: true, unavailableReason: null });
    const g = gate(); const insert = w.db.insert.bind(w.db);
    w.db.insert = (t, ...a) => (t === 'kya_behaviour' ? g.promise.then(() => insert(t, ...a)) : insert(t, ...a));
    await w.ask(all[0]); now = 50; await w.ask(all[1]); now = 149;
    expect(w.observer.status()).toMatchObject({ available: true, unavailableReason: null, pending: 2 });   // busy, not stuck
    now = 150;
    expect(w.observer.status()).toMatchObject({ available: false, unavailableReason: 'observer_stuck', pending: 2 });
    g.open(); await until(() => w.observer.status().pending === 0);
    expect(w.observer.status()).toMatchObject({ available: true, unavailableReason: null });
  });
  it('and in time: after its limit no row is started', async () => {
    const w = await slow({ observer: { lateMs: 90 } }); const c = await w.make();
    await w.ask(c);
    await new Promise((r) => { setTimeout(r, 40); });
    w.g.open();
    await until(() => w.observer.status().pending === 0);
    expect(w.behaviour()).toEqual([]);
    expect(w.observer.status().lastFailureCode).toBe('observer_expired');
  });
  it('stop() waits for the open rows and takes no new checkout', async () => {
    const w = await slow(); const [a, b] = [await w.make(), await w.make()];
    await w.ask(a);
    let stopped = false; const stop = w.observer.stop().then(() => { stopped = true; });
    expect(Object.keys(await w.ask(b))).toEqual(K2_KEYS);
    expect([stopped, w.observer.status().lastFailureCode]).toEqual([false, 'stopped']);
    w.g.open(); await stop;
    expect(w.behaviour()).toHaveLength(1);
  });
});

describe('while the stream catches up', () => {
  it('rows are partial with a code of their own and give no numbers; the status says so; late ones that were not observed count too', async () => {
    const w = await k3World({ settled: false }); const all = []; for (let i = 0; i < 5; i++) all.push(await w.make());
    expect(w.observer.status()).toMatchObject({ available: false, unavailableReason: 'waiting_for_traffic', lateEvents: 0 });
    expect(Object.keys(await w.ask(all[0]))).toEqual(K2_KEYS);
    expect(w.observer.status()).toMatchObject({ available: false, unavailableReason: 'stream_catching_up' });
    expect(w.behaviour()).toMatchObject([{ status: 'partial', codes: ['stream_catching_up'], decision: { base: 'allow' } }]);
    w.advance(60000);
    expect(w.observer.status()).toMatchObject({ available: true, unavailableReason: null });
    expect(Object.keys(await w.ask(all[1]))).toEqual([...K2_KEYS, ...NUMBERS]);
    w.observer.maxPending = 0;   // overloaded: nothing is worked on
    await w.ask(all[2], { ts: new Date(w.clock() - 90000).toISOString() });
    w.observer.maxPending = 16;
    expect(Object.keys(await w.ask(all[3]))).toEqual(K2_KEYS);
    w.advance(60000); expect(w.observer.status().available).toBe(true);
    w.observer.skippedNoBudget(new Date(w.clock() - 90000).toISOString());
    expect(Object.keys(await w.ask(all[4]))).toEqual(K2_KEYS);
    expect(w.observer.status().lateEvents).toBe(2);
  });
  it('a late event tells of itself once: a redelivery that its row answers, or one that shares the work, withholds nobody\'s counts', async () => {
    const w = await k3World(); const [late, ...others] = [await w.make(), await w.make(), await w.make()]; const ts = new Date(w.clock() - 90000).toISOString();
    await Promise.all([w.ask(late, { ts }), w.ask(late, { ts })]);
    expect(w.observer.status()).toMatchObject({ lateEvents: 1, unavailableReason: 'stream_catching_up' });
    w.advance(60000); expect(w.observer.status().available).toBe(true);
    await w.ask(late, { ts });
    expect(w.observer.status()).toMatchObject({ lateEvents: 1, repeated: 1, available: true });
    expect(Object.keys(await w.ask(others[0]))).toEqual([...K2_KEYS, ...NUMBERS]);
    // when nobody can tell whether it has a row, it counts as new
    const get = w.k3.stores.behaviour.get; w.k3.stores.behaviour.get = async () => { throw Object.assign(new Error('x'), { code: 'ECONNREFUSED' }); };
    await w.ask(others[1], { ts }); w.k3.stores.behaviour.get = get;
    expect(w.observer.status()).toMatchObject({ lateEvents: 2, available: false });
    const put = w.k3.stores.behaviour.put; w.k3.stores.behaviour.put = async () => { throw Object.assign(new Error('x'), { code: 'ECONNREFUSED' }); };
    await w.ask(await w.make(), { ts }); w.k3.stores.behaviour.put = put;   // counted, and then its row fails
    expect(w.observer.status().lateEvents).toBe(3);
  });
  it('only late events since the start: catching up, not waiting; the counter shows a producer whose clock is behind', async () => {
    const w = await k3World({ settled: false });
    for (let i = 0; i < 3; i++) { await w.ask(await w.make(), { ts: new Date(w.clock() - 61000).toISOString() }); w.advance(120000); }
    expect(w.observer.status()).toMatchObject({ available: false, unavailableReason: 'stream_catching_up', lateEvents: 3 });
  });
});

describe('an event out of time order', () => {
  it('has a partial row without counts and gives no numbers; a minute later those in time get theirs', async () => {
    const w = await k3World(); const [late, a, b, future] = [await w.make(), await w.make(), await w.make(), await w.make()];
    expect(Object.keys(await w.ask(a))).toEqual([...K2_KEYS, ...NUMBERS]);
    expect(Object.keys(await w.ask(late, { ts: new Date(w.clock() - 6 * 3600e3).toISOString() }))).toEqual(K2_KEYS);
    expect(Object.keys(await w.ask(future, { ts: new Date(w.clock() + 6 * 3600e3).toISOString() }))).toEqual(K2_KEYS);
    w.advance(60000);
    expect(Object.keys(await w.ask(b))).toEqual([...K2_KEYS, ...NUMBERS]);
    for (const c of [late, future]) {
      const row = w.behaviour().find(r => r.requestId === c.requestId);
      expect(row).toMatchObject({ status: 'partial', codes: ['event_out_of_time'] });
      expect(Object.entries(row.features).filter(([k, v]) => v !== null && k !== 'mandate_headroom')).toEqual([]);
    }
  });
});

describe('separation', () => {
  it('forged, replayed and unverified requests that name the operator move no counter, row or reputation', async () => {
    const w = await k3World(); await w.ask(await w.make());
    const before = dump({ ...w, observer: { status: () => 0 } }); const op = await w.stores.operators.get(OPERATOR);
    const forged = ['signature_invalid', 'unknown_key', 'replay', 'replay_check_unavailable'];
    for (let i = 0; i < 1000; i++) {
      const code = forged[i % forged.length];
      const c = await w.make({ ref: `forged_${i}`, row: { verdict: trustResultOf([code]), codes: [code], keyRef: null, reservationId: null, mandateId: null } });
      if (i % 10 === 0) await w.ask(c);
    }
    expect(dump({ ...w, observer: { status: () => 0 } })).toBe(before);
    await w.reputation.tick();
    expect(w.rows('kya_reputation_events')).toEqual([]);
    const after = await w.stores.operators.get(OPERATOR);
    expect(after).toEqual({ ...op, reputation: after.reputation });
    expect(after.reputation).toMatchObject({ state: 'unrated', reasons: [] });
  }, 60000);
  it('the ingress code does not reach the observer', async () => {
    const { findImports, resolveImport } = await import('../../../../agents/core/account-security/__tests__/helpers/import-scan.js');
    const { readFileSync } = await import('fs');
    const seen = new Set();
    const walk = (f) => { if (seen.has(f) || !f.endsWith('.js')) return; seen.add(f); for (const s of findImports(readFileSync(f, 'utf8'))) { const to = resolveImport(f, s); if (to) walk(to); } };
    for (const f of ['ingress.js', 'verifier.js', 'services.js']) walk(new URL(`../../${f}`, import.meta.url).pathname);
    expect(seen.size).toBeGreaterThan(20);
    expect([...seen].filter(f => /kya\/behaviour\/|behaviour-features|farm-detect|velocity-counters/.test(f))).toEqual([]);
  });
  it('a purchase given to the helper is complete', () => expect(Object.values(purchaseAt(0)).every(v => v !== undefined)).toBe(true));
});
