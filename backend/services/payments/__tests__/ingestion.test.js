// Rulings 3, 6, 11: validation (PAN guard first), commit marker last, order-independent issuer merge, idempotency,
// keyed device / IP only, no raw identity anywhere in storage or logs, retry once then failed, fail-open linkage.
import { describe, it, expect, vi } from 'vitest';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { createPaymentsIngestion, PaymentsIngestion } from '../ingestion.js';
import { CHECKOUT_TOPIC, ISSUER_TOPIC, DISPUTES_TOPIC } from '../constants.js';
import { checkoutEvent, issuerEvent, TEST_KEY, hasher } from './helpers/events.js';
import { withCheckDigit } from '../../../agents/core/payment-risk/__tests__/helpers/luhn.js';

const setup = (over = {}) => {
  const db = fakeQueryDb();
  const logs = [];
  const ing = createPaymentsIngestion({ getDb: () => db, secret: TEST_KEY, linkage: null, log: (m) => logs.push(m), clock: () => Date.parse('2026-12-10T12:05:00.000Z'), ...over });
  return { db, ing, logs };
};
const all = (db) => JSON.stringify([...db.tables.entries()].map(([t, m]) => [t, [...m.values()].map(r => r.data)]));
const nest = (depth) => { let v = { leaf: 'x' }; for (let i = 0; i < depth; i++) v = { n: v }; return v; };

describe('checkout ingestion', () => {
  it('ingests: card, score and the checkout row LAST; keyed device and IP; no raw identity stored', async () => {
    const { db, ing } = setup();
    const r = await ing.ingest(CHECKOUT_TOPIC, checkoutEvent());
    expect(r).toMatchObject({ status: 'ingested', checkoutId: 'CHK-TEST-000001' });
    const inserts = db.calls.filter(c => c.op === 'insert').map(c => c.table);
    expect(inserts).toEqual(['pay_cards', 'pay_scores', 'pay_checkouts']);
    const row = [...db.tables.get('pay_checkouts').values()][0].data;
    expect(row).toMatchObject({ buyerId: 'BYR-ABCDEFGHIJ', cardBrand: 'visa', cardType: 'credit', cardCountry: 'US', deviceKey: hasher.hash('device', 'dfp_' + 'k'.repeat(24)), ipKey: hasher.hash('ip', '100.72.0.10'), issuer: null, amount: 49.99 });
    const dump = all(db);
    expect(dump).not.toContain('100.72.0.10');
    expect(dump).not.toContain('dfp_');
    const score = [...db.tables.get('pay_scores').values()][0].data;
    expect(score.raw).toBeUndefined();
    expect(score.signal).toBeUndefined();
    expect(score).toMatchObject({ checkoutId: 'CHK-TEST-000001', weightsVersion: expect.stringMatching(/^pay-weights-v/), featuresVersion: 'pay-features-v1' });
    expect(ing.status()).toMatchObject({ ingested: 1, received: 1, keyId: hasher.keyId });
  });
  it('a re-delivered event is a duplicate (no write); another event for the same checkout is a conflict', async () => {
    const { db, ing } = setup();
    await ing.ingest(CHECKOUT_TOPIC, checkoutEvent());
    const writes = db.calls.filter(c => c.op === 'insert').length;
    expect(await ing.ingest(CHECKOUT_TOPIC, JSON.stringify(checkoutEvent()))).toMatchObject({ status: 'duplicate' });
    expect(await ing.ingest(CHECKOUT_TOPIC, checkoutEvent({ eventId: 'PCE-TEST-OTHER' }))).toMatchObject({ status: 'rejected', reason: 'checkout_conflict' });
    expect(db.calls.filter(c => c.op === 'insert').length).toBe(writes);
  });
  it('rejects PAN-like values (also too deep), unknown fields, unknown BINs, bad account ids and unknown topics before writing anything; logs never carry values', async () => {
    const { db, ing, logs } = setup();
    const pan = withCheckDigit('4' + '2'.repeat(14));
    const cases = [
      [CHECKOUT_TOPIC, checkoutEvent({ merchantId: pan }), 'pan_like_value'],
      [CHECKOUT_TOPIC, checkoutEvent({ merchantId: nest(12) }), 'pan_like_value'],     // A15: a '#too_deep' path is still a rejection
      [CHECKOUT_TOPIC, { ...checkoutEvent(), cardNumber: 'x' }, 'unknown_field'],
      [CHECKOUT_TOPIC, checkoutEvent({ card: { ...checkoutEvent().card, bin: '411111' } }), 'unknown_bin'],   // A18
      [CHECKOUT_TOPIC, checkoutEvent({ buyerId: 'USR-ABCDEFGHIJ' }), 'account_id'],    // A18: BUYER_ID_RE
      [ISSUER_TOPIC, issuerEvent({ buyerId: 'BYR-x' }), 'account_id'],                  // too short for BUYER_ID_RE
      [DISPUTES_TOPIC, checkoutEvent(), 'unknown_topic'],
      [CHECKOUT_TOPIC, 'not json', 'not_an_object']
    ];
    for (const [topic, value, reason] of cases) expect(await ing.ingest(topic, value)).toMatchObject({ status: 'rejected', reason });
    expect(db.calls.filter(c => c.op === 'insert')).toEqual([]);
    expect(ing.status().rejectedBy).toMatchObject({ pan_like_value: 2, unknown_field: 1, unknown_bin: 1, account_id: 2, unknown_topic: 1, not_an_object: 1 });
    expect(JSON.stringify(logs)).not.toContain(pan);
  });
  it('a rejected event echoes no id from a PAN-carrying payload', async () => {
    const { ing } = setup();
    const pan = withCheckDigit('4' + '2'.repeat(14));
    const r = await ing.ingest(CHECKOUT_TOPIC, checkoutEvent({ merchantId: pan }));
    expect(r.eventId).toBeNull();
    expect(JSON.stringify(r)).not.toContain(pan);
  });
});

