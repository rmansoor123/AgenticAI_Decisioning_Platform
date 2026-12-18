// Plan P3 Task 5 (R2, rulings 8, 9, 11, 14, 15): chargeback losses reference the dispute's posting; write-offs and refunds
// are analyst-only (reviewer from the token), capped at the checkout amount, refused while a dispute is open, idempotent,
// audited, balanced in the REAL ledger; attribution is observable; LOSS_POSTED is merchant-keyed with a whitelist.
import { describe, it, expect, vi, beforeEach } from 'vitest';
const { dbRef } = vi.hoisted(() => ({ dbRef: { current: null } }));
vi.mock('../../../shared/common/database-factory.js', () => ({ getDbOps: () => dbRef.current }));
import ledgerModule from '../../financial-platform/services/ledger.js';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { PaymentsLedger, PostingRefused } from '../disputes/ledger-adapter.js';
import { LossService, LossError, attributionOf, ANALYST_LOSS_REASONS } from '../disputes/losses.js';
import { createDisputeRiskEventWriter } from '../disputes/risk-events.js';
import { disputeIdFor, lossIdFor, postingKeyFor, reviewerIdOf, LOSS_ID_RE } from '../disputes/ids.js';
import { seedCheckout, IDENTITY_RE } from './helpers/dispute-world.js';

const NOW = Date.parse('2026-12-20T12:00:00.000Z');
const R = { reviewerId: 'ana' };
let db, ledger, losses, audit;
beforeEach(async () => {
  db = fakeQueryDb();
  dbRef.current = db;
  ledger = new PaymentsLedger({ getDb: () => db, ledger: new ledgerModule.FinancialLedger(), clock: () => NOW });
  audit = { record: vi.fn(async () => {}) };
  losses = new LossService({ getDb: () => db, ledger, riskEvents: createDisputeRiskEventWriter({ getDb: () => db, clock: () => NOW }), getAudit: () => audit, clock: () => NOW, log: () => {} });
  await seedCheckout(db);
});
const table = (t) => [...(db.tables.get(t)?.values() || [])].map(r => r.data);

