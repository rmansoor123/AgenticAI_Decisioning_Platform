// Plan P2 ruling 14: the agent result is stored versioned beside the deterministic score (one extra key); BLOCK on grey
// raises to high and runs pass 2 (band rules only); nothing else changes a band; skips and failures leave the deterministic
// score standing; no risk event is written.
import { describe, it, expect } from 'vitest';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { createPaymentsPrevention } from '../prevention.js';
import { PAYMENTS_POLICIES } from '../policies/payments-pack.js';
import { ACTIONS_V1 } from './helpers/actions-v1.js';

const shadow = { get: (id) => PAYMENTS_POLICIES.find(p => p.policyId === id) ?? null };
const SCORE = { checkoutId: 'CHK-AG-000001', ts: '2026-12-10T12:00:00.000Z', runId: 'PSIM-AG', simulated: true, merchantId: 'SLR-AG', value: 45, band: 'grey', floors: [], factors: [{ feature: 'device_cards_h24', points: 20 }], weightsVersion: 'pay-weights-v0', featuresVersion: 'pay-features-v1', bands: { greyFrom: 30, highFrom: 60, criticalFrom: 85 }, inputsUnavailable: [], truncated: [], computedMs: 1 };
const CHECKOUT = { checkoutId: 'CHK-AG-000001', eventId: 'PCE-AG-000001', ts: '2026-12-10T12:00:00.000Z', runId: 'PSIM-AG', simulated: true, amount: 80, issuer: null };
async function world() {
  const db = fakeQueryDb();
  await db.insert('pay_scores', 'checkout_id', SCORE.checkoutId, structuredClone(SCORE));
  await db.insert('pay_checkouts', 'checkout_id', CHECKOUT.checkoutId, structuredClone(CHECKOUT));
  const p = createPaymentsPrevention({ getDb: () => db, getRegistry: () => shadow, getControls: () => ({ isKillSwitchOn: () => false }), config: ACTIONS_V1, log: () => {} });
  await p.onCheckout({ checkout: CHECKOUT, score: SCORE, raw: null });
  return { db, p };
}
const data = (db, t, id) => { const r = db.tables.get(t)?.get(id); return r ? (typeof r.data === 'string' ? JSON.parse(r.data) : r.data) : null; };
const actions = (db) => [...(db.tables.get('pay_actions')?.values() || [])].map(x => (typeof x.data === 'string' ? JSON.parse(x.data) : x.data));