describe('issuer merge (ruling 6)', () => {
  it('issuer after checkout merges into the row; a re-delivery is a duplicate; another issuer event conflicts', async () => {
    const { db, ing } = setup();
    await ing.ingest(CHECKOUT_TOPIC, checkoutEvent());
    expect(await ing.ingest(ISSUER_TOPIC, issuerEvent())).toMatchObject({ status: 'ingested' });
    const row = [...db.tables.get('pay_checkouts').values()][0].data;
    expect(row.issuer).toEqual({ eventId: 'PIE-TEST-000001', ts: '2026-12-10T12:00:02.000Z', decision: 'approved', responseCode: '00', threeDS: 'frictionless', liabilityShift: true });
    expect(row.eventId).toBe('PCE-TEST-000001');
    expect(await ing.ingest(ISSUER_TOPIC, issuerEvent())).toMatchObject({ status: 'duplicate' });
    expect(await ing.ingest(ISSUER_TOPIC, issuerEvent({ eventId: 'PIE-TEST-OTHER' }))).toMatchObject({ status: 'rejected', reason: 'issuer_conflict' });
  });
  it('issuer BEFORE checkout creates a stub the checkout merges into (order-independent)', async () => {
    const { db, ing } = setup();
    expect(await ing.ingest(ISSUER_TOPIC, issuerEvent())).toMatchObject({ status: 'pending' });
    expect([...db.tables.get('pay_checkouts').values()][0].data).toMatchObject({ pendingCheckout: true, buyerId: 'BYR-ABCDEFGHIJ' });
    expect(await ing.ingest(CHECKOUT_TOPIC, checkoutEvent())).toMatchObject({ status: 'ingested' });
    const row = [...db.tables.get('pay_checkouts').values()][0].data;
    expect(row.pendingCheckout).toBeUndefined();
    expect(row.issuer.eventId).toBe('PIE-TEST-000001');
  });
  it('an issuer event for another account or run never attaches to a checkout (adversarial)', async () => {
    const { ing } = setup();
    await ing.ingest(CHECKOUT_TOPIC, checkoutEvent());
    expect(await ing.ingest(ISSUER_TOPIC, issuerEvent({ buyerId: 'BYR-ZZZZZZZZZZ' }))).toMatchObject({ status: 'rejected', reason: 'issuer_account_mismatch' });
    expect(await ing.ingest(ISSUER_TOPIC, issuerEvent({ runId: 'PSIM-OTHER' }))).toMatchObject({ status: 'rejected', reason: 'issuer_run_mismatch' });
    const { ing: ing2 } = setup();
    await ing2.ingest(ISSUER_TOPIC, issuerEvent({ buyerId: 'BYR-ZZZZZZZZZZ' }));
    expect(await ing2.ingest(CHECKOUT_TOPIC, checkoutEvent())).toMatchObject({ status: 'rejected', reason: 'issuer_account_mismatch' });
  });
});

