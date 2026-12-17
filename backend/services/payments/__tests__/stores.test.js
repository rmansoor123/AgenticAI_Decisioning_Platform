// Task 5: ts-bounded reads (db_ops.query orders by insertion), caps, card first-seen, history mapping.
import { describe, it, expect } from 'vitest';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { CheckoutStore, ScoreStore, CardStore, PRIOR_FIELDS } from '../stores.js';
import { CheckoutHistory } from '../history.js';

const row = (i, over = {}) => ({ checkoutId: `CHK-S-${String(i).padStart(6, '0')}`, eventId: `PCE-S-${i}`, ts: `2026-12-10T11:${String(i).padStart(2, '0')}:00.000Z`, runId: 'PSIM-S', simulated: true, buyerId: 'BYR-ABCDEFGHIJ', cardFingerprint: 'cfp_' + 'a'.repeat(32), deviceKey: 'dvk_' + 'a'.repeat(32), ipKey: 'ipk_' + 'a'.repeat(32), bin: '990001', shippingHash: 'adr_' + 'a'.repeat(32), amount: 10, issuer: null, ...over });

describe('CheckoutStore', () => {
  it('listPrior bounds ts in the WHERE clause, keeps the newest `cap` rows ascending and flags truncation', async () => {
    const db = fakeQueryDb();
    const s = new CheckoutStore({ getDb: () => db });
    for (let i = 0; i < 6; i++) await s.put(row(i));
    await s.put({ checkoutId: 'CHK-S-STUB', runId: 'PSIM-S', simulated: true, buyerId: 'BYR-ABCDEFGHIJ', pendingCheckout: true, issuer: { eventId: 'x' } });   // stub: no ts
    const r = await s.listPrior({ field: PRIOR_FIELDS.card, key: 'cfp_' + 'a'.repeat(32), sinceIso: '2026-12-10T11:01:00.000Z', untilIso: '2026-12-10T11:05:00.000Z', cap: 2 });
    expect(r.rows.map(x => x.ts)).toEqual(['2026-12-10T11:03:00.000Z', '2026-12-10T11:04:00.000Z']);
    expect(r.truncated).toBe(true);
    const q = db.calls.find(c => c.op === 'query');
    expect(q.where).toBe("data->>'cardFingerprint' = ? AND data->>'ts' >= ? AND data->>'ts' < ?");
    expect(q.limit).toBe(3);
    await expect(s.listPrior({ field: "x' OR 1", key: 'k', sinceIso: 'a', untilIso: 'b', cap: 1 })).rejects.toThrow();
  });
  it('listWindow skips issuer-only stubs and returns newest first', async () => {
    const db = fakeQueryDb();
    const s = new CheckoutStore({ getDb: () => db });
    for (let i = 0; i < 3; i++) await s.put(row(i));
    await s.put({ checkoutId: 'CHK-S-STUB', pendingCheckout: true, runId: 'PSIM-S', simulated: true });
    const w = await s.listWindow({ sinceIso: '2026-12-10T11:00:00.000Z', limit: 10 });
    expect(w.checkouts.map(c => c.checkoutId)).toEqual(['CHK-S-000002', 'CHK-S-000001', 'CHK-S-000000']);
    expect(w.truncated).toBe(false);
  });
});

describe('ScoreStore and CardStore', () => {
  it('scores filter by band within the window', async () => {
    const db = fakeQueryDb();
    const s = new ScoreStore({ getDb: () => db });
    await s.put({ checkoutId: 'CHK-A', ts: '2026-12-10T11:00:00.000Z', band: 'high', value: 70, runId: 'R', simulated: true });
    await s.put({ checkoutId: 'CHK-B', ts: '2026-12-10T11:01:00.000Z', band: 'low', value: 5, runId: 'R', simulated: true });
    expect((await s.listWindow({ sinceIso: '2026-12-10T00:00:00.000Z', band: 'high', limit: 10 })).scores.map(x => x.checkoutId)).toEqual(['CHK-A']);
    expect((await s.get('CHK-B')).value).toBe(5);
  });
  it('a card keeps its first-seen time across upserts', async () => {
    const db = fakeQueryDb();
    const c = new CardStore({ getDb: () => db });
    const card = { cardToken: 'ctok_' + 'a'.repeat(24), fingerprint: 'cfp_' + 'a'.repeat(32), bin: '990001', last4: '4242', brand: 'visa', type: 'credit', country: 'US', runId: 'R', simulated: true };
    await c.upsert({ ...card, ts: '2026-12-10T11:00:00.000Z' });
    await c.upsert({ ...card, ts: '2026-12-10T12:00:00.000Z' });
    await c.upsert({ ...card, ts: '2026-12-10T10:00:00.000Z' });   // an earlier event delivered late
    expect(await c.get(card.cardToken)).toMatchObject({ firstSeenAt: '2026-12-10T10:00:00.000Z', lastSeenAt: '2026-12-10T12:00:00.000Z' });
  });
});

