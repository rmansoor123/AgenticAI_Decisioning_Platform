// Plan P2 rulings 5, 9: pass 1 runs right after the commit marker with the deterministic band and in-memory raw values;
// grey checkouts are offered to the reviewer; the issuer merge settles pending liability. End to end through the REAL
// ingestion and executor on a fake query db (shadow registry): nothing but pay_actions / pay_holds is written by prevention.
import { describe, it, expect, vi } from 'vitest';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { createPaymentsIngestion } from '../ingestion.js';
import { createPaymentsPrevention, PaymentsPrevention, BREAKER_DEFAULTS } from '../prevention.js';
import { CHECKOUT_TOPIC, ISSUER_TOPIC, PREVENTION_MAX_QUEUE_DEPTH } from '../constants.js';
import { PAYMENTS_POLICIES } from '../policies/payments-pack.js';
import { checkoutEvent, issuerEvent, TEST_KEY } from './helpers/events.js';
import { ACTIONS_V1 } from './helpers/actions-v1.js';

const shadowRegistry = { get: (id) => PAYMENTS_POLICIES.find(p => p.policyId === id) ?? null };
const controlsOff = { isKillSwitchOn: () => false };

function pipeline({ reviewer = null, scoreBand = 'grey' } = {}) {
  const db = fakeQueryDb();
  const scorer = { weights: {}, score: async () => ({ value: 45, band: scoreBand, floors: [], factors: [{ feature: 'device_cards_h24', points: 20 }], weightsVersion: 'pay-weights-v0', featuresVersion: 'pay-features-v1', bands: { greyFrom: 30, highFrom: 60, criticalFrom: 85 }, inputsUnavailable: [], truncated: [], computedMs: 1, raw: { device_cards_h24: 6, bin_small_m15: 1, declines_card_h24: 0 }, signal: {} }) };
  const ingestion = createPaymentsIngestion({ getDb: () => db, secret: TEST_KEY, scorer, linkage: null, riskEventsEnabled: false, log: () => {} });
  const prevention = createPaymentsPrevention({ getDb: () => db, getRegistry: () => shadowRegistry, getControls: () => controlsOff, getAudit: () => null, reviewer, config: ACTIONS_V1, log: () => {} });
  ingestion.setPrevention(prevention);
  return { db, ingestion, prevention };
}
const rows = (db, t) => [...(db.tables.get(t)?.values() || [])].map(x => (typeof x.data === 'string' ? JSON.parse(x.data) : x.data));

describe('PaymentsPrevention through the real ingestion', () => {
  it('a grey checkout gets a pending 3DS would-have row and a would-have device hold; the issuer merge settles liability', async () => {
    const reviewer = { enqueue: vi.fn(), status: () => ({}), stop: vi.fn(async () => {}) };
    const { db, ingestion, prevention } = pipeline({ reviewer });
    expect((await ingestion.ingest(CHECKOUT_TOPIC, checkoutEvent())).status).toBe('ingested');
    expect(await prevention.drain({ timeoutMs: 2000 })).toBe('drained');   // I1: ingestion waited for admission only
    const acts = rows(db, 'pay_actions');
    expect(acts.map(a => [a.policyId, a.outcome, a.liability.carrier]).sort()).toEqual([['TS-PAY-3DS', 'would_have', 'pending'], ['TS-PAY-VELOCITY-HOLD', 'would_have', 'pending']]);
    expect(rows(db, 'pay_holds').map(h => [h.kind, h.outcome])).toEqual([['device', 'would_have']]);
    expect(reviewer.enqueue).toHaveBeenCalledWith({ checkoutId: 'CHK-TEST-000001', runId: 'PSIM-TEST', raw: { device_cards_h24: 6, bin_small_m15: 1, declines_card_h24: 0 } }, expect.any(Function));
    expect((await ingestion.ingest(ISSUER_TOPIC, issuerEvent())).status).toBe('ingested');
    await prevention.drain({ timeoutMs: 2000 });
    expect(rows(db, 'pay_actions').map(a => a.liability.carrier)).toEqual(['issuer', 'issuer']);
    expect(prevention.status()).toMatchObject({ checkouts: 1, issuers: 1, wouldHave: 2, liabilitySettled: 2, reviewsQueued: 1, killSwitch: false });
    // stored score and checkout rows never carry raw values or prevention state (raw stays in memory; ruling 10)
    expect(JSON.stringify(rows(db, 'pay_scores'))).not.toMatch(/"raw"|"signal"/);
    expect(JSON.stringify(rows(db, 'pay_checkouts'))).not.toMatch(/preventionState|"actions"/);
  });
  it('the issuer arriving first (stub) is priced at decision time; a stub never triggers onIssuer', async () => {
    const { db, ingestion, prevention } = pipeline();
    await ingestion.ingest(ISSUER_TOPIC, issuerEvent({ decision: 'approved', threeDS: { outcome: 'not_attempted' }, liabilityShift: false }));
    expect(prevention.status().issuers).toBe(0);
    await ingestion.ingest(CHECKOUT_TOPIC, checkoutEvent());
    await prevention.drain({ timeoutMs: 2000 });
    expect(rows(db, 'pay_actions').length).toBeGreaterThan(0);
    expect(rows(db, 'pay_actions').every(a => a.liability.carrier === 'merchant')).toBe(true);
  });
  it('duplicates and rejections never reach prevention; non-grey checkouts are never offered to the reviewer', async () => {
    const reviewer = { enqueue: vi.fn(), status: () => ({}), stop: vi.fn(async () => {}) };
    const { ingestion, prevention } = pipeline({ reviewer, scoreBand: 'high' });
    await ingestion.ingest(CHECKOUT_TOPIC, checkoutEvent());
    await ingestion.ingest(CHECKOUT_TOPIC, checkoutEvent());
    await ingestion.ingest(CHECKOUT_TOPIC, checkoutEvent({ eventId: 'PCE-TEST-000009', checkoutId: 'CHK-TEST-000009', card: { ...checkoutEvent().card, bin: '411111' } }));
    expect(prevention.status().checkouts).toBe(1);
    expect(reviewer.enqueue).not.toHaveBeenCalled();
  });
  it('stop flushes the rollup and stops the reviewer; status carries the reviewer status', async () => {
    const reviewer = { enqueue: vi.fn(), status: () => ({ enabled: true, done: 0 }), stop: vi.fn(async () => {}) };
    const executor = { decide: vi.fn(async () => []), settleLiability: vi.fn(async () => 0), status: () => ({ decided: 0 }), killSwitchOn: () => true, flushRollup: vi.fn() };
    const p = new PaymentsPrevention({ executor, checkouts: {}, scores: {}, reviewer, log: () => {} });
    p.start();
    await p.stop({ timeoutMs: 10 });
    expect(executor.flushRollup).toHaveBeenCalled();
    expect(reviewer.stop).toHaveBeenCalledWith({ timeoutMs: 10 });
    expect(p.status()).toMatchObject({ killSwitch: true, review: { enabled: true, done: 0 } });
  });
});