describe('analyst write-offs and refunds (R2)', () => {
  it('a write-off posts a balanced loss, stores attribution, writes LOSS_POSTED and an audit entry with the reviewer as actor', async () => {
    const r = await losses.writeOff({ checkoutId: 'CHK-TEST-000001', amountUsd: 20, reasonCode: 'confirmed_fraud', reviewer: R });
    expect(r.status).toBe('recorded');
    expect(r.loss).toMatchObject({ lossId: lossIdFor('write_off', 'CHK-TEST-000001'), source: 'write_off', basis: 'analyst', amountCents: 2000, amountUsd: 20, reviewerId: 'ana', analystReason: 'confirmed_fraud', posting: { status: 'posted', kind: 'write_off' }, runId: 'PSIM-TEST', simulated: true });
    expect(r.loss.lossId).toMatch(LOSS_ID_RE);
    expect(r.loss.attribution).toEqual({ reasonCategory: null, band: 'high', topFactor: 'device_cards_h24', carrier: 'merchant' });
    expect(table('financial_ledger')).toHaveLength(2);
    expect((await new ledgerModule.FinancialLedger().reconcile()).balanced).toBe(true);
    const ev = table('risk_events');
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ domain: 'payments', eventType: 'LOSS_POSTED', merchantId: 'SLR-TESTONE', riskScore: null });
    expect(Object.keys(ev[0])).not.toContain('sellerId');
    expect(Object.keys(ev[0].metadata).sort()).toEqual(['amountUsd', 'basis', 'lossId', 'reasonCategory', 'source']);
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ type: 'payments.loss_written_off', actor: 'ana', subject: { kind: 'checkout', id: 'CHK-TEST-000001' } }));
    expect(JSON.stringify(audit.record.mock.calls)).not.toMatch(IDENTITY_RE);
  });
  it('forged reviewer: no reviewer, a malformed id or a body-shaped object without a token-resolved id is refused before any write', async () => {
    for (const reviewer of [undefined, null, {}, { reviewerId: '' }, { reviewerId: 'Robert; DROP' }, { id: 'ana' }]) {
      await expect(losses.writeOff({ checkoutId: 'CHK-TEST-000001', amountUsd: 5, reasonCode: 'confirmed_fraud', reviewer })).rejects.toMatchObject({ code: 'reviewer_required', status: 401 });
    }
    expect(table('pay_losses')).toHaveLength(0);
    expect(table('financial_ledger')).toHaveLength(0);
  });
  it.each([
    ['negative', -5, 'amount_invalid'], ['zero', 0, 'amount_invalid'], ['fraction of a cent', 1.005, 'amount_invalid'], ['NaN', NaN, 'amount_invalid'],
    ['a string', '5', 'amount_invalid'], ['over the checkout amount', 50, 'over_checkout_amount']
  ])('refuses %s', async (_n, amountUsd, code) => {
    await expect(losses.refund({ checkoutId: 'CHK-TEST-000001', amountUsd, reasonCode: 'goodwill', reviewer: R })).rejects.toMatchObject({ code });
    expect(table('financial_ledger')).toHaveLength(0);
  });
  it('refuses an unknown reason, an unknown checkout and a checkout with an open dispute', async () => {
    await expect(losses.refund({ checkoutId: 'CHK-TEST-000001', amountUsd: 5, reasonCode: 'because', reviewer: R })).rejects.toMatchObject({ code: 'invalid_reason', status: 400 });
    await expect(losses.refund({ checkoutId: 'CHK-NOPE-000001', amountUsd: 5, reasonCode: 'goodwill', reviewer: R })).rejects.toMatchObject({ code: 'checkout_not_found', status: 404 });
    await db.insert('pay_disputes', 'dispute_id', 'PDS-open', { disputeId: 'PDS-open', checkoutId: 'CHK-TEST-000001', state: 'evidence_due' });
    await expect(losses.writeOff({ checkoutId: 'CHK-TEST-000001', amountUsd: 5, reasonCode: 'confirmed_fraud', reviewer: R })).rejects.toMatchObject({ code: 'dispute_open', status: 409 });
    expect(ANALYST_LOSS_REASONS).toEqual(['confirmed_fraud', 'unrecoverable', 'goodwill']);
  });
  it('double submit: the same write-off again is exists (no second posting); another amount is a conflict', async () => {
    await losses.writeOff({ checkoutId: 'CHK-TEST-000001', amountUsd: 10, reasonCode: 'confirmed_fraud', reviewer: R });
    expect((await losses.writeOff({ checkoutId: 'CHK-TEST-000001', amountUsd: 10, reasonCode: 'confirmed_fraud', reviewer: { reviewerId: 'bob' } })).status).toBe('exists');
    await expect(losses.writeOff({ checkoutId: 'CHK-TEST-000001', amountUsd: 11, reasonCode: 'confirmed_fraud', reviewer: R })).rejects.toMatchObject({ code: 'loss_exists_conflict' });
    expect(table('financial_ledger')).toHaveLength(2);
  });
  it('write-off + refund together never exceed the checkout amount (over-amount across sources)', async () => {
    await losses.writeOff({ checkoutId: 'CHK-TEST-000001', amountUsd: 40, reasonCode: 'confirmed_fraud', reviewer: R });
    await expect(losses.refund({ checkoutId: 'CHK-TEST-000001', amountUsd: 10, reasonCode: 'goodwill', reviewer: R })).rejects.toMatchObject({ code: 'over_checkout_amount' });
    expect((await losses.refund({ checkoutId: 'CHK-TEST-000001', amountUsd: 9.99, reasonCode: 'goodwill', reviewer: R })).status).toBe('recorded');
    expect(await losses.capacityCents({ checkout: { checkoutId: 'CHK-TEST-000001', amount: 49.99 } })).toBe(0);
  });
  it('a crash after the ledger write resumes the pending row (the adapter adopts the pair) instead of posting twice', async () => {
    const realUpdate = db.update;
    let fail = true;
    db.update = async (t, ...a) => { if (t === 'pay_losses' && fail) { fail = false; throw new Error('crash'); } return realUpdate(t, ...a); };
    await expect(losses.writeOff({ checkoutId: 'CHK-TEST-000001', amountUsd: 10, reasonCode: 'confirmed_fraud', reviewer: R })).rejects.toThrow(/crash/);
    db.update = realUpdate;
    expect(table('pay_losses')[0].posting.status).toBe('pending');
    const r = await losses.writeOff({ checkoutId: 'CHK-TEST-000001', amountUsd: 10, reasonCode: 'confirmed_fraud', reviewer: R });
    expect(r.status).toBe('recorded');
    expect(table('financial_ledger')).toHaveLength(2);
  });
});

