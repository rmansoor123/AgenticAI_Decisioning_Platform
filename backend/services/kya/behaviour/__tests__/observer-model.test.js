// plan K3 Task 6: the model inside the observer. It is asked with what the row holds, only for a complete row, and only in the time
// that is left after the row's own; its request belongs to the checkout until it has ended; and nothing it does changes what
// Payments is answered.
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { k3World, gate, RAW } from '../../__tests__/helpers/k3-world.js';
import { KYA_PACK } from '../../policies/kya-pack.js';
import { MemoryCounterStore } from '../../../../evaluation/shared/memory-counter-store.js';
import { toVector } from '../../../../agents/core/agent-identity/behaviour-features.js';
import { createKyaModelScorer } from '../../model/model-scorer.js';
import { MODEL_ROW_MS } from '../observer.js';
import { ENV, answers, metaOf } from '../../model/__tests__/model-helpers.js';

const unhandled = []; const onUnhandled = (e) => unhandled.push(String(e?.code ?? e));
beforeAll(() => process.on('unhandledRejection', onUnhandled)); afterAll(() => process.off('unhandledRejection', onUnhandled));
const until = (check) => vi.waitFor(() => { if (!check()) throw new Error('not yet'); }, { timeout: 2000, interval: 5 });
const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });
const scorerOf = (fetchImpl) => createKyaModelScorer({ env: ENV, meta: metaOf(), fetchImpl });
const worldWith = (fetchImpl, { observer = {}, ...over } = {}) => k3World({ ...over, observer: { scorer: scorerOf(fetchImpl), ...observer } });
const UNAVAILABLE = { status: 'unavailable', score: null, band: null, version: 'kya-risk-v1' };
/** What a world without a model answers and stores for its first checkout. */
async function plain() { const w = await k3World(); const answer = await w.ask(await w.make()); return { answer, row: w.behaviour()[0] }; }