describe('pass-1 hardening (amendments A13, A20, A21)', () => {
  const grey = { value: 45, band: 'grey', weightsVersion: 'pay-weights-v0' };
  const checkoutRow = (over = {}) => ({ checkoutId: 'CHK-TEST-000001', eventId: 'PCE-TEST-000001', ts: '2026-12-10T12:00:00.000Z', amount: 49.99, deviceKey: 'dvk_' + 'a'.repeat(32), runId: 'PSIM-TEST', simulated: true, issuer: null, ...over });
  const raw = { device_cards_h24: 6, bin_small_m15: 1, declines_card_h24: 0 };
  const mkPrevention = (db, over = {}) => createPaymentsPrevention({ getDb: () => db, getRegistry: () => shadowRegistry, getControls: () => controlsOff, getAudit: () => null, config: ACTIONS_V1, log: () => {}, ...over });

  it('A13: pass 1 that lands after the issuer merge settles its own pending rows from the latest stored checkout', async () => {
    const db = fakeQueryDb();
    const p = mkPrevention(db);
    // the issuer merged while pass 1 was still running: the stored row has the issuer, the in-memory one does not
    const issuer = { eventId: 'PIE-TEST-000001', ts: '2026-12-10T12:00:02.000Z', decision: 'approved', responseCode: '00', threeDS: 'frictionless', liabilityShift: true };
    await p.checkouts.put(checkoutRow({ issuer }));
    const records = await p.onCheckout({ checkout: checkoutRow(), score: grey, raw });
    expect(records.length).toBe(2);
    expect(records.every(r => r.liability.carrier === 'pending')).toBe(true);   // priced at decision time
    expect(rows(db, 'pay_actions').map(a => [a.liability.carrier, a.liability.issuerEventId])).toEqual([['issuer', 'PIE-TEST-000001'], ['issuer', 'PIE-TEST-000001']]);
    expect(p.status().liabilitySettled).toBe(2);
  });
  it('A13: no stored issuer yet -> the rows stay pending (no settle without an issuer result)', async () => {
    const db = fakeQueryDb();
    const p = mkPrevention(db);
    await p.checkouts.put(checkoutRow());
    await p.onCheckout({ checkout: checkoutRow(), score: grey, raw });
    expect(rows(db, 'pay_actions').map(a => a.liability.carrier)).toEqual(['pending', 'pending']);
    expect(p.status().liabilitySettled).toBe(0);
  });
  it('A20: the executor always receives a canonical UTC ISO ts (Z suffix, milliseconds) for every decision', async () => {
    const executor = { decide: vi.fn(async () => []), settleLiability: vi.fn(async () => 0), status: () => ({}), killSwitchOn: () => false, flushRollup: vi.fn() };
    const p = new PaymentsPrevention({ executor, checkouts: { get: vi.fn(async () => null) }, scores: {}, log: () => {} });
    await p.onCheckout({ checkout: checkoutRow({ ts: '2026-12-10T12:00:00Z' }), score: grey, raw });
    await p.onCheckout({ checkout: checkoutRow({ ts: '2026-12-10T12:00:00.5Z' }), score: grey, raw });
    await p.onCheckout({ checkout: checkoutRow({ ts: '2026-02-31T12:00:00.000Z' }), score: grey, raw });   // impossible date
    await p.onCheckout({ checkout: checkoutRow({ ts: 42 }), score: grey, raw });           // not a string
    expect(executor.decide.mock.calls.map(c => c[0].checkout.ts)).toEqual(['2026-12-10T12:00:00.000Z', '2026-12-10T12:00:00.500Z', null, null]);
  });
  it('A20: end to end a non-canonical instant is stored canonical on pay_actions and pay_holds', async () => {
    const db = fakeQueryDb();
    const p = mkPrevention(db);
    await p.onCheckout({ checkout: checkoutRow({ ts: '2026-12-10T12:00:00Z' }), score: grey, raw });
    expect(rows(db, 'pay_actions').map(a => a.ts)).toEqual(['2026-12-10T12:00:00.000Z', '2026-12-10T12:00:00.000Z']);
    expect(rows(db, 'pay_holds').map(h => h.heldAt)).toEqual(['2026-12-10T12:00:00.000Z']);
  });
  it('A21: a decide_timeout is state unknown: pass 1 is never retried and no settle follows', async () => {
    const db = fakeQueryDb();
    const hung = { ...db, getById: (t, pk, id) => (t === 'pay_actions' ? new Promise(() => {}) : db.getById(t, pk, id)) };
    const logs = [];
    const p = createPaymentsPrevention({ getDb: () => hung, getRegistry: () => shadowRegistry, getControls: () => controlsOff, config: ACTIONS_V1, log: (m) => logs.push(m) });
    p.executor.timeoutMs = 20;
    const decide = vi.spyOn(p.executor, 'decide');
    const settle = vi.spyOn(p.executor, 'settleLiability');
    expect(await p.onCheckout({ checkout: checkoutRow(), score: grey, raw })).toEqual([]);
    expect(decide).toHaveBeenCalledTimes(1);
    expect(settle).not.toHaveBeenCalled();
    expect(p.status()).toMatchObject({ failed: 1, lastFailureCode: 'decide_timeout', checkouts: 1 });
    expect(logs).toContain('[payments] prevention failed for CHK-TEST-000001: decide_timeout');
  });
});