describe('chargeback losses', () => {
  it('reference the dispute terminal posting, carry the decision basis and are idempotent', async () => {
    const disputeId = disputeIdFor('PDR-TEST-000001');
    const posting = { kind: 'lost', postingKey: 'PLG-' + 'a'.repeat(20), status: 'posted', amountCents: 4999, entryId: 'LED-X', entryIds: ['LED-X-D', 'LED-X-C'] };
    const dispute = { disputeId, checkoutId: 'CHK-TEST-000001', merchantId: 'SLR-TESTONE', reasonCategory: 'fraud', state: 'lost', postings: { lost: posting }, outcome: { state: 'lost', decidedBy: 'simulated_issuer', at: '2026-12-20T12:10:00.000Z' }, runId: 'PSIM-TEST', simulated: true };
    const r = await losses.recordChargebackLoss({ dispute });
    expect(r.loss).toMatchObject({ source: 'chargeback_lost', basis: 'simulated_issuer', amountCents: 4999, disputeId, journalEntryIds: ['LED-X-D', 'LED-X-C'], ts: '2026-12-20T12:10:00.000Z', attribution: { reasonCategory: 'fraud' } });
    expect((await losses.recordChargebackLoss({ dispute })).status).toBe('exists');
    expect((await losses.recordChargebackLoss({ dispute: { ...dispute, state: 'accepted', postings: { accepted: { ...posting, kind: 'accepted' } }, outcome: { decidedBy: 'analyst_accepted', at: '2026-12-20T12:11:00.000Z' } } })).loss).toMatchObject({ source: 'chargeback_accepted', basis: 'analyst' });
    await expect(losses.recordChargebackLoss({ dispute: { ...dispute, state: 'won' } })).rejects.toMatchObject({ code: 'not_a_loss_state' });
    await expect(losses.recordChargebackLoss({ dispute: { ...dispute, postings: { lost: { ...posting, status: 'pending' } } } })).rejects.toMatchObject({ code: 'posting_not_posted' });
  });
  it('attribution uses observable fields only', () => {
    expect(attributionOf({ checkout: { issuer: { decision: 'approved', liabilityShift: true, threeDS: 'frictionless' } }, score: { band: 'grey', factors: [] }, dispute: { reasonCategory: 'not_received' } })).toEqual({ reasonCategory: 'not_received', band: 'grey', topFactor: null, carrier: 'issuer' });
    expect(attributionOf({ checkout: null, score: null })).toEqual({ reasonCategory: null, band: null, topFactor: null, carrier: null });
  });
  it('no loss row carries an identity value beyond the payments ids and the merchant', async () => {
    await losses.writeOff({ checkoutId: 'CHK-TEST-000001', amountUsd: 10, reasonCode: 'confirmed_fraud', reviewer: R });
    expect(JSON.stringify(table('pay_losses'))).not.toMatch(/BYR-|ctok_|cfp_|adr_|dvk_|ipk_|990001|4242/);
  });
});