describe('the model on a row', () => {
  it('is asked with the features the row holds, and its answer stands beside them', async () => {
    const fetchImpl = vi.fn(answers(0.9)); const w = await worldWith(fetchImpl);
    for (let i = 0; i < 6; i++) await w.ask(await w.make({ amountCents: 100 + i }), { instrument: `${RAW.instrument.slice(0, -1)}${'abcdef'[i]}`, resale: i % 2 === 0 });
    expect(fetchImpl).toHaveBeenCalledTimes(6);
    w.behaviour().forEach((row, i) => {
      expect(row).toMatchObject({ status: 'ok', model: { status: 'ok', score: 0.9, band: 'grey', version: 'kya-risk-v1' }, decision: { base: 'allow', would: 'stepup', raised: false, mode: 'shadow', reasons: ['kya_model_would_raise'] } });
      expect(JSON.parse(fetchImpl.mock.calls[i][1].body).inputs[0].data).toEqual(toVector(row.features));
      expect(row.features.shared_destinations).toBeNull();   // no input of the model, and not known here
    });
  });
  it('low: recorded, nothing would be raised', async () => {
    const w = await worldWith(answers(0.1)); await w.ask(await w.make());
    expect(w.behaviour()[0]).toMatchObject({ model: { score: 0.1, band: 'low' }, decision: { would: 'allow', reasons: [] } });
  });
  it('without a model the row says nothing of one', async () => expect((await plain()).row.model).toBeNull());
  it('a repeated and a parallel question ask it once', async () => {
    const fetchImpl = vi.fn(answers(0.9)); const w = await worldWith(fetchImpl); const c = await w.make();
    const [a, b] = await Promise.all([w.ask(c), w.ask(c)]);
    expect([b, await w.ask(c)]).toEqual([a, a]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

describe('what Payments is answered', () => {
  const HANG = (_u, { signal }) => new Promise((_ok, fail) => { signal.addEventListener('abort', () => fail(Object.assign(new Error('x'), { name: 'AbortError' }))); });
  it.each([
    ['grey', answers(0.99)], ['low', answers(0)], ['NaN', answers(NaN)], ['HTTP 500', async () => ({ ok: false, status: 500, body: null })], ['refused', async () => { throw new Error('ECONNREFUSED'); }], ['no answer', HANG], ['no answer, not even to the abort', () => new Promise(() => {})]
  ])('is the same with the model as without it: %s', async (name, fetchImpl) => {
    const { answer, row } = await plain();
    const w = await worldWith(fetchImpl); const c = await w.make(); const startedAt = performance.now();
    expect(await w.ask(c)).toEqual(answer);
    expect(performance.now() - startedAt).toBeLessThan(80);
    const stored = w.behaviour()[0];
    expect([stored.status, stored.codes, stored.features]).toEqual(['ok', [], row.features]);
    if (!['grey', 'low'].includes(name)) expect([stored.model, stored.decision]).toEqual([UNAVAILABLE, row.decision]);
    await wait(5); expect(unhandled.splice(0)).toEqual([]);
  });
  it('and in every mode of the policy: the decision is recorded, nothing enforces it (ruling S4)', async () => {
    const { answer } = await plain();
    for (const [stored, mode, raised] of [['shadow', 'shadow', false], ['flag', 'flag', true], ['escalate', 'escalate', true], ['block', 'block', true], ['draft', 'shadow', false], ['nonsense', 'shadow', false]]) {
      const getSafetyRuntime = () => ({ registry: { get: (id) => ({ ...KYA_PACK.policies.find(p => p.policyId === id), mode: stored }) }, controls: { isKillSwitchOn: () => false } });
      const w = await worldWith(answers(0.99), { getSafetyRuntime });
      expect(await w.ask(await w.make())).toEqual(answer);
      expect(w.behaviour()[0].decision, stored).toEqual({ base: 'allow', would: 'stepup', raised, mode, reasons: [raised ? 'kya_model_raise' : 'kya_model_would_raise'] });
    }
  });
  it('a scorer that throws, at once or later, costs its own answer only', async () => {
    const { answer } = await plain();
    for (const score of [() => { throw new Error('SECRET'); }, async () => { throw new Error('SECRET'); }, async () => undefined]) {
      const w = await k3World({ observer: { scorer: { version: 'kya-risk-v1', score, skipped: () => null } } });
      expect(await w.ask(await w.make())).toEqual(answer);
      expect(w.behaviour()[0].model).toEqual(UNAVAILABLE);
    }
  });
});

describe('who is not scored', () => {
  it('a row whose counts are missing: catching up, out of time, counters away, capped (note 3)', async () => {
    for (const [over, purchase, before] of [
      [{ settled: false }, () => ({}), 0], [{}, (w) => ({ ts: new Date(w.clock() - 90000).toISOString() }), 0],
      [{ redis: { getRedis: () => null, isRedisAvailable: () => false } }, () => ({}), 0], [{ limits: { timeoutMs: 1000, maxInFlight: 32, cap: 2, ttlSlackMinutes: 1 } }, () => ({}), 1]
    ]) {
      const fetchImpl = vi.fn(answers(0.99)); const w = await worldWith(fetchImpl, over);
      for (let i = 0; i < before; i++) await w.ask(await w.make());
      fetchImpl.mockClear();
      const c = await w.make(); await w.ask(c, purchase(w));
      expect(fetchImpl).not.toHaveBeenCalled();
      const row = w.behaviour().find(r => r.requestId === c.requestId);
      expect(row.codes.length).toBeGreaterThan(0);
      expect(row).toMatchObject({ model: UNAVAILABLE, decision: { would: 'allow', reasons: [] } });
      expect(w.observer.scorer.status().codes).toEqual({ features_incomplete: 1 });
    }
  });
});

describe('time and places', () => {
  /** Counters that take `ms`. */
  const slowStore = (ms) => { const inner = new MemoryCounterStore(); return Object.assign(new MemoryCounterStore(), { addAndCount: async (...a) => { await wait(ms); return inner.addAndCount(...a); }, count: async (...a) => { await wait(ms); return inner.count(...a); } }); };
  it('it gets what is left after the reads, less the time of the row: a slow one does not cost Payments its numbers', async () => {
    const { answer } = await plain(); const given = [];
    const inner = scorerOf(() => new Promise(() => {}));
    const w = await k3World({ store: slowStore(30), limits: { timeoutMs: 1000, maxInFlight: 100, cap: 1000, ttlSlackMinutes: 1 }, observer: { scorer: { version: inner.version, skipped: inner.skipped, status: inner.status, score: (v, o) => { given.push(o.timeoutMs); return inner.score(v, o); } } } });
    expect(await w.ask(await w.make())).toEqual(answer);
    expect(given[0]).toBeLessThanOrEqual(80 - 30 - MODEL_ROW_MS + 1);
    expect(w.behaviour()[0]).toMatchObject({ status: 'ok', model: UNAVAILABLE });
  });
  it('when the answer has left already, or nearly, no request is made', async () => {
    const fetchImpl = vi.fn(answers(0.9));
    const w = await worldWith(fetchImpl, { store: slowStore(90), limits: { timeoutMs: 1000, maxInFlight: 100, cap: 1000, ttlSlackMinutes: 1 } });
    await w.ask(await w.make()); await until(() => w.observer.status().pending === 0);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(w.behaviour()[0]).toMatchObject({ status: 'partial', codes: ['observer_timeout'], model: UNAVAILABLE });
    expect(w.observer.scorer.status().codes).toEqual({ no_time_left: 1 });
  });
  it('an open request holds the place of its checkout, however long ago the answer left: never more open than places', async () => {
    const g = gate(); let open = 0;
    const w = await worldWith(() => { open++; return g.promise; }, { observer: { maxPending: 3 } });
    const all = []; for (let i = 0; i < 8; i++) all.push(await w.make());
    for (const c of all) await w.ask(c);
    expect(open).toBe(3);
    expect(w.behaviour()).toHaveLength(3);   // their rows are there: only the requests are open
    expect(w.observer.status()).toMatchObject({ pending: 3, overloaded: 5 });
    g.fail(new Error('gone'));
    await until(() => w.observer.status().pending === 0);
    expect(unhandled.splice(0)).toEqual([]);
  });
  it('stop() waits for the row, not for a request nobody waits for any more', async () => {
    const w = await worldWith(() => new Promise(() => {})); const asked = w.ask(await w.make());
    await wait(5); await w.observer.stop();
    expect(w.behaviour()).toHaveLength(1);
    await asked;
  });
});
