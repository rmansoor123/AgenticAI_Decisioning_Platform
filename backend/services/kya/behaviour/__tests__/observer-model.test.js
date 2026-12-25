// plan K3 Task 6: the model inside the observer. It is asked with what the row holds, only for a complete row, and only when the row is
// stored and Payments has its answer; its request belongs to the checkout until it has ended or was given up; and nothing it does
// changes what Payments is answered, or when.
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { k3World, gate, RAW } from '../../__tests__/helpers/k3-world.js';
import { KYA_PACK } from '../../policies/kya-pack.js';
import { MemoryCounterStore } from '../../../../evaluation/shared/memory-counter-store.js';
import { toVector } from '../../../../agents/core/agent-identity/behaviour-features.js';
import { createKyaModelScorer } from '../../model/model-scorer.js';
import { ENV, answers, metaOf } from '../../model/__tests__/model-helpers.js';

const unhandled = []; const onUnhandled = (e) => unhandled.push(String(e?.code ?? e));
beforeAll(() => process.on('unhandledRejection', onUnhandled)); afterAll(() => process.off('unhandledRejection', onUnhandled));
const until = (check) => vi.waitFor(() => { if (!check()) throw new Error('not yet'); }, { timeout: 2000, interval: 5 });
const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });
const scorerOf = (fetchImpl) => createKyaModelScorer({ env: ENV, meta: metaOf(), fetchImpl });
const worldWith = (fetchImpl, { observer = {}, ...over } = {}) => k3World({ ...over, observer: { scorer: scorerOf(fetchImpl), ...observer } });
/** Until the rows have their model part. */
const settled = (w) => until(() => w.observer.status().pending === 0);
const UNAVAILABLE = { status: 'unavailable', score: null, band: null, version: 'kya-risk-v1' };
/** What a world without a model answers and stores for its first checkout. */
async function plain() { const w = await k3World(); const answer = await w.ask(await w.make()); return { answer, row: w.behaviour()[0] }; }