describe('CheckoutHistory', () => {
  it('maps buyerId to the core accountId and passes the linkage through', async () => {
    const db = fakeQueryDb();
    const checkouts = new CheckoutStore({ getDb: () => db });
    await checkouts.put(row(1, { issuer: { eventId: 'I', ts: '2026-12-10T11:01:02.000Z', decision: 'approved', responseCode: '00', threeDS: 'not_attempted', liabilityShift: false } }));
    const h = new CheckoutHistory({ checkouts, linkage: { check: async ({ ip }) => ({ linked: ip === '198.19.0.1' }) } });
    const r = await h.listPrior({ by: 'account', key: 'BYR-ABCDEFGHIJ', sinceIso: '2026-12-10T00:00:00.000Z', untilIso: '2026-12-10T12:00:00.000Z', cap: 10 });
    expect(r.rows[0]).toMatchObject({ accountId: 'BYR-ABCDEFGHIJ', cardFingerprint: 'cfp_' + 'a'.repeat(32), issuer: { decision: 'approved' } });
    expect(r.rows[0].buyerId).toBeUndefined();
    expect(await h.linkage({ ip: '198.19.0.1', ts: 'x' })).toEqual({ linked: true });
    expect(await new CheckoutHistory({ checkouts, linkage: null }).linkage({ ip: '1.1.1.1', ts: 'x' })).toBeNull();
    await expect(h.listPrior({ by: 'pan', key: 'x', sinceIso: 'a', untilIso: 'b', cap: 1 })).rejects.toThrow(/unknown history key/);
  });
  it('A17: returns canonical toISOString ts for a stored valid but non-canonical ISO value', async () => {
    const db = fakeQueryDb();
    const checkouts = new CheckoutStore({ getDb: () => db });
    await checkouts.put(row(1, { ts: '2026-12-10T11:17:00Z' }));
    const h = new CheckoutHistory({ checkouts });
    const r = await h.listPrior({ by: 'card', key: 'cfp_' + 'a'.repeat(32), sinceIso: '2026-12-10T00:00:00.000Z', untilIso: '2026-12-10T12:00:00.000Z', cap: 10 });
    expect(r.rows.map(x => x.ts)).toEqual(['2026-12-10T11:17:00.000Z']);
  });
});

describe('ScoreStore.setAgent is update-only (final fix M3)', () => {
  it('updates an existing row with one key and answers updated; a missing row answers missing and inserts nothing', async () => {
    const db = fakeQueryDb();
    const s = new ScoreStore({ getDb: () => db });
    await s.put({ checkoutId: 'CHK-TEST-000001', ts: '2026-12-10T12:00:00.000Z', value: 45, band: 'grey' });
    expect(await s.setAgent('CHK-TEST-000001', { status: 'done' })).toBe('updated');
    expect(await s.get('CHK-TEST-000001')).toEqual({ checkoutId: 'CHK-TEST-000001', ts: '2026-12-10T12:00:00.000Z', value: 45, band: 'grey', agent: { status: 'done' } });
    expect(await s.setAgent('CHK-TEST-000002', { status: 'done' })).toBe('missing');
    expect(await s.get('CHK-TEST-000002')).toBeNull();
    expect(db.calls.filter(c => c.op === 'insert' && c.table === 'pay_scores')).toHaveLength(1);   // only the put above
    expect(db.calls.filter(c => c.op === 'update' && c.table === 'pay_scores')).toHaveLength(1);
  });
});