describe('circuit breaker: P1 ingestion never degrades because of prevention (review I1)', () => {
  const grey = { value: 45, band: 'grey', weightsVersion: 'pay-weights-v0' };
  const breaker = { slowMs: 30, failuresToOpen: 3, cooldownMs: 30000, maxQueueDepth: 50 };
  // An executor whose decide hangs (or answers fast once `healthy`), with a real in-flight depth like the serial queue's.
  function stubExecutor() {
    const ex = { healthy: false, depth: 0, failed: 0 };
    ex.decide = vi.fn((_args, hooks) => {
      hooks?.onStart?.();   // like the real queue's item start (the stub runs every item at once)
      if (ex.healthy) return Promise.resolve([]);
      ex.depth++;
      return new Promise(() => {});
    });
    ex.settleLiability = vi.fn(async () => 0);
    ex.status = () => ({ queueDepth: ex.depth, failed: ex.failed });
    ex.killSwitchOn = () => false;
    ex.flushRollup = vi.fn();
    return ex;
  }
  const mkStub = (over = {}) => {
    const clock = { now: Date.parse('2026-12-10T12:00:00.000Z') };
    const executor = stubExecutor();
    const reviewer = { enqueue: vi.fn(), status: () => ({}), stop: vi.fn(async () => {}) };
    const logs = [];
    const p = new PaymentsPrevention({ executor, checkouts: { get: vi.fn(async () => null) }, scores: {}, reviewer, clock: () => clock.now, log: (m) => logs.push(m), breaker, ...over });
    return { p, executor, reviewer, clock, logs };
  };
  const co = (i) => ({ checkoutId: `CHK-TEST-${String(i).padStart(6, '0')}`, ts: '2026-12-10T12:00:00.000Z', amount: 20, runId: 'PSIM-TEST', simulated: true, issuer: null });

  it('after K consecutive slow pass-1 steps the breaker opens: ingests never wait on prevention, nothing more is queued', async () => {
    const db = fakeQueryDb();
    const { p, executor } = mkStub();
    const ing = createPaymentsIngestion({ getDb: () => db, secret: TEST_KEY, linkage: null, riskEventsEnabled: false, log: () => {}, preventionTimeoutMs: 50 });
    ing.setPrevention(p);
    for (let i = 1; i <= 3; i++) expect((await ing.ingest(CHECKOUT_TOPIC, checkoutEvent({ eventId: `PCE-TEST-00000${i}`, checkoutId: `CHK-TEST-00000${i}` }))).status).toBe('ingested');
    await new Promise(r => setTimeout(r, 60));   // the three hung steps pass slowMs (30 ms) of their own run
    expect(p.status()).toMatchObject({ breakerState: 'open', breakerTrips: 1, consecutiveFailures: 3 });
    const t0 = performance.now();
    for (let i = 4; i <= 13; i++) expect((await ing.ingest(CHECKOUT_TOPIC, checkoutEvent({ eventId: `PCE-TEST-0000${String(i).padStart(2, '0')}`, checkoutId: `CHK-TEST-0000${String(i).padStart(2, '0')}` }))).status).toBe('ingested');
    expect(performance.now() - t0).toBeLessThan(250);   // 10 waited steps would cost >= 500 ms
    expect(executor.decide).toHaveBeenCalledTimes(3);
    expect(executor.depth).toBe(3);                       // the queue stops growing while open
    expect(p.status()).toMatchObject({ checkouts: 13, skippedBreaker: 10, skippedQueueFull: 0 });
    expect(ing.status()).toMatchObject({ preventionTimeouts: 0, ingested: 13 });   // admission only: no hook wait at all
  });
  it('a full executor queue skips pass 1 at once (no decide, no review enqueue), counted by code only', async () => {
    const { p, executor, reviewer } = mkStub();
    executor.depth = 50;
    expect(await p.onCheckout({ checkout: co(1), score: grey, raw: {} })).toEqual([]);
    expect(executor.decide).not.toHaveBeenCalled();
    expect(reviewer.enqueue).not.toHaveBeenCalled();
    expect(await p.onIssuer({ ...co(1), issuer: { eventId: 'PIE-TEST-000001' } })).toBe(0);
    expect(executor.settleLiability).not.toHaveBeenCalled();
    executor.depth = 49;
    executor.healthy = true;
    await p.onCheckout({ checkout: co(2), score: grey, raw: {} });
    expect(executor.decide).toHaveBeenCalledTimes(1);
    expect(p.status()).toMatchObject({ skippedQueueFull: 1, issuersSkipped: 1, breakerState: 'closed' });
    expect(JSON.stringify(p.status())).not.toMatch(/CHK-|PIE-/);
  });
  it('opens once per trip (one log line), half-opens after the cool-down with ONE probe, and closes again after recovery', async () => {
    const { p, executor, clock, logs } = mkStub();
    for (let i = 1; i <= 3; i++) { p.onCheckout({ checkout: co(i), score: grey, raw: {} }); await new Promise(r => setTimeout(r, 40)); }
    expect(p.status().breakerState).toBe('open');
    await p.onCheckout({ checkout: co(4), score: grey, raw: {} });
    expect(logs.filter(l => l.startsWith('[payments] prevention breaker open'))).toEqual(['[payments] prevention breaker open: consecutive_failures']);
    // still cooling down
    clock.now += 29000;
    await p.onCheckout({ checkout: co(5), score: grey, raw: {} });
    expect(executor.decide).toHaveBeenCalledTimes(3);
    // cool-down over, still unhealthy: one probe, others skipped while it runs; it fails -> open again
    clock.now += 1000;
    p.onCheckout({ checkout: co(6), score: grey, raw: {} });
    await p.onCheckout({ checkout: co(7), score: grey, raw: {} });
    expect(executor.decide).toHaveBeenCalledTimes(4);
    expect(p.status().breakerState).toBe('half_open');
    await new Promise(r => setTimeout(r, 40));
    expect(p.status()).toMatchObject({ breakerState: 'open', breakerTrips: 2 });
    // recovered: the next probe succeeds and closes the breaker; traffic flows again
    clock.now += 30000;
    executor.healthy = true;
    await p.onCheckout({ checkout: co(8), score: grey, raw: {} });
    expect(p.status()).toMatchObject({ breakerState: 'closed', consecutiveFailures: 0 });
    await p.onCheckout({ checkout: co(9), score: grey, raw: {} });
    expect(executor.decide).toHaveBeenCalledTimes(6);
    expect(logs).toContain('[payments] prevention breaker closed');
    expect(p.status().skippedBreaker).toBe(3);   // co(4), co(5), co(7)
  });
  it('executor failures during a step count as failures; a success resets the count', async () => {
    const { p, executor } = mkStub();
    executor.healthy = true;
    executor.decide.mockImplementation(async () => { executor.failed++; return []; });
    await p.onCheckout({ checkout: co(1), score: grey, raw: {} });
    await p.onCheckout({ checkout: co(2), score: grey, raw: {} });
    expect(p.status().consecutiveFailures).toBe(2);
    executor.decide.mockImplementation(async () => []);
    await p.onCheckout({ checkout: co(3), score: grey, raw: {} });
    expect(p.status()).toMatchObject({ consecutiveFailures: 0, breakerState: 'closed' });
  });
});

