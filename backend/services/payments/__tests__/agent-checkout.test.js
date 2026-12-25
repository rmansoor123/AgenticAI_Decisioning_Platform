// plan K2 Task 5: checkouts without an agent reference are stored exactly as before; one with a reference is always scored.
import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'fs';
import { fakeQueryDb } from '../../../evaluation/shared/memory-query-db.js';
import { normalizeCheckoutEvent } from '../../../agents/core/payment-risk/event-schema.js';
import { UNAVAILABLE_TRUST } from '../../../agents/core/payment-risk/agent-trust.js';
import { createPaymentsIngestion } from '../ingestion.js';
import { ScoreStore } from '../stores.js';
import { startPaymentsServices } from '../boot.js';
import { setPaymentsRuntime } from '../runtime.js';
import { CHECKOUT_TOPIC, ACCOUNT_FIELD } from '../constants.js';
import { checkoutEvent, TEST_KEY } from './helpers/events.js';
import { goldenRun, GOLDEN_TABLES, GOLDEN_CHECKOUTS } from './helpers/golden-run.js';

const golden = JSON.parse(readFileSync(new URL('./fixtures/non-agent-golden.json', import.meta.url), 'utf8'));
const REF = 'KRQ-ABCDEFGHIJKLMNOP';
const ID = 'CHK-ABCDEFGHIJKLMNOP';
const TRUST = Object.freeze({ version: 'kya-verify-v1', result: 'verified', mandateCheck: 'in_scope', headroom: 0.6, operatorStanding: 'active', hijackLevel: 0, codes: ['reservation_ok'] });
const agentEvent = (over = {}) => checkoutEvent({ checkoutId: ID, agentRequestRef: REF, ...over });
const VERSIONS = { featuresVersion: 'pay-agent-features-v1', weightsVersion: 'agent-weights-v0' };

async function run({ event = agentEvent(), ...over } = {}) {
  const db = fakeQueryDb();
  const ing = createPaymentsIngestion({ getDb: () => db, secret: TEST_KEY, log: () => {}, clock: () => Date.parse('2026-12-10T12:05:00.000Z'), ...over });
  const result = await ing.ingest(CHECKOUT_TOPIC, event);
  return { db, ing, result, score: db.tables.get('pay_scores')?.get(event.checkoutId)?.data, checkout: db.tables.get('pay_checkouts')?.get(event.checkoutId)?.data };
}

describe('checkouts without a reference', () => {
  it.each([['no resolver', false], ['a resolver', true]])('the golden rows, as strings, with %s', async (_name, withResolver) => {
    const getAgentTrust = vi.fn(async () => ({ ...TRUST, result: 'invalid' }));
    const rows = await goldenRun(withResolver ? { getAgentTrust } : {});
    expect(golden.pay_scores).toHaveLength(GOLDEN_CHECKOUTS);
    for (const t of GOLDEN_TABLES) expect(rows[t], t).toEqual(golden[t]);
    expect(getAgentTrust).not.toHaveBeenCalled();
    expect(JSON.stringify(rows)).not.toMatch(/agentTrust|agentRequestRef|kya_/);
  }, 60000);
  it('the normalized event keeps its keys; with a reference it gains one, last', () => {
    const keys = (v) => Object.keys(normalizeCheckoutEvent(v, { accountField: ACCOUNT_FIELD }).event);
    const before = ['eventId', 'checkoutId', 'ts', 'runId', 'simulated', 'accountId', 'account', 'merchantId', 'card', 'network', 'billing', 'shipping', 'amount', 'currency', 'items', 'channel'];
    expect(keys(checkoutEvent())).toEqual(before);
    expect(keys(agentEvent())).toEqual([...before, 'agentRequestRef']);
  });
});