describe('the model on a row', () => {
  it('is asked with the features the row holds, and its answer stands beside them', async () => {
    const fetchImpl = vi.fn(answers(0.9)); const w = await worldWith(fetchImpl);
    for (let i = 0; i < 6; i++) await w.ask(await w.make({ amountCents: 100 + i }), { instrument: `${RAW.instrument.slice(0, -1)}${'abcdef'[i]}`, resale: i % 2 === 0 });
    await settled(w);
    expect(fetchImpl).toHaveBeenCalledTimes(6);
    w.behaviour().forEach((row, i) => {
      expect(row).toMatchObject({ status: 'ok', model: { status: 'ok', score: 0.9, band: 'grey', version: 'kya-risk-v1' }, decision: { base: 'allow', would: 'stepup', raised: false, mode: 'shadow', reasons: ['kya_model_would_raise'] } });
      expect(JSON.parse(fetchImpl.mock.calls[i][1].body).inputs[0].data).toEqual(toVector(row.features));
      expect(row.features.shared_destinations).toBeNull();   // no input of the model, and not known here
    });
  });
  it('low: recorded, nothing would be raised', async () => {
    const w = await worldWith(answers(0.1)); await w.ask(await w.make()); await settled(w);
    expect(w.behaviour()[0]).toMatchObject({ model: { score: 0.1, band: 'low' }, decision: { would: 'allow', reasons: [] } });
  });
  it('without a model the row says nothing of one', async () => expect((await plain()).row.model).toBeNull());
  it('a repeated and a parallel question ask it once', async () => {
    const fetchImpl = vi.fn(answers(0.9)); const w = await worldWith(fetchImpl); const c = await w.make();
    const [a, b] = await Promise.all([w.ask(c), w.ask(c)]);
    expect([b, await w.ask(c)]).toEqual([a, a]);   // while the model is asked
    await settled(w); const row = w.behaviour()[0];
    expect(await w.ask(c)).toEqual(a);   // and from the row
    expect([w.behaviour(), row.model.score]).toEqual([[row], 0.9]);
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
    await until(() => w.behaviour()[0].model !== null);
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
      expect(await w.ask(await w.make())).toEqual(answer); await settled(w);
      expect(w.behaviour()[0].decision, stored).toEqual({ base: 'allow', would: 'stepup', raised, mode, reasons: [raised ? 'kya_model_raise' : 'kya_model_would_raise'] });
    }
  });
  it('a scorer that throws, at once or later, costs its own answer only', async () => {
    const { answer } = await plain();
    for (const score of [() => { throw new Error('SECRET'); }, async () => { throw new Error('SECRET'); }, async () => undefined]) {
      const w = await k3World({ observer: { scorer: { version: 'kya-risk-v1', score, skipped: () => null } } });
      expect(await w.ask(await w.make())).toEqual(answer); await settled(w);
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
      await settled(w);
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
  /** The row's own writes take `ms`. */
  const slowRows = (w, ms, method = 'put') => { const store = w.observer.behaviour; const write = store[method].bind(store); store[method] = async (row) => { await wait(ms); return write(row); }; };
  const slowModel = (ms, p = 0.9) => async () => { await wait(ms); return answers(p)(); };

  it.each([[35, 30], [40, 45], [50, 45], [50, 49]])('a row write of %i ms and a model of %i ms: every answer has the K3 numbers, every row its model part', async (rowMs, modelMs) => {
    const { answer } = await plain(); const w = await worldWith(slowModel(modelMs), { observer: { timeoutMs: 80 } }); slowRows(w, rowMs);
    for (let i = 0; i < 3; i++) { expect(Object.keys(await w.ask(await w.make()))).toEqual(Object.keys(answer)); await settled(w); }
    expect(w.behaviour().map(r => [r.status, r.model.status])).toEqual(Array(3).fill(['ok', expect.stringMatching(modelMs < 40 ? /^ok$/ : /^(ok|unavailable)$/)]));
  });
  it('the row is stored and answered before the model is asked; until it has answered the row says that it was not scored', async () => {
    const { answer, row } = await plain(); const g = gate(); const seen = [];
    const w = await worldWith(() => { seen.push(w.behaviour().length); return g.promise; });
    expect(await w.ask(await w.make())).toEqual(answer);
    expect([seen, w.behaviour()[0].model, w.behaviour()[0].decision]).toEqual([[1], null, row.decision]);
    g.fail(new Error('gone')); await settled(w);
    expect(w.behaviour()[0].model).toEqual(UNAVAILABLE);
  });
  it('a process that ends in between leaves a row that was not scored: a redelivery is answered from it, and scores and writes nothing', async () => {
    const fetchImpl = vi.fn(answers(0.9)); const w = await worldWith(fetchImpl); const c = await w.make();
    w.observer.behaviour.update = async () => { throw Object.assign(new Error('x'), { code: 'db_gone' }); };
    const first = await w.ask(c); await settled(w);
    expect(w.behaviour()[0]).toMatchObject({ status: 'ok', model: null, decision: { would: 'allow' } });
    expect(w.observer.status()).toMatchObject({ modelRowsFailed: 1, failed: 0 });
    expect(await w.ask(c)).toEqual(first); await settled(w);
    expect([fetchImpl.mock.calls.length, w.behaviour().length, w.behaviour()[0].model]).toEqual([1, 1, null]);
  });
  it('a row deleted meanwhile (a cleanup) does not come back', async () => {
    const g = gate(); const w = await worldWith(() => g.promise); await w.ask(await w.make());
    const { behaviourId } = w.behaviour()[0]; await w.db.delete('kya_behaviour', 'behaviour_id', behaviourId);
    g.fail(new Error('gone')); await settled(w);
    expect(w.behaviour()).toEqual([]);
  });
  it('a row whose answer left too late says so and is not scored', async () => {
    const fetchImpl = vi.fn(answers(0.9)); const w = await worldWith(fetchImpl); slowRows(w, 95);
    await w.ask(await w.make()); await settled(w);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(w.behaviour()[0]).toMatchObject({ status: 'partial', codes: ['observer_timeout'], model: UNAVAILABLE });
    expect(w.observer.scorer.status().codes).toEqual({ no_time_left: 1 });
  });
  it('the model holds at most half of the places: the others stay for checkouts, which are then not scored', async () => {
    const { answer } = await plain(); const g = gate(); let open = 0;
    const w = await worldWith(() => { open++; return g.promise; }, { observer: { maxPending: 4 } });
    for (let i = 0; i < 8; i++) expect(Object.keys(await w.ask(await w.make()))).toEqual(Object.keys(answer));
    expect([open, w.behaviour().length]).toEqual([2, 8]);
    expect(w.observer.status()).toMatchObject({ pending: 2, overloaded: 0, ok: 8 });
    expect(w.behaviour().filter(r => r.model?.status === 'unavailable').length).toBeGreaterThanOrEqual(6);
    expect(w.observer.scorer.status().codes).toMatchObject({ model_places_taken: 6 });
    g.fail(new Error('gone')); await settled(w);
    await w.ask(await w.make()); expect(open).toBe(3);   // the places are free again
    expect(unhandled.splice(0)).toEqual([]);
  });
  it('a request that ignores the abort holds its place until it ends', async () => {
    const g = gate(); const w = await worldWith(() => g.promise); await w.ask(await w.make());
    await until(() => w.behaviour()[0].model !== null); await wait(30);
    expect(w.observer.status().pending).toBe(1);
    g.fail(new Error('gone')); await settled(w);
  });
  it('or, when it never ends, for a second; then no request is made for a while', async () => {
    const fetchImpl = vi.fn(() => new Promise(() => {})); const w = await worldWith(fetchImpl); const startedAt = performance.now();
    await w.ask(await w.make()); await settled(w);
    expect(performance.now() - startedAt).toBeGreaterThan(900);
    await w.ask(await w.make()); await settled(w);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(w.observer.scorer.status()).toMatchObject({ abandoned: 1, codes: { timeout: 1, request_abandoned: 1 } });
  });
  it('stop() waits for the row and its model part, not for a request nobody waits for any more', async () => {
    const w = await worldWith(() => new Promise(() => {})); const startedAt = performance.now(); const asked = w.ask(await w.make());
    await wait(5); await w.observer.stop();
    expect(w.behaviour()).toMatchObject([{ status: 'ok', model: UNAVAILABLE }]);
    expect(performance.now() - startedAt).toBeLessThan(500);
    await asked;
  });
});