describe('stop drains the executor queue before the final rollup flush (review M2)', () => {
  it('order: reviewer stop, executor drain (bounded), flush', async () => {
    const order = [];
    const reviewer = { enqueue: vi.fn(), status: () => ({}), stop: vi.fn(async () => { order.push('reviewer'); }) };
    const executor = { decide: vi.fn(async () => []), settleLiability: vi.fn(async () => 0), status: () => ({ queueDepth: 0 }), killSwitchOn: () => false, flushRollup: vi.fn(() => order.push('flush')), drain: vi.fn(async () => { order.push('drain'); return 'drained'; }) };
    const p = new PaymentsPrevention({ executor, checkouts: {}, scores: {}, reviewer, log: () => {} });
    await p.stop({ timeoutMs: 25 });
    expect(order).toEqual(['reviewer', 'drain', 'flush']);
    expect(executor.drain).toHaveBeenCalledWith({ timeoutMs: 25 });
  });
  it('a decision still queued at stop lands in the final rollup (real executor, slow db)', async () => {
    const db = fakeQueryDb({ slow: true });
    const events = [];
    const p = createPaymentsPrevention({ getDb: () => db, getRegistry: () => shadowRegistry, getControls: () => controlsOff, getAudit: () => ({ record: (e) => { events.push(e); } }), config: ACTIONS_V1, log: () => {} });
    const pending = p.onCheckout({ checkout: { checkoutId: 'CHK-TEST-000001', ts: '2026-12-10T12:00:00.000Z', amount: 49.99, deviceKey: 'dvk_' + 'a'.repeat(32), runId: 'PSIM-TEST', simulated: true, issuer: null }, score: { value: 45, band: 'grey' }, raw: { device_cards_h24: 6, bin_small_m15: 1, declines_card_h24: 0 } });
    await p.stop({ timeoutMs: 2000 });
    expect(events.map(e => [e.type, e.summary.total])).toEqual([['payments.would_have_rollup', 2]]);
    await pending;
  });
  it('a hung queue does not hang stop (bounded by timeoutMs)', async () => {
    const db = fakeQueryDb();
    const hung = { ...db, getById: () => new Promise(() => {}) };
    const p = createPaymentsPrevention({ getDb: () => hung, getRegistry: () => shadowRegistry, getControls: () => controlsOff, config: ACTIONS_V1, log: () => {} });
    p.onCheckout({ checkout: { checkoutId: 'CHK-TEST-000001', ts: '2026-12-10T12:00:00.000Z', amount: 20, runId: 'PSIM-TEST', simulated: true, issuer: null }, score: { value: 45, band: 'grey' }, raw: {} });
    const t0 = performance.now();
    await p.stop({ timeoutMs: 30 });
    expect(performance.now() - t0).toBeLessThan(1000);
  });
});