describe('agent result storage and pass 2', () => {
  it('BLOCK on grey: agent block stored (versioned), deterministic fields untouched, pass 2 adds the review would-have row', async () => {
    const { db, p } = await world();
    const agent = await p.onReviewSettled('CHK-AG-000001', { status: 'done', verdict: 'BLOCK' });
    expect(agent).toMatchObject({ version: 'pay-grey-review-v1', agentId: 'PAYMENT_RISK', status: 'done', verdict: 'BLOCK', reason: null, band: 'high', raised: true });
    const stored = data(db, 'pay_scores', 'CHK-AG-000001');
    const { agent: _a, ...rest } = stored;
    expect(rest).toEqual(SCORE);                                           // value, band, factors, versions unchanged
    expect(actions(db).map(a => [a.policyId, a.basis, a.band, a.deterministicBand]).sort()).toEqual([['TS-PAY-3DS', 'deterministic', 'grey', 'grey'], ['TS-PAY-REVIEW', 'agent_raise', 'high', 'grey']]);
    expect(db.tables.has('risk_events')).toBe(false);
    expect(p.status()).toMatchObject({ agentStored: 1, agentRaised: 1 });
  });
  it.each([
    [{ status: 'done', verdict: 'CHALLENGE' }, { verdict: 'CHALLENGE', band: 'grey', raised: false, status: 'done' }],
    [{ status: 'done', verdict: 'APPROVE' }, { verdict: 'APPROVE', band: 'grey', raised: false }],
    [{ status: 'done', verdict: null }, { verdict: null, band: 'grey', raised: false }],
    [{ status: 'skipped', reason: 'budget_exhausted' }, { status: 'skipped', reason: 'budget_exhausted', band: 'grey', raised: false }],
    [{ status: 'skipped', reason: 'Free text with CHK-AG-000001' }, { status: 'skipped', reason: 'reason_invalid', raised: false }],
    [{ status: 'skipped', verdict: 'BLOCK', reason: 'timeout' }, { status: 'skipped', verdict: null, band: 'grey', raised: false }]
  ])('%o never raises; the deterministic score stands', async (review, expected) => {
    const { db, p } = await world();
    expect(await p.onReviewSettled('CHK-AG-000001', review)).toMatchObject(expected);
    expect(actions(db).map(a => a.policyId)).toEqual(['TS-PAY-3DS']);
    expect(data(db, 'pay_scores', 'CHK-AG-000001')).toMatchObject({ value: 45, band: 'grey' });
  });
  it('a high or critical deterministic score is never changed by any verdict (raise-only; never critical)', async () => {
    const { db, p } = await world();
    await db.insert('pay_scores', 'checkout_id', 'CHK-AG-000001', { ...SCORE, value: 90, band: 'critical' });
    expect(await p.onReviewSettled('CHK-AG-000001', { status: 'done', verdict: 'BLOCK' })).toMatchObject({ band: 'critical', raised: false });
  });
  it('a missing score or a failing store is counted, never thrown', async () => {
    const { p } = await world();
    expect(await p.onReviewSettled('CHK-NONE-000001', { status: 'done', verdict: 'BLOCK' })).toBeNull();
    p.scores = { get: async () => { throw Object.assign(new Error('x'), { code: 'EDB' }); } };
    expect(await p.onReviewSettled('CHK-AG-000001', { status: 'done', verdict: 'BLOCK' })).toBeNull();
    expect(p.status().agentFailed).toBe(1);
  });
});

describe('final fix M3: a late review result never re-creates rows after cleanup', () => {
  it('cleanup between enqueue and settle: no score row, no pass 2, nothing written; counted by code', async () => {
    const { db, p } = await world();
    expect(actions(db)).toHaveLength(1);
    // the run is cleaned while the review is in flight
    for (const t of ['pay_scores', 'pay_checkouts', 'pay_actions', 'pay_holds']) for (const id of [...(db.tables.get(t)?.keys() || [])]) await db.delete(t, 'x', id);
    expect(await p.onReviewSettled('CHK-AG-000001', { status: 'done', verdict: 'BLOCK' })).toBeNull();
    for (const t of ['pay_scores', 'pay_checkouts', 'pay_actions', 'pay_holds']) expect(db.tables.get(t)?.size ?? 0, t).toBe(0);
    expect(p.status()).toMatchObject({ agentStored: 0, agentRaised: 0, agentRowMissing: 1, agentFailed: 0 });
  });
  it('the score row deleted between the read and the write stays deleted (update-only); pass 2 does not run', async () => {
    const { db, p } = await world();
    const realGet = p.scores.get.bind(p.scores);
    let reads = 0;
    p.scores.get = async (id) => { const r = await realGet(id); if (++reads === 2) await db.delete('pay_scores', 'checkout_id', id); return r; };   // setAgent's own read, then cleanup
    expect(await p.onReviewSettled('CHK-AG-000001', { status: 'done', verdict: 'BLOCK' })).toMatchObject({ raised: true });
    expect(db.tables.get('pay_scores').size).toBe(0);
  });
  it('the checkout row gone after the score update: pass 2 does not run', async () => {
    const { db, p } = await world();
    await db.delete('pay_checkouts', 'checkout_id', 'CHK-AG-000001');
    expect(await p.onReviewSettled('CHK-AG-000001', { status: 'done', verdict: 'BLOCK' })).toMatchObject({ raised: true });
    expect(actions(db).map(a => a.policyId)).toEqual(['TS-PAY-3DS']);
  });
});