describe('amendments A2, A3, A12, A14', () => {
  it('A2: a terminal dispute whose follow-ups are not done (posting pending) still counts as open', async () => {
    await db.insert('pay_disputes', 'dispute_id', 'PDS-term', { disputeId: 'PDS-term', checkoutId: 'CHK-TEST-000001', state: 'lost', followUpsDone: false, postings: { lost: { status: 'pending' } } });
    await expect(losses.writeOff({ checkoutId: 'CHK-TEST-000001', amountUsd: 5, reasonCode: 'confirmed_fraud', reviewer: R })).rejects.toMatchObject({ code: 'dispute_open', status: 409 });
    expect(table('financial_ledger')).toHaveLength(0);
    await db.update('pay_disputes', 'dispute_id', 'PDS-term', { disputeId: 'PDS-term', checkoutId: 'CHK-TEST-000001', state: 'lost', followUpsDone: true, postings: { lost: { status: 'posted' } } });
    expect((await losses.writeOff({ checkoutId: 'CHK-TEST-000001', amountUsd: 5, reasonCode: 'confirmed_fraud', reviewer: R })).status).toBe('recorded');
  });
  it('A2: a refused intake (never moved money) does not block an analyst loss', async () => {
    await db.insert('pay_disputes', 'dispute_id', 'PDS-ref', { disputeId: 'PDS-ref', checkoutId: 'CHK-TEST-000001', state: 'opened', refused: 'run_mismatch', followUpsDone: true });
    expect((await losses.refund({ checkoutId: 'CHK-TEST-000001', amountUsd: 5, reasonCode: 'goodwill', reviewer: R })).status).toBe('recorded');
  });
  it('A3: one reviewerIdOf helper resolves only a token-shaped { reviewerId }', () => {
    expect(reviewerIdOf({ reviewerId: 'ana' })).toBe('ana');
    for (const r of [undefined, null, {}, { id: 'ana' }, { reviewerId: 'Ana' }, { reviewerId: 'x' }, { reviewerId: 7 }]) expect(reviewerIdOf(r)).toBeNull();
  });
  it('A12: two parallel write-offs of one checkout post one ledger pair; a parallel write-off and refund stay within the cap', async () => {
    const twice = await Promise.all([0, 1].map(() => losses.writeOff({ checkoutId: 'CHK-TEST-000001', amountUsd: 30, reasonCode: 'confirmed_fraud', reviewer: R })));
    expect(twice.map(r => r.status).sort()).toEqual(['exists', 'recorded']);
    expect(table('financial_ledger')).toHaveLength(2);
    await seedCheckout(db, { checkoutId: 'CHK-TEST-000002', eventId: 'PCE-TEST-000002' });
    const both = await Promise.allSettled([
      losses.writeOff({ checkoutId: 'CHK-TEST-000002', amountUsd: 30, reasonCode: 'confirmed_fraud', reviewer: R }),
      losses.refund({ checkoutId: 'CHK-TEST-000002', amountUsd: 30, reasonCode: 'goodwill', reviewer: R })
    ]);
    expect(both.filter(s => s.status === 'fulfilled')).toHaveLength(1);
    expect(both.find(s => s.status === 'rejected').reason).toMatchObject({ code: 'over_checkout_amount' });
    expect(table('financial_ledger')).toHaveLength(4);
    const posted = table('pay_losses').filter(l => l.checkoutId === 'CHK-TEST-000002' && l.posting?.status === 'posted');
    expect(posted.reduce((s, l) => s + l.amountCents, 0)).toBeLessThanOrEqual(4999);
  });
  it('A14: a key_conflict from the ledger is a refused posting: flagged, never retried, nothing written', async () => {
    const key = postingKeyFor('write_off', 'CHK-TEST-000001');
    await new ledgerModule.FinancialLedger().record({ type: 'FRAUD_WRITE_OFF', amount: 7, reference: key, metadata: { source: 'payments', postingKind: 'write_off', simulated: true } });
    await expect(losses.writeOff({ checkoutId: 'CHK-TEST-000001', amountUsd: 10, reasonCode: 'confirmed_fraud', reviewer: R })).rejects.toMatchObject({ code: 'key_conflict' });
    const row = table('pay_losses')[0];
    expect(row).toMatchObject({ attention: 'posting_refused:key_conflict', posting: { status: 'refused', code: 'key_conflict' } });
    await expect(losses.writeOff({ checkoutId: 'CHK-TEST-000001', amountUsd: 10, reasonCode: 'confirmed_fraud', reviewer: R })).rejects.toMatchObject({ code: 'loss_exists_conflict' });
    expect(table('financial_ledger')).toHaveLength(2);   // only the planted pair
    expect(table('risk_events')).toHaveLength(0);
    expect(audit.record).not.toHaveBeenCalled();
    expect(await losses.capacityCents({ checkout: { checkoutId: 'CHK-TEST-000001', amount: 49.99 } })).toBe(4999);   // a refused row holds no capacity
  });
});

