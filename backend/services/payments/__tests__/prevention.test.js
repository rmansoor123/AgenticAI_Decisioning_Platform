// Plan P2 rulings 5, 9: pass 1 runs right after the commit marker with the deterministic band and in-memory raw values;
// grey checkouts are offered to the reviewer; the issuer merge settles pending liability. End to end through the REAL
// ingestion and executor on a fake query db (shadow registry): nothing but pay_actions / pay_holds is written by prevention.
import { describe, it, expect, vi } from 'vitest';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { createPaymentsIngestion } from '../ingestion.js';
import { createPaymentsPrevention, PaymentsPrevention } from '../prevention.js';
import { CHECKOUT_TOPIC, ISSUER_TOPIC } from '../constants.js';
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
    const acts = rows(db, 'pay_actions');
    expect(acts.map(a => [a.policyId, a.outcome, a.liability.carrier]).sort()).toEqual([['TS-PAY-3DS', 'would_have', 'pending'], ['TS-PAY-VELOCITY-HOLD', 'would_have', 'pending']]);
    expect(rows(db, 'pay_holds').map(h => [h.kind, h.outcome])).toEqual([['device', 'would_have']]);
    expect(reviewer.enqueue).toHaveBeenCalledWith({ checkoutId: 'CHK-TEST-000001', runId: 'PSIM-TEST', raw: { device_cards_h24: 6, bin_small_m15: 1, declines_card_h24: 0 } }, expect.any(Function));
    expect((await ingestion.ingest(ISSUER_TOPIC, issuerEvent())).status).toBe('ingested');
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