describe('a redelivered issuer re-drives the idempotent settle (review M1)', () => {
  it('the merged issuer committed without its settle: the duplicate delivery settles the pending rows', async () => {
    const { db, ingestion, prevention } = pipeline();
    await ingestion.ingest(CHECKOUT_TOPIC, checkoutEvent());
    await prevention.drain({ timeoutMs: 2000 });
    expect(rows(db, 'pay_actions').map(a => a.liability.carrier)).toEqual(['pending', 'pending']);
    // the crash window: the issuer merge committed, onIssuer never ran
    const stored = await ingestion.stores.checkouts.get('CHK-TEST-000001');
    await ingestion.stores.checkouts.put({ ...stored, issuer: { eventId: 'PIE-TEST-000001', ts: '2026-12-10T12:00:02.000Z', decision: 'approved', responseCode: '00', threeDS: 'frictionless', liabilityShift: true } });
    expect((await ingestion.ingest(ISSUER_TOPIC, issuerEvent())).status).toBe('duplicate');
    await prevention.drain({ timeoutMs: 2000 });
    expect(rows(db, 'pay_actions').map(a => a.liability.carrier)).toEqual(['issuer', 'issuer']);
    expect(prevention.status().liabilitySettled).toBe(2);
    // a second redelivery settles nothing more (idempotent)
    expect((await ingestion.ingest(ISSUER_TOPIC, issuerEvent())).status).toBe('duplicate');
    await prevention.drain({ timeoutMs: 2000 });
    expect(prevention.status().liabilitySettled).toBe(2);
  });
  it('a duplicate issuer for a stub (no committed checkout) never reaches prevention', async () => {
    const { ingestion, prevention } = pipeline();
    await ingestion.ingest(ISSUER_TOPIC, issuerEvent());
    expect((await ingestion.ingest(ISSUER_TOPIC, issuerEvent())).status).toBe('duplicate');
    expect(prevention.status().issuers).toBe(0);
  });
});