describe('chargeback loss postings hold checkout capacity (fix round 1, I1 / A16)', () => {
  const opened = async (disputeId) => (await ledger.post({ kind: 'opened', ref: disputeId, amountCents: 4999, maxCents: 4999, simulated: true })).record;
  async function lostDispute(ref, extra = {}) {
    const disputeId = disputeIdFor(ref);
    const row = { disputeId, checkoutId: 'CHK-TEST-000001', merchantId: 'SLR-TESTONE', state: 'lost', amountCents: 4999, runId: 'PSIM-TEST', simulated: true, followUpsDone: false, postings: { opened: await opened(disputeId), lost: { kind: 'lost', postingKey: postingKeyFor('lost', disputeId), status: 'pending', amountCents: 4999 } }, ...extra };
    await db.insert('pay_disputes', 'dispute_id', disputeId, row);
    return row;
  }
  const lossRows = () => table('financial_ledger').filter(r => r.accountType === 'FRAUD_LOSS');
  it('two lost disputes on one checkout posted concurrently: one posts, the second is refused over_amount', async () => {
    const [a, b] = [await lostDispute('PDR-CAP-A'), await lostDispute('PDR-CAP-B')];
    const res = await Promise.allSettled([a, b].map(d => losses.postChargebackLoss({ dispute: d, kind: 'lost', amountCents: 4999, prior: d.postings })));
    expect(res.filter(r => r.status === 'fulfilled').map(r => r.value.status)).toEqual(['posted']);
    const refused = res.find(r => r.status === 'rejected').reason;
    expect(refused).toBeInstanceOf(PostingRefused);
    expect(refused.code).toBe('over_amount');
    expect(lossRows().reduce((s, r) => s + Math.round(r.amount * 100), 0)).toBe(4999);
  });
  it('a posted lost posting without a loss row yet holds capacity (other disputes and analyst losses see it)', async () => {
    const a = await lostDispute('PDR-CAP-C');
    const r = await losses.postChargebackLoss({ dispute: a, kind: 'lost', amountCents: 4999, prior: a.postings });
    await db.update('pay_disputes', 'dispute_id', a.disputeId, { ...a, postings: { ...a.postings, lost: r.record } });   // no loss row written yet
    const b = await lostDispute('PDR-CAP-D');
    await expect(losses.postChargebackLoss({ dispute: b, kind: 'lost', amountCents: 4999, prior: b.postings })).rejects.toMatchObject({ code: 'over_amount' });
    expect(await losses.capacityCents({ checkout: { checkoutId: 'CHK-TEST-000001', amount: 49.99 } })).toBe(0);
    expect(await losses.capacityCents({ checkout: { checkoutId: 'CHK-TEST-000001', amount: 49.99 }, exceptDisputeId: a.disputeId })).toBe(4999);   // b's pending intent holds nothing (no ledger rows)
    // once the loss row exists the amount is counted once, not twice
    await losses.recordChargebackLoss({ dispute: { ...a, postings: { ...a.postings, lost: r.record }, outcome: { decidedBy: 'simulated_issuer', at: '2026-12-20T12:10:00.000Z' } } });
    await db.delete('pay_disputes', 'dispute_id', b.disputeId);
    expect(await losses.capacityCents({ checkout: { checkoutId: 'CHK-TEST-000001', amount: 49.99 }, exceptDisputeId: a.disputeId })).toBe(4999);
    expect(await losses.capacityCents({ checkout: { checkoutId: 'CHK-TEST-000001', amount: 49.99 } })).toBe(0);
  });
  it('a refused or not-yet-written intent holds no capacity; withCheckoutLock is the shared per-checkout lock', async () => {
    const a = await lostDispute('PDR-CAP-E', { postings: undefined });
    await db.update('pay_disputes', 'dispute_id', a.disputeId, { ...a, postings: { lost: { kind: 'lost', status: 'refused', code: 'over_amount', amountCents: 4999 } } });
    expect(await losses.capacityCents({ checkout: { checkoutId: 'CHK-TEST-000001', amount: 49.99 } })).toBe(4999);
    const order = [];
    await Promise.all([
      losses.withCheckoutLock('CHK-TEST-000001', async () => { order.push('a1'); await new Promise(r => setTimeout(r, 5)); order.push('a2'); }),
      losses.withCheckoutLock('CHK-TEST-000001', async () => { order.push('b'); })
    ]);
    expect(order).toEqual(['a1', 'a2', 'b']);
  });
});