describe('failures, risk events, linkage', () => {
  it('a failing write is retried once, then counted as failed with a code-only log line', async () => {
    const { db, ing, logs } = setup();
    const insert = db.insert;
    let n = 0;
    db.insert = async (...a) => { if (a[0] === 'pay_scores' && n++ < 1) throw Object.assign(new Error('boom card=x'), { code: 'ECONNRESET' }); return insert(...a); };
    expect(await ing.ingest(CHECKOUT_TOPIC, checkoutEvent())).toMatchObject({ status: 'ingested' });
    expect(ing.status().retried).toBe(1);
    db.insert = async (...a) => { if (a[0] === 'pay_scores') throw Object.assign(new Error('boom card=x'), { code: 'ECONNRESET' }); return insert(...a); };
    expect(await ing.ingest(CHECKOUT_TOPIC, checkoutEvent({ eventId: 'PCE-TEST-000002', checkoutId: 'CHK-TEST-000002' }))).toMatchObject({ status: 'failed', reason: 'ECONNRESET' });
    expect(logs.at(-1)).toBe('[payments] ingest failed for PCE-TEST-000002: ECONNRESET');
  });
  it('a high-band checkout writes one risk event; a low one none; risk-event failures never fail the ingest', async () => {
    const scorer = { score: vi.fn(async () => ({ value: 90, band: 'critical', floors: [], factors: [], weightsVersion: 'w', featuresVersion: 'pay-features-v1', bands: {}, inputsUnavailable: [], truncated: [], computedMs: 1, raw: {}, signal: {} })) };
    const { db, ing } = setup({ scorer });
    await ing.ingest(CHECKOUT_TOPIC, checkoutEvent());
    expect(db.tables.get('risk_events').size).toBe(1);
    expect(ing.status().riskEvents).toBe(1);
    const low = setup({ scorer: { score: async () => ({ value: 5, band: 'low', floors: [], factors: [], weightsVersion: 'w', featuresVersion: 'pay-features-v1', bands: {}, inputsUnavailable: [], truncated: [], computedMs: 1 }) } });
    await low.ing.ingest(CHECKOUT_TOPIC, checkoutEvent());
    expect(low.db.tables.get('risk_events')?.size ?? 0).toBe(0);
    const broken = setup({ scorer });
    const insert = broken.db.insert;
    broken.db.insert = async (...a) => { if (a[0] === 'risk_events') throw new Error('down'); return insert(...a); };
    expect(await broken.ing.ingest(CHECKOUT_TOPIC, checkoutEvent())).toMatchObject({ status: 'ingested' });
    expect(broken.ing.status().riskEventsFailed).toBe(1);
  });
  it('linkage unavailable is fail-open: scored, recorded and counted', async () => {
    const { db, ing } = setup({ linkage: { check: async () => null, status: () => ({}) } });
    await ing.ingest(CHECKOUT_TOPIC, checkoutEvent());
    expect([...db.tables.get('pay_scores').values()][0].data.inputsUnavailable).toEqual(['ato_linkage']);
    expect(ing.status().linkageUnavailable).toBe(1);
  });
  it('a bad secret refuses to build the ingestion', () => {
    expect(() => createPaymentsIngestion({ getDb: () => fakeQueryDb(), secret: 'short' })).toThrow(/hash_key_invalid/);
  });
  it('logs carry ids and codes only: no raw IP, device fingerprint, card token, fingerprint or address hash', async () => {
    const { db, ing, logs } = setup();
    const insert = db.insert;
    db.insert = async (...a) => { if (a[0] === 'pay_cards') throw Object.assign(new Error('x 100.72.0.10 dfp_kkkk ctok_abcdefgh'), { code: 'EBROKEN' }); return insert(...a); };
    await ing.ingest(CHECKOUT_TOPIC, checkoutEvent());
    expect(logs).toEqual(['[payments] ingest failed for PCE-TEST-000001: EBROKEN']);
    const e = checkoutEvent();
    const dump = JSON.stringify(logs);
    for (const secret of ['100.72.0.10', 'dfp_', e.card.token, e.card.fingerprint, e.billing.hash]) expect(dump).not.toContain(secret);
  });
});