describe('final fix I1: ingestion waits only for admission; the executor FIFO keeps order', () => {
  const highScorer = { weights: {}, score: async () => ({ value: 70, band: 'high', floors: [], factors: [], weightsVersion: 'pay-weights-v0', featuresVersion: 'pay-features-v1', bands: { greyFrom: 30, highFrom: 60, criticalFrom: 85 }, inputsUnavailable: [], truncated: [], computedMs: 1, raw: { device_cards_h24: 1, bin_small_m15: 0, declines_card_h24: 0 }, signal: {} }) };
  // every pay_actions insert takes `ms` (one action per high checkout under pay-actions-v1: manual review), recorded in order
  function slowWorld({ ms, breaker } = {}) {
    const base = fakeQueryDb();
    const order = [];
    const delay = { ms };
    const db = { ...base, insert: async (t, pk, id, data) => { if (t === 'pay_actions') { await new Promise(r => setTimeout(r, delay.ms)); order.push(data.checkoutId); } return base.insert(t, pk, id, data); } };
    const ingestion = createPaymentsIngestion({ getDb: () => db, secret: TEST_KEY, scorer: highScorer, linkage: null, riskEventsEnabled: false, log: () => {} });
    const prevention = createPaymentsPrevention({ getDb: () => db, getRegistry: () => shadowRegistry, getControls: () => controlsOff, getAudit: () => null, config: ACTIONS_V1, log: () => {}, ...(breaker ? { breaker } : {}) });
    ingestion.setPrevention(prevention);
    return { db: base, ingestion, prevention, order, delay };
  }
  const ev = (i) => checkoutEvent({ eventId: `PCE-TEST-${String(i).padStart(6, '0')}`, checkoutId: `CHK-TEST-${String(i).padStart(6, '0')}` });

  it('N checkouts against 500 ms steps ingest in << N x 500 ms; each gets exactly one pass-1 record, in ingest order; status shows p50/p95', async () => {
    const N = 6;
    const { db, ingestion, prevention, order } = slowWorld({ ms: 500 });
    const t0 = performance.now();
    for (let i = 1; i <= N; i++) expect((await ingestion.ingest(CHECKOUT_TOPIC, ev(i))).status).toBe('ingested');
    const took = performance.now() - t0;
    expect(took).toBeLessThan(500);                        // N x 500 = 3000 ms if ingestion waited for the steps
    expect(prevention.status().queueDepth).toBeGreaterThan(0);   // the steps are still queued behind each other
    expect(await prevention.drain({ timeoutMs: 8000 })).toBe('drained');
    const expected = Array.from({ length: N }, (_, i) => `CHK-TEST-${String(i + 1).padStart(6, '0')}`);
    expect(order).toEqual(expected);                       // the FIFO ran them in ingest order
    const acts = rows(db, 'pay_actions');
    expect(acts.map(a => a.checkoutId).sort()).toEqual(expected);   // exactly one record per checkout
    expect(acts.every(a => a.policyId === 'TS-PAY-REVIEW' && a.outcome === 'would_have')).toBe(true);
    const st = prevention.status();
    expect(st).toMatchObject({ checkouts: N, decided: N, skippedBreaker: 0, skippedQueueFull: 0, breakerTrips: 0, inFlight: 0, queueDepth: 0 });
    expect(st.stepLatencyMs.samples).toBe(N);
    expect(st.stepLatencyMs.p50).toBeGreaterThanOrEqual(450);   // a step's own run, never its wait in the queue
    expect(st.stepLatencyMs.p95).toBeLessThan(1500);
    expect(ingestion.status()).toMatchObject({ preventionTimeouts: 0, preventionFailed: 0 });
  }, 15000);

  it('slowness is judged on the queued step\'s own run: a deep queue of fast steps never trips; sustained slow steps do', async () => {
    const breaker = { slowMs: 100, failuresToOpen: 3, cooldownMs: 30000, maxQueueDepth: 50 };
    const { ingestion, prevention, delay } = slowWorld({ ms: 30, breaker });
    for (let i = 1; i <= 10; i++) await ingestion.ingest(CHECKOUT_TOPIC, ev(i));   // the 10th waits ~270 ms in the queue
    await prevention.drain({ timeoutMs: 5000 });
    expect(prevention.status()).toMatchObject({ breakerState: 'closed', breakerTrips: 0, consecutiveFailures: 0, decided: 10 });
    delay.ms = 150;
    for (let i = 11; i <= 13; i++) await ingestion.ingest(CHECKOUT_TOPIC, ev(i));
    await prevention.drain({ timeoutMs: 5000 });
    expect(prevention.status()).toMatchObject({ breakerState: 'open', breakerTrips: 1 });
    await ingestion.ingest(CHECKOUT_TOPIC, ev(14));
    expect(prevention.status()).toMatchObject({ skippedBreaker: 1, checkouts: 14 });
  }, 15000);

  it('stop: a pass still queued at stop lands, its review enqueue precedes the reviewer stop, then drain and flush', async () => {
    const order = [];
    const reviewer = { enqueue: vi.fn(() => order.push('enqueue')), status: () => ({}), stop: vi.fn(async () => { order.push('reviewer_stop'); }) };
    const base = fakeQueryDb();
    const db = { ...base, insert: async (...a) => { await new Promise(r => setTimeout(r, 40)); return base.insert(...a); } };
    const p = createPaymentsPrevention({ getDb: () => db, getRegistry: () => shadowRegistry, getControls: () => controlsOff, getAudit: () => ({ record: () => { order.push('flush'); } }), reviewer, config: ACTIONS_V1, log: () => {} });
    const a = p.admitCheckout({ checkout: { checkoutId: 'CHK-TEST-000001', ts: '2026-12-10T12:00:00.000Z', amount: 20, runId: 'PSIM-TEST', simulated: true, issuer: null }, score: { value: 45, band: 'grey' }, raw: {} });
    expect(a.admitted).toBe(true);
    expect(order).toEqual([]);
    await p.stop({ timeoutMs: 2000 });
    expect(order).toEqual(['enqueue', 'reviewer_stop', 'flush']);
    expect(rows(base, 'pay_actions')).toHaveLength(1);
    expect(p.status().inFlight).toBe(0);
  });
});