describe('final review M1 / M6: an analyst loss write-ahead intent', () => {
  const C = { checkoutId: 'CHK-TEST-000001', amount: 49.99 };
  it('M1: stores its posting key, so the run cleanup finds the ledger pair of a crash between the ledger write and the row update', async () => {
    const realUpdate = db.update;
    db.update = async (t, ...a) => { if (t === 'pay_losses') throw new Error('crash'); return realUpdate(t, ...a); };
    await expect(losses.writeOff({ checkoutId: 'CHK-TEST-000001', amountUsd: 10, reasonCode: 'confirmed_fraud', reviewer: R })).rejects.toThrow(/crash/);
    db.update = realUpdate;
    const row = table('pay_losses')[0];
    expect(row.posting).toMatchObject({ status: 'pending', postingKey: postingKeyFor('write_off', 'CHK-TEST-000001') });
    expect(table('financial_ledger')).toHaveLength(2);
    const { countRunRows, cleanupRun } = await import('../simulator/cleanup.js');
    expect(await countRunRows({ getDb: () => db, runId: 'PSIM-TEST' })).toMatchObject({ pay_losses: 1, financial_ledger: 2 });
    expect(await cleanupRun({ getDb: () => db, runId: 'PSIM-TEST' })).toMatchObject({ pay_losses: 1, financial_ledger: 2 });
    expect(table('financial_ledger')).toHaveLength(0);
  });
  it('M1: a pending row written without the key (before the fix) still leads the cleanup to its ledger rows', async () => {
    const realUpdate = db.update;
    db.update = async (t, ...a) => { if (t === 'pay_losses') throw new Error('crash'); return realUpdate(t, ...a); };
    await expect(losses.refund({ checkoutId: 'CHK-TEST-000001', amountUsd: 7, reasonCode: 'goodwill', reviewer: R })).rejects.toThrow(/crash/);
    db.update = realUpdate;
    const row = table('pay_losses')[0];
    const { postingKey: _k, ...legacyPosting } = row.posting;
    await db.update('pay_losses', 'loss_id', row.lossId, { ...row, posting: legacyPosting });
    expect(table('pay_losses')[0].posting.postingKey).toBeUndefined();
    const { cleanupRun } = await import('../simulator/cleanup.js');
    expect(await cleanupRun({ getDb: () => db, runId: 'PSIM-TEST' })).toMatchObject({ pay_losses: 1, financial_ledger: 2 });
    expect(table('financial_ledger')).toHaveLength(0);
  });
  it('M6: a pending write-off whose ledger call failed holds no capacity; one whose pair landed does', async () => {
    const realRecord = ledger._ledger().record.bind(ledger._ledger());
    ledger._ledger().record = async () => { throw new Error('ledger down'); };
    await expect(losses.writeOff({ checkoutId: 'CHK-TEST-000001', amountUsd: 20, reasonCode: 'confirmed_fraud', reviewer: R })).rejects.toThrow(/ledger down/);
    ledger._ledger().record = realRecord;
    expect(table('pay_losses')[0].posting.status).toBe('pending');
    expect(table('financial_ledger')).toHaveLength(0);
    expect(await losses.capacityCents({ checkout: C })).toBe(4999);
    // the pair lands under the row's key (a crash after the ledger write): now it holds its amount
    await ledger.post({ kind: 'write_off', ref: 'CHK-TEST-000001', amountCents: 2000, maxCents: 4999, simulated: true });
    expect(await losses.capacityCents({ checkout: C })).toBe(2999);
  });
});
