// plan K3 Task 4: the observer behind the real resolver. Whatever fails in it, Payments gets the K2 answer; when it works, the
// numbers of an answer are on a stored row; nothing raw leaves it.
import { describe, it, expect, vi } from 'vitest';
import { k3World, gate, purchaseAt, RAW, HASHER } from '../../__tests__/helpers/k3-world.js';
import { MERCHANT, OPERATOR, RUN } from '../../__tests__/helpers/k2-world.js';
import { MemoryCounterStore } from '../../../../evaluation/shared/memory-counter-store.js';
import { trustResultOf } from '../../../../agents/core/agent-identity/reason-codes.js';
import { behaviourIdFor } from '../ids.js';

const K2_KEYS = ['version', 'result', 'mandateCheck', 'headroom', 'operatorStanding', 'hijackLevel', 'codes'];
const NUMBERS = ['behaviourRisk', 'operatorReputation'];
const err = (code) => Object.assign(new Error(`SECRET ${RAW.instrument}`), { code });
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
    expect(answer.behaviourRisk).toBe(Number(Math.max(...Object.values(row.families).map(f => f.value)).toFixed(4)));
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