describe('consumer loop', () => {
  it('polls the checkout and issuer groups in one serial loop and stops cleanly', async () => {
    const polled = [];
    const group = (topic) => ({ addConsumer: vi.fn(), removeConsumer: vi.fn(), poll: vi.fn(async () => { polled.push(topic); return topic === CHECKOUT_TOPIC ? [{ value: checkoutEvent() }] : []; }) });
    const streaming = { createConsumerGroup: vi.fn((_g, topic) => group(topic)) };
    const { ing } = setup();
    ing.pollMs = 5;
    await ing.start({ streaming });
    expect(streaming.createConsumerGroup.mock.calls.map(c => c[1])).toEqual([CHECKOUT_TOPIC, ISSUER_TOPIC]);
    await new Promise(r => setTimeout(r, 30));
    await ing.stop();
    expect(polled.slice(0, 2)).toEqual([CHECKOUT_TOPIC, ISSUER_TOPIC]);
    expect(ing.status().ingested).toBe(1);
    expect(ing.status()).toMatchObject({ consuming: false });
  });
  it('a failing poll backs off and is reported by code only (the serial loop is shared, A5)', async () => {
    const logs = [];
    const bad = { addConsumer: vi.fn(), removeConsumer: vi.fn(), poll: vi.fn(async () => { throw Object.assign(new Error('secret 100.72.0.10'), { code: 'EKAFKA' }); }) };
    const { ing } = setup({ log: (m) => logs.push(m) });
    ing.pollMs = 5;
    await ing.start({ streaming: { createConsumerGroup: () => bad } });
    await new Promise(r => setTimeout(r, 40));
    expect(ing.status()).toMatchObject({ lastPollErrorCode: 'EKAFKA' });
    expect(ing.status().pollBackoffMs).toBeGreaterThanOrEqual(5);
    await ing.stop();
    expect(logs[0]).toBe('[payments] ingestion poll failed: EKAFKA');
    expect(JSON.stringify(logs)).not.toContain('100.72.0.10');
  });
  it('never produces: the stream is only consumed, across valid, invalid and duplicate events (A6)', async () => {
    const produce = vi.fn();
    const events = [checkoutEvent(), checkoutEvent(), { ...checkoutEvent({ eventId: 'PCE-TEST-000003', checkoutId: 'CHK-TEST-000003' }), cardNumber: 'x' }, 'not json', issuerEvent()];
    const queues = new Map([[CHECKOUT_TOPIC, events.slice(0, 4)], [ISSUER_TOPIC, [events[4]]]]);
    const group = (topic) => ({ addConsumer: vi.fn(), removeConsumer: vi.fn(), poll: vi.fn(async () => (queues.get(topic).splice(0).map(value => ({ value })))) });
    const streaming = { produce, createConsumerGroup: vi.fn((_g, topic) => group(topic)) };
    const { ing } = setup();
    ing.pollMs = 5;
    await ing.start({ streaming });
    await new Promise(r => setTimeout(r, 40));
    await ing.stop();
    const s = ing.status();
    expect(s).toMatchObject({ ingested: 1, duplicates: 1, rejected: 2, issuerIngested: 1 });
    expect(produce).not.toHaveBeenCalled();
    expect(Object.getOwnPropertyNames(PaymentsIngestion.prototype)).not.toContain('produce');
  });
});