describe('checkouts with a reference', () => {
  it.each([[null], [''], ['KRQ-abc'], [7], [{}], [[REF]]])('a malformed reference is rejected: %#', async (agentRequestRef) => {
    expect((await run({ event: agentEvent({ agentRequestRef }) })).result).toMatchObject({ status: 'rejected', reason: 'agent_request_ref' });
  });
  it('the resolver gets reference, checkout, cents, run and merchant; the reference is stored last on the checkout', async () => {
    const getAgentTrust = vi.fn(async () => TRUST);
    const { checkout } = await run({ getAgentTrust, event: agentEvent({ amount: { value: 1.15, currency: 'USD' } }) });
    expect(getAgentTrust.mock.calls).toEqual([[{ requestRef: REF, checkoutId: ID, amountCents: 115, runId: 'PSIM-TEST', merchantId: 'SLR-TESTONE' }]]);
    expect(Object.entries(checkout).at(-1)).toEqual(['agentRequestRef', REF]);
  });
  it('verified: the same score as without a reference, plus the block', async () => {
    const plain = (await run({ event: checkoutEvent({ checkoutId: ID }) })).score;
    const { score } = await run({ getAgentTrust: async () => TRUST });
    const { agentTrust, ...rest } = score;
    expect({ ...rest, computedMs: 0 }).toEqual({ ...plain, computedMs: 0 });
    expect(agentTrust).toEqual({ ...TRUST, ...VERSIONS, baseValue: plain.value, baseBand: plain.band });
  });
  it('the raised band reaches the ingest result, the risk event and prevention', async () => {
    const db = fakeQueryDb();
    const ing = createPaymentsIngestion({ getDb: () => db, secret: TEST_KEY, linkage: null, log: () => {}, getAgentTrust: async () => ({ ...TRUST, result: 'invalid', codes: ['replay'] }) });
    const admitCheckout = vi.fn(); ing.setPrevention({ admitCheckout });
    expect(await ing.ingest(CHECKOUT_TOPIC, agentEvent())).toMatchObject({ status: 'ingested', band: 'high' });
    const [event] = [...db.tables.get('risk_events').values()];
    expect(event.data.metadata).toEqual({ checkoutId: ID, band: 'high', weightsVersion: 'pay-weights-v0', featuresVersion: 'pay-features-v1' });
    expect(admitCheckout.mock.calls[0][0].score.band).toBe('high');
    expect(Object.keys(admitCheckout.mock.calls[0][0].raw).filter(k => k.startsWith('kya_'))).toEqual([]);
  });
  it('the model and prevention get the very objects the scorer made, with the keys of a checkout without a reference', async () => {
    const feature = async (event, getAgentTrust) => {
      const model = { version: 'm1', score: vi.fn(async () => ({ status: 'ok', value: 1, band: 'low', version: 'm1', ms: 1 })) };
      const db = fakeQueryDb();
      const ing = createPaymentsIngestion({ getDb: () => db, secret: TEST_KEY, linkage: null, log: () => {}, model, getAgentTrust });
      const inner = ing.scorer; let made;
      ing.scorer = { score: async (...a) => { made = await inner.score(...a); return made; } };
      const admitCheckout = vi.fn(); ing.setPrevention({ admitCheckout });
      await ing.ingest(CHECKOUT_TOPIC, event);
      expect(model.score.mock.calls[0][0].signal).toBe(made.signal);
      expect(admitCheckout.mock.calls[0][0].raw).toBe(made.raw);
      return { signal: structuredClone(made.signal), raw: structuredClone(made.raw) };
    };
    const bad = async () => ({ ...TRUST, result: 'invalid', hijackLevel: 3 });
    expect(JSON.stringify(await feature(agentEvent(), bad))).toBe(JSON.stringify(await feature(checkoutEvent({ checkoutId: ID }), null)));
  });
  it.each([
    ['no resolver', undefined], ['null', async () => null], ['undefined, not a promise', () => undefined], ['a synchronous throw', () => { throw new Error('SECRET'); }], ['a rejection', async () => { throw new Error('SECRET'); }],
    ['garbage', async () => ({ result: 'verified' })], ['a field that throws', async () => ({ get result() { throw new Error('SECRET'); } })], ['no answer', () => new Promise(() => {})], ['a late rejection', () => new Promise((_, no) => { setTimeout(() => no(new Error('SECRET')), 60); })]
  ])('%s: scored as unverified, agent_trust unavailable', async (_name, getAgentTrust) => {
    const { result, score, ing } = await run({ getAgentTrust, agentTrustTimeoutMs: 30 });
    expect(result).toMatchObject({ status: 'ingested', band: 'grey' });
    expect(score.inputsUnavailable).toEqual(['agent_trust']);
    expect(score.agentTrust).toEqual({ ...UNAVAILABLE_TRUST, ...VERSIONS, baseValue: score.agentTrust.baseValue, baseBand: 'low' });
    expect(score.value).toBe(score.agentTrust.baseValue + 20);
    expect(ing.stats).toMatchObject({ retried: 0, failed: 0 });
    expect(JSON.stringify(score)).not.toContain('SECRET');
  });
  it('waits 250 ms by default, no longer', async () => {
    const t0 = performance.now();
    const { score } = await run({ getAgentTrust: () => new Promise((resolve) => { setTimeout(() => resolve(TRUST), 2000).unref(); }) });
    const ms = performance.now() - t0;
    expect(score.inputsUnavailable).toEqual(['agent_trust']);
    expect(ms).toBeGreaterThanOrEqual(240);
    expect(ms).toBeLessThan(1500);
  });
  it('the scorer keeps its own inputsUnavailable list', async () => {
    const shared = Object.freeze(['ato_linkage']);
    const base = { value: 5, band: 'low', floors: [], factors: [], weightsVersion: 'w', featuresVersion: 'f', bands: { greyFrom: 30, highFrom: 60, criticalFrom: 85 }, inputsUnavailable: shared, raw: {}, signal: {} };
    expect((await run({ scorer: { score: async () => base } })).score.inputsUnavailable).toEqual(['ato_linkage', 'agent_trust']);
  });
  it('without a merchant, or in another currency than USD, the resolver is not asked', async () => {
    const getAgentTrust = vi.fn(async () => TRUST);
    const { ing } = await run({ getAgentTrust, event: checkoutEvent() });
    const e = { agentRequestRef: REF, checkoutId: ID, amount: 1, runId: 'R', merchantId: 'SLR-A', currency: 'USD' };
    for (const over of [{ merchantId: undefined }, { merchantId: '' }, { currency: 'EUR' }, { currency: undefined }]) expect(await ing._agentTrust({ ...e, ...over })).toBeNull();
    expect(getAgentTrust).not.toHaveBeenCalled();
    expect(await ing._agentTrust(e)).toEqual(TRUST);
  });
  it('the grey-zone review writes beside the block, never over it', async () => {
    const { db, score } = await run();
    expect(await new ScoreStore({ getDb: () => db }).setAgent(ID, { status: 'done' })).toBe('updated');
    const stored = db.tables.get('pay_scores').get(ID).data;
    expect(stored).toEqual({ ...score, agent: { status: 'done' } });
    expect(score).not.toHaveProperty('agent');
  });
});

