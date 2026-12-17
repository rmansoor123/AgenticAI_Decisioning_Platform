// Plan P3 ruling 10: the ATO funds_lost reader is read-only towards ATO (it writes pay_losses only), mirrors each valid
// FUNDS_LOST event once, and removes mirror rows whose source event is gone.
import { describe, it, expect } from 'vitest';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { AtoLossReader, mirrorRowOf } from '../disputes/ato-loss-reader.js';
import { lossIdFor } from '../disputes/ids.js';

const NOW = Date.parse('2026-12-20T12:00:00.000Z');
const fl = (id, over = {}) => ({ eventId: id, sellerId: 'SLR-VICTIM', domain: 'ato', eventType: 'FUNDS_LOST', riskScore: 100, metadata: { amountUsd: 1234.5, currency: 'USD', caseId: 'CASE-ATO-AAAAAAAAAAAA', journalEntryIds: ['JRN-1'], payoutEventIds: ['AEV-1'] }, createdAt: '2026-12-19T10:00:00.000Z', runId: 'SIM-1', simulated: true, ...over });
function recording(db) {
  const writes = [];
  const wrap = (op) => async (t, ...a) => { writes.push({ op, t }); return db[op](t, ...a); };
  return { proxy: { ...db, insert: wrap('insert'), update: wrap('update'), delete: wrap('delete') }, writes };
}

describe('AtoLossReader', () => {
  it('mirrors valid FUNDS_LOST events only, once; writes pay_losses only', async () => {
    const db = fakeQueryDb();
    await db.insert('risk_events', 'event_id', 'RE-ATO-FL-aaaa', fl('RE-ATO-FL-aaaa'));
    await db.insert('risk_events', 'event_id', 'RE-ATO-FL-old', fl('RE-ATO-FL-old', { createdAt: '2026-10-01T00:00:00.000Z' }));
    await db.insert('risk_events', 'event_id', 'RE-ATO-FL-bad', fl('RE-ATO-FL-bad', { metadata: { amountUsd: -3 } }));
    await db.insert('risk_events', 'event_id', 'RE-OTHER', { eventId: 'RE-OTHER', domain: 'ato', eventType: 'LOGIN_SCORED', createdAt: '2026-12-19T00:00:00.000Z' });
    await db.insert('risk_events', 'event_id', 'RE-PAY-x', { eventId: 'RE-PAY-x', domain: 'payments', eventType: 'FUNDS_LOST', createdAt: '2026-12-19T00:00:00.000Z' });
    const { proxy, writes } = recording(db);
    const reader = new AtoLossReader({ getDb: () => proxy, clock: () => NOW });
    expect(await reader.sync()).toMatchObject({ mirrored: 1, unchanged: 0, invalid: 1, removed: 0, truncated: false });
    expect(new Set(writes.map(w => w.t))).toEqual(new Set(['pay_losses']));
    const row = (await db.getById('pay_losses', 'loss_id', lossIdFor('ato_funds_lost', 'RE-ATO-FL-aaaa'))).data;
    expect(row).toMatchObject({ source: 'ato_funds_lost', basis: 'ato_recovery', amountCents: 123450, amountUsd: 1234.5, journalEntryIds: [], posting: null, subjectKind: 'seller', caseRef: 'CASE-ATO-AAAAAAAAAAAA', runId: 'SIM-1', simulated: true, attribution: { reasonCategory: 'account_takeover', carrier: 'platform' } });
    expect(await reader.sync()).toMatchObject({ mirrored: 0, unchanged: 1 });
    expect((await db.getById('risk_events', 'event_id', 'RE-ATO-FL-aaaa')).data).toEqual(fl('RE-ATO-FL-aaaa'));   // ATO row untouched
  });
  it('an ATO cleanup propagates: a mirror row whose source event is gone is removed', async () => {
    const db = fakeQueryDb();
    await db.insert('risk_events', 'event_id', 'RE-ATO-FL-aaaa', fl('RE-ATO-FL-aaaa'));
    const reader = new AtoLossReader({ getDb: () => db, clock: () => NOW });
    await reader.sync();
    await db.delete('risk_events', 'event_id', 'RE-ATO-FL-aaaa');
    expect(await reader.sync()).toMatchObject({ removed: 1 });
    expect(db.tables.get('pay_losses').size).toBe(0);
  });
  it('mirrorRowOf rejects malformed events', () => {
    const now = '2026-12-20T12:00:00.000Z';
    expect(mirrorRowOf(fl('X-1'), { now })).toBeNull();
    expect(mirrorRowOf(fl('RE-ATO-FL-a', { createdAt: 'yesterday' }), { now })).toBeNull();
    expect(mirrorRowOf(fl('RE-ATO-FL-a', { metadata: {} }), { now })).toBeNull();
  });
});

describe('A6: ATO amounts are positive integer cents without the checkout cap', () => {
  const now = '2026-12-20T12:00:00.000Z';
  it('mirrors an amount above $50,000 and refuses fractions of a cent, zero, negatives and non-numbers', () => {
    expect(mirrorRowOf(fl('RE-ATO-FL-big', { metadata: { amountUsd: 75000.25 } }), { now })).toMatchObject({ amountCents: 7500025, amountUsd: 75000.25 });
    expect(mirrorRowOf(fl('RE-ATO-FL-sum', { metadata: { amountUsd: 0.1 + 0.2 } }), { now })).toMatchObject({ amountCents: 30 });
    for (const amountUsd of [1.005, 0, -1, '12', NaN, Infinity, null]) expect(mirrorRowOf(fl('RE-ATO-FL-x', { metadata: { amountUsd } }), { now })).toBeNull();
  });
});
