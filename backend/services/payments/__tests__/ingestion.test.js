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
  });
  it('a mismatched issuer stub never denies scoring: the checkout commits without it, the stub is dropped and counted (M4)', async () => {
    for (const foreign of [{ buyerId: 'BYR-ZZZZZZZZZZ' }, { runId: 'PSIM-OTHER' }]) {
      const { db, ing } = setup();
      await ing.ingest(ISSUER_TOPIC, issuerEvent(foreign));
      expect(await ing.ingest(CHECKOUT_TOPIC, checkoutEvent())).toMatchObject({ status: 'ingested' });
      const row = [...db.tables.get('pay_checkouts').values()][0].data;
      expect(row).toMatchObject({ eventId: 'PCE-TEST-000001', buyerId: 'BYR-ABCDEFGHIJ', issuer: null });
      expect(row.pendingCheckout).toBeUndefined();
      expect(db.tables.get('pay_scores').size).toBe(1);
      expect(ing.status().issuerMismatchDropped).toBe(1);
      expect(await ing.ingest(CHECKOUT_TOPIC, checkoutEvent())).toMatchObject({ status: 'duplicate' });
    }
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

describe('echo rule, risk-event recovery, batches', () => {
  it('never echoes an address-shaped or digit-run id in a result or a log (M1, M7)', async () => {
    const { ing, logs, db } = setup();
    const r1 = await ing.ingest(CHECKOUT_TOPIC, checkoutEvent({ eventId: '100.72.0.10' }));
    expect(r1).toMatchObject({ status: 'rejected', reason: 'id_address_shaped', eventId: null });
    const run = '1234567890123456';
    const r2 = await ing.ingest(CHECKOUT_TOPIC, checkoutEvent({ eventId: 'PCE-' + run }));
    expect(r2.status).toBe('rejected');
    expect(r2.eventId).toBeNull();
    const insert = db.insert;
    db.insert = async (...a) => { if (a[0] === 'pay_cards') throw Object.assign(new Error('x'), { code: 'EBROKEN' }); return insert(...a); };
    const r3 = await ing.ingest(CHECKOUT_TOPIC, checkoutEvent({ eventId: 'PCE-TEST-000009', checkoutId: 'CHK-TEST-000009' }));
    expect(r3.status).toBe('failed');
    expect(r3.eventId).toBe('PCE-TEST-000009');   // a well-formed id is echoed
    const all3 = JSON.stringify([r1, r2, r3, logs]);
    expect(all3).not.toContain('100.72.0.10');
    expect(all3).not.toContain(run);
    expect(logs.at(-1)).toBe('[payments] ingest failed for PCE-TEST-000009: EBROKEN');
  });
  it('a risk event lost between the commit marker and its write is recovered on redelivery, exactly once (M2)', async () => {
    const scorer = { score: async () => ({ value: 90, band: 'critical', floors: [], factors: [], weightsVersion: 'w', featuresVersion: 'pay-features-v1', bands: {}, inputsUnavailable: [], truncated: [], computedMs: 1 }) };
    const { db, ing } = setup({ scorer });
    const insert = db.insert;
    db.insert = async (...a) => { if (a[0] === 'risk_events') throw Object.assign(new Error('down'), { code: 'EDOWN' }); return insert(...a); };
    expect(await ing.ingest(CHECKOUT_TOPIC, checkoutEvent())).toMatchObject({ status: 'ingested' });
    expect(db.tables.get('risk_events')?.size ?? 0).toBe(0);
    db.insert = insert;
    expect(await ing.ingest(CHECKOUT_TOPIC, checkoutEvent())).toMatchObject({ status: 'duplicate' });
    expect(db.tables.get('risk_events').size).toBe(1);
    expect(await ing.ingest(CHECKOUT_TOPIC, checkoutEvent())).toMatchObject({ status: 'duplicate' });
    expect(db.tables.get('risk_events').size).toBe(1);
    expect(ing.status().riskEvents).toBe(1);
  });
  it('a duplicate of a low-band checkout writes no risk event', async () => {
    const { db, ing } = setup({ scorer: { score: async () => ({ value: 5, band: 'low', floors: [], factors: [], weightsVersion: 'w', featuresVersion: 'pay-features-v1', bands: {}, inputsUnavailable: [], truncated: [], computedMs: 1 }) } });
    await ing.ingest(CHECKOUT_TOPIC, checkoutEvent());
    await ing.ingest(CHECKOUT_TOPIC, checkoutEvent());
    expect(db.tables.get('risk_events')?.size ?? 0).toBe(0);
  });
});

describe('consumer loop', () => {
  const fake = () => { vi.useFakeTimers(); return () => vi.useRealTimers(); };
  it('polls the checkout and issuer groups in one serial loop and stops cleanly', async () => {
    const restore = fake();
    try {
      const polled = [];
      const group = (topic) => ({ addConsumer: vi.fn(), removeConsumer: vi.fn(), poll: vi.fn(async () => { polled.push(topic); return topic === CHECKOUT_TOPIC ? [{ value: checkoutEvent() }] : []; }) });
      const streaming = { createConsumerGroup: vi.fn((_g, topic) => group(topic)) };
      const { ing } = setup();
      ing.pollMs = 5;
      await ing.start({ streaming });
      expect(streaming.createConsumerGroup.mock.calls.map(c => c[1])).toEqual([CHECKOUT_TOPIC, ISSUER_TOPIC]);
      await vi.advanceTimersByTimeAsync(30);
      await ing.stop();
      expect(polled.slice(0, 2)).toEqual([CHECKOUT_TOPIC, ISSUER_TOPIC]);
      expect(ing.status().ingested).toBe(1);
      expect(ing.status()).toMatchObject({ consuming: false });
    } finally { restore(); }
  });
  it('a failing poll backs off and is reported by code only (the serial loop is shared, A5)', async () => {
    const restore = fake();
    try {
      const logs = [];
      const bad = { addConsumer: vi.fn(), removeConsumer: vi.fn(), poll: vi.fn(async () => { throw Object.assign(new Error('secret 100.72.0.10'), { code: 'EKAFKA' }); }) };
      const { ing } = setup({ log: (m) => logs.push(m) });
      ing.pollMs = 5;
      await ing.start({ streaming: { createConsumerGroup: () => bad } });
      await vi.advanceTimersByTimeAsync(40);
      expect(ing.status()).toMatchObject({ lastPollErrorCode: 'EKAFKA' });
      expect(ing.status().pollBackoffMs).toBeGreaterThanOrEqual(5);
      await ing.stop();
      expect(logs[0]).toBe('[payments] ingestion poll failed: EKAFKA');
      expect(JSON.stringify(logs)).not.toContain('100.72.0.10');
    } finally { restore(); }
  });
  it('a null or garbage entry in a batch is rejected on its own; the rest of the batch continues (M5)', async () => {
    const restore = fake();
    try {
      const batch = [null, undefined, 42, { value: null }, { value: checkoutEvent() }];
      const queues = new Map([[CHECKOUT_TOPIC, [batch]], [ISSUER_TOPIC, []]]);
      const group = (topic) => ({ addConsumer: vi.fn(), removeConsumer: vi.fn(), poll: vi.fn(async () => queues.get(topic).shift() ?? []) });
      const { ing } = setup();
      ing.pollMs = 5;
      await ing.start({ streaming: { createConsumerGroup: (_g, topic) => group(topic) } });
      await vi.advanceTimersByTimeAsync(20);
      await ing.stop();
      expect(ing.status()).toMatchObject({ ingested: 1, lastPollErrorCode: null });
      expect(ing.status().rejectedBy.not_an_object).toBe(4);
    } finally { restore(); }
  });
  it('never produces: the stream is only consumed, across valid, invalid and duplicate events (A6)', async () => {
    const restore = fake();
    try {
      const produce = vi.fn();
      const events = [checkoutEvent(), checkoutEvent(), { ...checkoutEvent({ eventId: 'PCE-TEST-000003', checkoutId: 'CHK-TEST-000003' }), cardNumber: 'x' }, 'not json', issuerEvent()];
      const queues = new Map([[CHECKOUT_TOPIC, events.slice(0, 4)], [ISSUER_TOPIC, [events[4]]]]);
      const group = (topic) => ({ addConsumer: vi.fn(), removeConsumer: vi.fn(), poll: vi.fn(async () => (queues.get(topic).splice(0).map(value => ({ value })))) });
      const streaming = { produce, createConsumerGroup: vi.fn((_g, topic) => group(topic)) };
      const { ing } = setup();
      ing.pollMs = 5;
      await ing.start({ streaming });
      await vi.advanceTimersByTimeAsync(40);
      await ing.stop();
      expect(ing.status()).toMatchObject({ ingested: 1, duplicates: 1, rejected: 2, issuerIngested: 1 });
      expect(produce).not.toHaveBeenCalled();
      expect(Object.getOwnPropertyNames(PaymentsIngestion.prototype)).not.toContain('produce');
    } finally { restore(); }
  });
});

describe('prevention hook (plan P2 ruling 9; final fix I1: admission hand-off)', () => {
  const mk = (prevention, extra = {}) => {
    const db = fakeQueryDb();   // one db per ingestion (getDb must return the same instance every call)
    const ing = createPaymentsIngestion({ getDb: () => db, secret: TEST_KEY, linkage: null, riskEventsEnabled: false, log: () => {}, ...extra });
    ing.setPrevention(prevention);
    return ing;
  };
  it('runs after the commit marker with the stored row, the stored score and the in-memory raw values', async () => {
    const seen = [];
    const ing = mk({ admitCheckout: vi.fn((a) => { seen.push(a); return { admitted: true, done: Promise.resolve([]) }; }), admitIssuer: vi.fn(() => ({ admitted: true, done: Promise.resolve(0) })) });
    expect((await ing.ingest(CHECKOUT_TOPIC, checkoutEvent())).status).toBe('ingested');
    expect(seen).toHaveLength(1);
    expect(seen[0].checkout).toMatchObject({ checkoutId: 'CHK-TEST-000001', eventId: 'PCE-TEST-000001' });
    expect(seen[0].score).not.toHaveProperty('raw');
    expect(seen[0].score).not.toHaveProperty('signal');
    expect(Object.keys(seen[0].raw)).toContain('device_cards_h24');
    expect(await ing.stores.checkouts.get('CHK-TEST-000001')).toBeTruthy();   // committed before the hook ran
  });
  it('a throwing or hanging prevention never fails the ingest (counted; bounded wait)', async () => {
    const thrower = mk({ admitCheckout: () => { throw Object.assign(new Error('x'), { code: 'EBOOM' }); }, admitIssuer: () => ({ admitted: true, done: Promise.resolve(0) }) });
    expect((await thrower.ingest(CHECKOUT_TOPIC, checkoutEvent())).status).toBe('ingested');
    expect(thrower.status()).toMatchObject({ preventionFailed: 1, preventionTimeouts: 0, failed: 0 });
    const hang = mk({ admitCheckout: () => new Promise(() => {}), admitIssuer: () => ({ admitted: true, done: Promise.resolve(0) }) }, { preventionTimeoutMs: 20 });
    expect((await hang.ingest(CHECKOUT_TOPIC, checkoutEvent())).status).toBe('ingested');
    expect(hang.status().preventionTimeouts).toBe(1);
  });
  it('an issuer merged into a committed checkout admits the settle with the merged row; without prevention nothing changes', async () => {
    const onIssuer = vi.fn(() => ({ admitted: true, done: Promise.resolve(0) }));
    const ing = mk({ admitCheckout: () => ({ admitted: true, done: Promise.resolve([]) }), admitIssuer: onIssuer });
    await ing.ingest(CHECKOUT_TOPIC, checkoutEvent());
    await ing.ingest(ISSUER_TOPIC, issuerEvent());
    expect(onIssuer).toHaveBeenCalledWith(expect.objectContaining({ checkoutId: 'CHK-TEST-000001', issuer: expect.objectContaining({ eventId: 'PIE-TEST-000001' }) }));
    const plainDb = fakeQueryDb();
    const plain = createPaymentsIngestion({ getDb: () => plainDb, secret: TEST_KEY, linkage: null, riskEventsEnabled: false, log: () => {} });
    expect((await plain.ingest(CHECKOUT_TOPIC, checkoutEvent())).status).toBe('ingested');
    expect(plain.status()).toMatchObject({ preventionFailed: 0, preventionTimeouts: 0 });
  });
});

describe('ingestion never waits for prevention beyond admission (final fix I1)', () => {
  it('ingest returns while the admitted pass is still running; the pass is never awaited by ingestion', async () => {
    let release;
    const running = new Promise((r) => { release = r; });
    const db = fakeQueryDb();
    const ing = createPaymentsIngestion({ getDb: () => db, secret: TEST_KEY, linkage: null, riskEventsEnabled: false, log: () => {}, preventionTimeoutMs: 5000 });
    const admitCheckout = vi.fn(() => ({ admitted: true, done: running }));
    ing.setPrevention({ admitCheckout, admitIssuer: () => ({ admitted: true, done: Promise.resolve(0) }) });
    const t0 = performance.now();
    expect((await ing.ingest(CHECKOUT_TOPIC, checkoutEvent())).status).toBe('ingested');
    expect(performance.now() - t0).toBeLessThan(1000);   // far below the 5 s backstop: nothing waited for `done`
    expect(admitCheckout).toHaveBeenCalledTimes(1);
    expect(ing.status()).toMatchObject({ preventionTimeouts: 0, preventionFailed: 0 });
    release([]);
  });
});