describe('a resolver that hangs or fails', () => {
  const HOUR0 = Date.parse('2026-12-10T12:05:00.000Z');
  const never = () => new Promise(() => {});
  const down = async () => { throw new Error('SECRET'); };
  /** An ingestion with a clock that only `advance` moves; `answer` can be replaced between checkouts. */
  function setup(answer) {
    let now = HOUR0; let n = 0; const logs = [];
    const w = { answer, logs, db: fakeQueryDb(), advance: (ms) => { now += ms; } };
    w.resolver = vi.fn((q) => w.answer(q));
    w.ing = createPaymentsIngestion({ getDb: () => w.db, secret: TEST_KEY, log: (m) => logs.push(m), clock: () => now, getAgentTrust: w.resolver, agentTrustTimeoutMs: 20 });
    w.send = async (event) => { expect(await w.ing.ingest(CHECKOUT_TOPIC, event)).toMatchObject({ status: 'ingested' }); return w.db.tables.get('pay_scores').get(event.checkoutId).data; };
    w.agent = () => { const tag = String.fromCharCode(65 + n % 16) + String.fromCharCode(65 + Math.floor(n++ / 16)); return w.send(agentEvent({ eventId: `PCE-${n}`, checkoutId: `CHK-${tag.repeat(8)}`, agentRequestRef: `KRQ-${tag.repeat(8)}` })); };
    w.calls = () => w.resolver.mock.calls.length;
    return w;
  }
  const unavailable = (s) => s.inputsUnavailable.includes('agent_trust') && s.agentTrust.result === 'unverified';

  it.each([
    ['never answers', never, 2], ['answers too late', () => new Promise((resolve) => { setTimeout(() => resolve(TRUST), 30); }), 3]
  ])('%s: 20 agent checkouts wait at most 3 times, all are scored, and an ordinary one is scored as always', async (_name, answer, most) => {
    const w = setup(answer);
    const scores = []; const t0 = performance.now();
    for (let i = 0; i < 20; i++) scores.push(await w.agent());
    expect(performance.now() - t0).toBeLessThan(20 * 20 * 0.75);
    expect(scores.every(unavailable)).toBe(true);
    expect(w.calls()).toBeGreaterThanOrEqual(2);
    expect(w.calls()).toBeLessThanOrEqual(most);
    expect(w.ing.status()).toMatchObject({ ingested: 20, failed: 0, retried: 0, agentTrustUnavailable: 20, agentTrustTimeouts: w.calls(), agentTrustGuardOpen: true });
    const ordinary = await w.send(checkoutEvent());
    expect(ordinary).not.toHaveProperty('agentTrust');
    expect(ordinary.inputsUnavailable).toEqual([]);
    expect(w.ing.stats.agentTrustUnavailable).toBe(20);
  });
  it('never more than two calls are open, also when many checkouts come at once or the 30 s are over', async () => {
    const w = setup(never);
    await Promise.all(Array.from({ length: 6 }, () => w.agent()));
    expect(w.calls()).toBe(2);
    w.advance(3600e3);
    expect(unavailable(await w.agent())).toBe(true);
    expect(w.calls()).toBe(2);
  });
  it('an abandoned call that ends makes room for the next one', async () => {
    const ends = []; const w = setup(() => new Promise((resolve) => { ends.push(resolve); }));
    await w.agent(); await w.agent();
    expect(w.ing.status().agentTrustGuardOpen).toBe(true);
    ends[0](TRUST); await new Promise((r) => { setImmediate(r); });
    expect(w.ing.status().agentTrustGuardOpen).toBe(false);
    w.answer = async () => TRUST;
    expect((await w.agent()).agentTrust.result).toBe('verified');
  });
  it('three failures in a row stop the calls for 30 s; then one probe: a failure starts another 30 s, a good answer ends it', async () => {
    const w = setup(down);
    for (let i = 0; i < 5; i++) expect(unavailable(await w.agent())).toBe(true);
    expect(w.calls()).toBe(3);
    w.answer = async () => TRUST;
    w.advance(29999); expect(unavailable(await w.agent())).toBe(true); expect(w.calls()).toBe(3);
    w.answer = down;
    w.advance(1); expect(w.ing.status().agentTrustGuardOpen).toBe(true);   // until a good answer
    await w.agent(); expect(w.calls()).toBe(4);
    await w.agent(); w.advance(29999); await w.agent(); expect(w.calls()).toBe(4);
    let answer; w.answer = () => new Promise((resolve) => { answer = resolve; });
    w.advance(1);
    const probe = w.agent(); await vi.waitFor(() => expect(w.calls()).toBe(5), { interval: 1 });
    answer(TRUST);
    expect((await probe).agentTrust.result).toBe('verified');
    w.answer = async () => TRUST;
    expect((await w.agent()).agentTrust.result).toBe('verified');
    expect(w.ing.status()).toMatchObject({ agentTrustGuardOpen: false, agentTrustTimeouts: 0 });
    w.answer = down; const before = w.calls();
    for (let i = 0; i < 4; i++) await w.agent();
    expect(w.calls() - before).toBe(3);   // closed means a fresh count
    expect(w.logs).toEqual(['[payments] agent trust guard open: consecutive_failures', '[payments] agent trust guard closed', '[payments] agent trust guard open: consecutive_failures']);
  });
  it('while the probe is open, no second call is made', async () => {
    const w = setup(down); for (let i = 0; i < 3; i++) await w.agent();
    w.answer = never; w.advance(30000);
    await Promise.all([w.agent(), w.agent(), w.agent()]);
    expect(w.calls()).toBe(4);
  });
  it('no answer and a malformed answer are no outage: they never stop the calls, and they end a row of failures', async () => {
    const w = setup(async () => null);
    for (const answer of [async () => null, async () => ({ result: 'x' }), async () => ({ get result() { throw new Error('SECRET'); } })]) { w.answer = answer; for (let i = 0; i < 4; i++) expect(unavailable(await w.agent())).toBe(true); }
    expect(w.calls()).toBe(12);
    for (const answer of [down, down, async () => null, down, down]) { w.answer = answer; await w.agent(); }
    expect(w.calls()).toBe(17);
    expect(w.ing.status()).toMatchObject({ agentTrustGuardOpen: false, agentTrustUnavailable: 17, agentTrustTimeouts: 0 });
  });
});

describe('boot', () => {
  it('passes the resolver to the ingestion only when it was given', async () => {
    const start = async (over) => {
      setPaymentsRuntime(null);
      const createIngestion = vi.fn(() => ({ start: async () => {}, stop: async () => {}, status: () => ({ keyId: 'k' }) }));
      await startPaymentsServices({ env: { PAYMENTS_HASH_KEY: TEST_KEY, PAYMENTS_CAMPAIGNS: 'false', PAYMENTS_PREVENTION: 'false', PAYMENTS_DISPUTES: 'false' }, getDb: () => ({ count: async () => 0 }), getStreaming: async () => ({}), getStreamingBackendType: () => 'kafka', createIngestion, log: () => {}, ...over });
      setPaymentsRuntime(null);
      return createIngestion.mock.calls[0][0];
    };
    const getAgentTrust = () => null;
    expect((await start({ getAgentTrust })).getAgentTrust).toBe(getAgentTrust);
    expect(await start({})).not.toHaveProperty('getAgentTrust');
  });
});
