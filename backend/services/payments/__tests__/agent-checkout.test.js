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