describe('final fix M6: bounded settle sweep of liability left pending', () => {
  const CLOCK = Date.parse('2026-12-10T13:00:00.000Z');
  const issuer = { eventId: 'PIE-TEST-000001', ts: '2026-12-10T12:00:02.000Z', decision: 'approved', responseCode: '00', threeDS: 'frictionless', liabilityShift: true };
  const row = (i, over = {}) => ({ checkoutId: `CHK-TEST-${String(i).padStart(6, '0')}`, eventId: `PCE-TEST-${String(i).padStart(6, '0')}`, ts: '2026-12-10T12:00:00.000Z', amount: 20, runId: 'PSIM-TEST', simulated: true, issuer: null, ...over });
  const grey = { value: 45, band: 'grey', weightsVersion: 'pay-weights-v0' };
  const mk = (over = {}) => { const db = fakeQueryDb(); return { db, p: createPaymentsPrevention({ getDb: () => db, getRegistry: () => shadowRegistry, getControls: () => controlsOff, config: ACTIONS_V1, clock: () => CLOCK, log: () => {}, ...over }) }; };

  it('settles pending rows whose stored checkout now has an issuer result; rows still awaiting the issuer stay pending', async () => {
    const { db, p } = mk();
    for (const i of [1, 2]) { await p.checkouts.put(row(i)); await p.onCheckout({ checkout: row(i), score: grey, raw: {} }); }
    expect(rows(db, 'pay_actions').map(a => a.liability.carrier)).toEqual(['pending', 'pending']);
    await p.checkouts.put(row(1, { issuer }));   // the issuer merged, but its settle was skipped (breaker)
    expect(await p.sweepPending()).toBe(1);
    const byId = Object.fromEntries(rows(db, 'pay_actions').map(a => [a.checkoutId, a.liability.carrier]));
    expect(byId).toEqual({ 'CHK-TEST-000001': 'issuer', 'CHK-TEST-000002': 'pending' });
    expect(p.status()).toMatchObject({ sweeps: 1, settleSwept: 1, sweepSkipped: 0, sweepFailed: 0, liabilitySettled: 1 });
    expect(await p.sweepPending()).toBe(0);   // idempotent: nothing pending with an issuer any more
  });
  it('is bounded: only the window (event time) and at most maxCheckouts per sweep; the read bounds ts', async () => {
    const { db, p } = mk({ sweep: { windowMs: 3600000, scan: 100, maxCheckouts: 2 } });
    for (const i of [1, 2, 3]) { await p.checkouts.put(row(i, { issuer })); }
    for (const i of [1, 2, 3]) await p.executor.decide({ checkout: { ...row(i) }, score: grey, band: 'grey', raw: {} });
    await p.checkouts.put(row(4, { issuer, ts: '2026-12-09T12:00:00.000Z' }));   // outside the 1 h window
    await p.executor.decide({ checkout: row(4, { ts: '2026-12-09T12:00:00.000Z' }), score: grey, band: 'grey', raw: {} });
    expect(await p.sweepPending()).toBe(2);
    expect(await p.sweepPending()).toBe(1);
    expect(await p.sweepPending()).toBe(0);
    expect(rows(db, 'pay_actions').find(a => a.checkoutId === 'CHK-TEST-000004').liability.carrier).toBe('pending');
    const q = db.calls.filter(c => c.op === 'query' && c.table === 'pay_actions' && !/checkoutId/.test(c.where));   // the settle's own exhaustive per-checkout read aside
    expect(q.length).toBe(3);
    expect(q.every(c => c.where === "data->>'ts' >= ?" && c.params[0] === '2026-12-10T12:00:00.000Z' && c.limit === 101)).toBe(true);
  });
  it('goes through the breaker admission: an open breaker skips the sweep (counted); a failing read is counted, never thrown', async () => {
    const { p } = mk();
    await p.checkouts.put(row(1, { issuer }));
    await p.executor.decide({ checkout: row(1), score: grey, band: 'grey', raw: {} });
    p.breaker = { state: 'open', openUntil: CLOCK + 1000, probing: false, consecutive: 3 };
    expect(await p.sweepPending()).toBe(0);
    expect(p.status()).toMatchObject({ sweepSkipped: 1, settleSwept: 0 });
    p.actions = { listWindow: async () => { throw Object.assign(new Error('x CHK-'), { code: 'ECONNRESET' }); } };
    p.breaker = { state: 'closed', openUntil: 0, probing: false, consecutive: 0 };
    expect(await p.sweepPending()).toBe(0);
    expect(p.status()).toMatchObject({ sweepFailed: 1 });
  });
  it('runs on the prevention timer and never after stop', async () => {
    vi.useFakeTimers();
    try {
      const { p } = mk();
      const spy = vi.spyOn(p, 'sweepPending');
      p.start();
      vi.advanceTimersByTime(60000);
      expect(spy).toHaveBeenCalledTimes(1);
      clearInterval(p.timer); p.timer = null;
      p.stopped = true;
      expect(await p.sweepPending()).toBe(0);
      expect(p.status().sweeps).toBe(1);
    } finally { vi.useRealTimers(); }
  });
});

describe('controller ruling: queue-full bound 5,000 (a backlog burst is queued, not skipped)', () => {
  const highScorer = { weights: {}, score: async () => ({ value: 70, band: 'high', floors: [], factors: [], weightsVersion: 'pay-weights-v0', featuresVersion: 'pay-features-v1', bands: { greyFrom: 30, highFrom: 60, criticalFrom: 85 }, inputsUnavailable: [], truncated: [], computedMs: 1, raw: { device_cards_h24: 1, bin_small_m15: 0, declines_card_h24: 0 }, signal: {} }) };
  const id = (i) => `CHK-TEST-${String(i).padStart(6, '0')}`;

  it('the default bound is 5,000 queued steps', () => {
    expect(PREVENTION_MAX_QUEUE_DEPTH).toBe(5000);
    expect(BREAKER_DEFAULTS.maxQueueDepth).toBe(5000);
  });
  it('a burst of 1,000 checkouts with fast steps: no queue_full skip; exactly one pass-1 record each, in ingest order', async () => {
    const base = fakeQueryDb({ recordCalls: false });
    const order = [];
    const db = { ...base, insert: async (t, pk, rid, data) => { if (t === 'pay_actions') order.push(data.checkoutId); return base.insert(t, pk, rid, data); } };
    const ingestion = createPaymentsIngestion({ getDb: () => db, secret: TEST_KEY, scorer: highScorer, linkage: null, riskEventsEnabled: false, log: () => {} });
    const prevention = createPaymentsPrevention({ getDb: () => db, getRegistry: () => shadowRegistry, getControls: () => controlsOff, getAudit: () => null, config: ACTIONS_V1, log: () => {} });
    ingestion.setPrevention(prevention);
    const N = 1000;
    let maxDepth = 0;
    for (let i = 1; i <= N; i++) {
      expect((await ingestion.ingest(CHECKOUT_TOPIC, checkoutEvent({ eventId: `PCE-TEST-${String(i).padStart(6, '0')}`, checkoutId: id(i) }))).status).toBe('ingested');
      maxDepth = Math.max(maxDepth, prevention.status().queueDepth);
    }
    expect(await prevention.drain({ timeoutMs: 30000 })).toBe('drained');
    const expected = Array.from({ length: N }, (_, i) => id(i + 1));
    expect(order).toEqual(expected);
    expect(rows(base, 'pay_actions').map(a => a.checkoutId).sort()).toEqual(expected);
    expect(prevention.status()).toMatchObject({ checkouts: N, decided: N, skippedQueueFull: 0, skippedBreaker: 0, breakerTrips: 0, queueDepth: 0, inFlight: 0 });
    expect(maxDepth).toBeGreaterThan(0);   // the burst really queued behind the FIFO
  }, 60000);
  it('a burst beyond the bound skips the excess at once and counts it; the admitted steps still all land', async () => {
    const base = fakeQueryDb({ recordCalls: false });
    let open;
    const gate = new Promise((r) => { open = r; });
    const db = { ...base, getById: async (...a) => { await gate; return base.getById(...a); } };   // every step waits until released
    const p = createPaymentsPrevention({ getDb: () => db, getRegistry: () => shadowRegistry, getControls: () => controlsOff, getAudit: () => null, config: ACTIONS_V1, log: () => {} });
    p.executor.timeoutMs = 600000;
    const extra = 7;
    const results = [];
    for (let i = 1; i <= PREVENTION_MAX_QUEUE_DEPTH + extra; i++) results.push(p.admitCheckout({ checkout: { checkoutId: id(i), ts: '2026-12-10T12:00:00.000Z', amount: 20, runId: 'PSIM-TEST', simulated: true, issuer: null }, score: { value: 70, band: 'high' }, raw: {} }));
    expect(results.filter(r => r.admitted)).toHaveLength(PREVENTION_MAX_QUEUE_DEPTH);
    expect(results.filter(r => !r.admitted).every(r => r.skip === 'queue_full')).toBe(true);
    expect(p.status()).toMatchObject({ skippedQueueFull: extra, checkouts: PREVENTION_MAX_QUEUE_DEPTH + extra, queueDepth: PREVENTION_MAX_QUEUE_DEPTH });
    open();
    expect(await p.drain({ timeoutMs: 60000 })).toBe('drained');
    expect(base.tables.get('pay_actions').size).toBe(PREVENTION_MAX_QUEUE_DEPTH);
  }, 120000);
});
