// Plan P3 Task 6 (R2, rulings 3, 4, 11, 12, 14): intake opens a dispute (SUSPENSE posting + gated case), refusals never move
// money, the sweep relinks, escalates, loses missed deadlines and applies issuer decisions, follow-ups are idempotent and
// recover from a crash, posting after a reversal or above the checkout amount is impossible.
// Amendments covered here: A1 (a failing step ends the follow-up pass), A5 (exhaustive open-state read), A11 (response
// window), A12 (postings under the per-dispute lock), A13 (loss amount = opened amount), A14 (key_conflict), A16/A17 (every
// chargeback loss through the injected LossService.postChargebackLoss).
import { describe, it, expect, vi, beforeEach } from 'vitest';
const { dbRef } = vi.hoisted(() => ({ dbRef: { current: null } }));
vi.mock('../../../shared/common/database-factory.js', () => ({ getDbOps: () => dbRef.current }));
import ledgerModule from '../../financial-platform/services/ledger.js';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { normalizeDisputeEvent } from '../../../agents/core/payment-risk/dispute-event.js';
import { isKnownReason } from '../disputes/reasons.js';
import { disputeIdFor, evidenceIdFor, disputeCaseIdFor, lossIdFor, postingKeyFor } from '../disputes/ids.js';
import { PostingRefused } from '../disputes/ledger-adapter.js';
import { DisputeService, DisputeError, LABEL_VERSION, withAttention } from '../disputes/dispute-service.js';
import { disputeEvent } from './helpers/dispute-events.js';
import { seedCheckout, buildDisputeService } from './helpers/dispute-world.js';

const T = (iso) => Date.parse(iso);
const D = disputeIdFor('PDR-TEST-000001');
let db, clock, service, evidence, decider;
const now = () => clock.t;
const ev = (over) => normalizeDisputeEvent(disputeEvent(over), { isKnownReason }).event;
const table = (t) => [...(db.tables.get(t)?.values() || [])].map(r => r.data);
const net = (account) => table('financial_ledger').filter(r => r.accountType === account).reduce((s, r) => s + (r.entryType === 'CREDIT' ? 1 : -1) * Math.round(r.amount * 100), 0);
const dispute = () => db.tables.get('pay_disputes').get(D).data;

beforeEach(async () => {
  db = fakeQueryDb();
  dbRef.current = db;
  clock = { t: T('2026-12-20T12:00:30.000Z') };
  evidence = { assemble: vi.fn(async ({ dispute: d }) => ({ evidenceId: evidenceIdFor(d.disputeId), disputeId: d.disputeId, facts: [] })) };
  decider = { decide: vi.fn(() => ({ outcome: 'won', strength: 0.8, roll: 0.1, model: 'test-decider' })) };
  ({ service } = buildDisputeService({ db, clock: now, evidence, decider }));
  await seedCheckout(db);
});

describe('intake', () => {
  it('opens: SUSPENSE posting, a gated case, evidence assembled -> evidence_due; follow-ups done; no risk event yet', async () => {
    expect(await service.intake(ev())).toEqual({ status: 'opened', disputeId: D });
    const d = dispute();
    expect(d).toMatchObject({ state: 'evidence_due', merchantId: 'SLR-TESTONE', reasonCategory: 'fraud', amountCents: 4999, caseId: disputeCaseIdFor(D), followUpsDone: true, postings: { opened: { status: 'posted', amountCents: 4999 } } });
    expect(d.stateHistory.map(h => h.action)).toEqual(['receive', 'open', 'assemble']);
    expect(net('SUSPENSE')).toBe(-4999);
    expect(net('SETTLEMENT')).toBe(4999);
    const c = table('cases')[0];
    expect(c).toMatchObject({ caseId: disputeCaseIdFor(D), type: 'payments_dispute', checkpoint: 'PAYMENTS_DISPUTE', priority: 'HIGH', status: 'OPEN', sellerId: null, entityId: D, disputeId: D, runId: 'PSIM-TEST', simulated: true });
    expect(table('risk_events')).toHaveLength(0);
    expect(evidence.assemble).toHaveBeenCalledTimes(1);
  });
  it('a redelivered event is a duplicate; another event for the same network dispute is a conflict', async () => {
    await service.intake(ev());
    expect(await service.intake(ev())).toEqual({ status: 'duplicate', disputeId: D });
    expect(await service.intake(ev({ eventId: 'PDE-TEST-000009' }))).toEqual({ status: 'rejected', code: 'dispute_conflict' });
    expect(table('financial_ledger')).toHaveLength(2);
  });
  it.each([
    ['run mismatch', () => ev({ runId: 'PSIM-OTHER' }), 'run_mismatch'],
    ['network other than the card brand', () => ev({ network: 'mastercard', reasonCode: '4837' }), 'network_mismatch'],
    ['amount above the checkout amount (over-amount)', () => ev({ amount: { value: 50, currency: 'USD' } }), 'amount_exceeds_checkout']
  ])('refuses %s without moving money', async (_n, build, code) => {
    expect(await service.intake(build())).toEqual({ status: 'rejected', code });
    expect(table('financial_ledger')).toHaveLength(0);
    expect(table('pay_disputes')).toHaveLength(0);
    expect(table('cases')).toHaveLength(0);
  });
  it('refuses a chargeback on a checkout the issuer never authorised', async () => {
    db = fakeQueryDb(); dbRef.current = db;
    ({ service } = buildDisputeService({ db, clock: now, evidence, decider }));
    await seedCheckout(db, { issuer: { decision: 'declined', responseCode: '05', threeDS: 'not_attempted', liabilityShift: false } });
    expect(await service.intake(ev())).toEqual({ status: 'rejected', code: 'checkout_not_authorized' });
  });
  it('a chargeback before its checkout is stored waits as received (no money) and opens on the sweep once it arrives', async () => {
    db = fakeQueryDb(); dbRef.current = db;
    ({ service } = buildDisputeService({ db, clock: now, evidence, decider }));
    expect(await service.intake(ev())).toEqual({ status: 'received', disputeId: D });
    await service.sweep();
    expect(dispute().state).toBe('received');
    expect(table('financial_ledger')).toHaveLength(0);
    await seedCheckout(db);
    expect((await service.sweep()).relinked).toBe(1);
    expect(dispute().state).toBe('evidence_due');
    expect(net('SUSPENSE')).toBe(-4999);
  });
  it('A11: a response window shorter than the category allows is refused (response_window): no row, no posting, no case', async () => {
    // fraud allows 20 simulated days; at one simulated day per minute the window must be >= 20 minutes.
    expect(await service.intake(ev({ dueAt: '2026-12-20T12:19:59.999Z' }))).toEqual({ status: 'rejected', code: 'response_window' });
    expect(table('pay_disputes')).toHaveLength(0);
    expect(table('financial_ledger')).toHaveLength(0);
    expect(table('cases')).toHaveLength(0);
    expect(service.status().rejectedBy).toEqual({ response_window: 1 });
    // the exact window is accepted
    expect(await service.intake(ev())).toEqual({ status: 'opened', disputeId: D });
  });
  it('A12: two parallel opens of one dispute write one ledger pair (postings run under the per-dispute lock)', async () => {
    db = fakeQueryDb({ slow: true }); dbRef.current = db;
    ({ service } = buildDisputeService({ db, clock: now, evidence, decider }));
    await seedCheckout(db);
    const results = await Promise.all([service.intake(ev()), service.intake(ev())]);
    expect(results.map(r => r.status).sort()).toEqual(['duplicate', 'opened']);
    expect(table('financial_ledger')).toHaveLength(2);
    expect(net('SUSPENSE')).toBe(-4999);
    expect(table('cases')).toHaveLength(1);
  });
});

describe('deadline sweep', () => {
  it('near due escalates the case to CRITICAL once; a missed deadline loses with a balanced loss, a loss row, both risk events, a label and a resolved case', async () => {
    await service.intake(ev());
    clock.t = T('2026-12-20T12:17:00.000Z');
    expect((await service.sweep()).escalated).toBe(1);
    expect(dispute().escalatedAt).toBe('2026-12-20T12:17:00.000Z');
    expect(table('cases')[0].priority).toBe('CRITICAL');
    expect((await service.sweep()).escalated).toBe(0);
    clock.t = T('2026-12-20T12:20:00.000Z');
    expect((await service.sweep()).missed).toBe(1);
    const d = dispute();
    expect(d).toMatchObject({ state: 'lost', outcome: { state: 'lost', decidedBy: 'deadline_missed' }, postings: { lost: { status: 'posted', amountCents: 4999 } }, lossId: lossIdFor('chargeback_lost', D), riskEvent: 'written', caseResolved: true, followUpsDone: true });
    expect(d.label).toEqual({ version: LABEL_VERSION, outcome: 'lost', reasonCategory: 'fraud', fraudReason: true, decidedBy: 'deadline_missed', labeledAt: '2026-12-20T12:20:00.000Z' });
    expect(net('SUSPENSE')).toBe(0);
    expect(net('FRAUD_LOSS')).toBe(-4999);
    expect((await new ledgerModule.FinancialLedger().reconcile()).balanced).toBe(true);
    expect(table('pay_losses')).toEqual([expect.objectContaining({ source: 'chargeback_lost', basis: 'deadline_missed', amountCents: 4999 })]);
    expect(table('risk_events').map(r => r.eventType).sort()).toEqual(['DISPUTE_LOST', 'LOSS_POSTED']);
    for (const r of table('risk_events')) { expect(r.merchantId).toBe('SLR-TESTONE'); expect(Object.keys(r)).not.toContain('sellerId'); }
    expect(table('cases')[0]).toMatchObject({ status: 'RESOLVED', resolution: 'DISPUTE_LOST' });
    await service.sweep();
    await service.sweep();
    expect(table('financial_ledger')).toHaveLength(4);   // no second posting, ever
  });
  it('a failed case write during escalation stores no escalatedAt; the next sweep escalates again', async () => {
    await service.intake(ev());
    const real = db.update;
    let fail = true;
    db.update = async (t, ...a) => { if (t === 'cases' && fail) { fail = false; throw new Error('db down'); } return real(t, ...a); };
    clock.t = T('2026-12-20T12:17:00.000Z');
    expect(await service.sweep()).toMatchObject({ escalated: 1, failed: 1 });
    expect(dispute().escalatedAt).toBeNull();
    expect(table('cases')[0].priority).toBe('HIGH');
    clock.t = T('2026-12-20T12:18:00.000Z');
    expect((await service.sweep()).escalated).toBe(1);
    expect(dispute().escalatedAt).toBe('2026-12-20T12:18:00.000Z');
    expect(table('cases')[0].priority).toBe('CRITICAL');
  });
  it('applies the injected issuer decision after the decision delay: won reverses SUSPENSE with no loss and no DISPUTE_LOST', async () => {
    await service.intake(ev());
    await db.update('pay_disputes', 'dispute_id', D, { ...dispute(), state: 'submitted', submission: { reviewerId: 'ana', at: '2026-12-20T12:05:00.000Z', citedFactIds: [], decisionDueAt: '2026-12-20T12:10:00.000Z' } });
    clock.t = T('2026-12-20T12:09:00.000Z');
    expect((await service.sweep()).decided).toBe(0);
    clock.t = T('2026-12-20T12:10:00.000Z');
    expect((await service.sweep()).decided).toBe(1);
    expect(decider.decide).toHaveBeenCalledWith(expect.objectContaining({ dispute: expect.objectContaining({ disputeId: D }) }));
    expect(dispute()).toMatchObject({ state: 'won', outcome: { decidedBy: 'simulated_issuer', strength: 0.8, roll: 0.1, model: 'test-decider' }, postings: { won: { status: 'posted' } }, label: { outcome: 'won', fraudReason: true } });
    for (const a of ['SUSPENSE', 'SETTLEMENT']) expect(net(a)).toBe(0);
    expect(table('pay_losses')).toHaveLength(0);
    expect(table('risk_events')).toHaveLength(0);
    expect(table('cases')[0]).toMatchObject({ status: 'RESOLVED', resolution: 'DISPUTE_WON' });
  });
  it('a lost decision posts the loss with the simulated basis', async () => {
    decider.decide.mockReturnValue({ outcome: 'lost', strength: 0.1, roll: 0.9, model: 'test-decider' });
    await service.intake(ev());
    await db.update('pay_disputes', 'dispute_id', D, { ...dispute(), state: 'submitted', submission: { decisionDueAt: '2026-12-20T12:00:00.000Z', citedFactIds: [] } });
    await service.sweep();
    expect(dispute()).toMatchObject({ state: 'lost', outcome: { decidedBy: 'simulated_issuer' } });
    expect(table('pay_losses')[0]).toMatchObject({ basis: 'simulated_issuer' });
  });
  it('without a decider a submitted dispute waits (counted), money untouched', async () => {
    ({ service } = buildDisputeService({ db, clock: now, evidence, decider: null }));
    await service.intake(ev());
    await db.update('pay_disputes', 'dispute_id', D, { ...dispute(), state: 'submitted', submission: { decisionDueAt: '2026-12-20T12:00:00.000Z', citedFactIds: [] } });
    await service.sweep();
    expect(dispute().state).toBe('submitted');
    expect(service.status().awaitingIssuer).toBe(1);
    expect(table('financial_ledger')).toHaveLength(2);
  });
  it('A5: the open-state read is exhaustive: the oldest open dispute behind 1,000 newer ones still loses its missed deadline', async () => {
    // maxScan 10: a newest-first window of maxScan rows (the plan's read) would never see the oldest dispute.
    ({ service } = buildDisputeService({ db, clock: now, evidence, decider, config: { maxScan: 10 } }));
    await service.intake(ev());
    for (let i = 0; i < 1000; i++) {
      const id = `PDS-filler-${String(i).padStart(4, '0')}`;
      await db.insert('pay_disputes', 'dispute_id', id, { disputeId: id, checkoutId: 'CHK-TEST-000001', runId: 'PSIM-TEST', simulated: true, state: 'evidence_due', dueAt: '2027-01-30T00:00:00.000Z', dayMs: 60000, followUpsDone: true, refused: null, postings: {} });
    }
    clock.t = T('2026-12-20T12:21:00.000Z');
    const out = await service.sweep();
    expect(out).toMatchObject({ scanned: 10, missed: 1, truncated: true });
    expect(db.calls.filter(c => c.op === 'query' && c.table === 'pay_disputes' && /state' IN/.test(c.where)).map(c => c.limit)).toEqual([1000, 2000]);
    expect(dispute()).toMatchObject({ state: 'lost', followUpsDone: true });
  });
  it('maxScan bounds one sweep (deadline-first, truncated flagged); the next sweep takes the rest', async () => {
    ({ service } = buildDisputeService({ db, clock: now, evidence, decider, config: { maxScan: 1 } }));
    await seedCheckout(db, { checkoutId: 'CHK-TEST-000002', eventId: 'PCE-TEST-000002' });
    await service.intake(ev());
    await service.intake(ev({ eventId: 'PDE-TEST-000002', disputeRef: 'PDR-TEST-000002', checkoutId: 'CHK-TEST-000002' }));
    clock.t = T('2026-12-20T12:21:00.000Z');
    expect(await service.sweep()).toMatchObject({ scanned: 1, missed: 1, truncated: true });
    expect(await service.sweep()).toMatchObject({ scanned: 1, missed: 1, truncated: false });
    expect(table('pay_disputes').map(d => d.state)).toEqual(['lost', 'lost']);
    expect(net('FRAUD_LOSS')).toBe(-9998);
  });
});

describe('money safety through the service', () => {
  it('a ledger failure leaves the posting pending; the next sweep posts it exactly once', async () => {
    await service.intake(ev());
    const real = db.insert;
    let fail = true;
    db.insert = async (t, ...a) => { if (t === 'financial_ledger' && fail) { fail = false; throw new Error('db down'); } return real(t, ...a); };
    clock.t = T('2026-12-20T12:21:00.000Z');
    await service.sweep();
    db.insert = real;
    expect(dispute()).toMatchObject({ state: 'lost', followUpsDone: false, postings: { lost: { status: 'pending' } } });
    await service.sweep();
    expect(dispute()).toMatchObject({ followUpsDone: true, postings: { lost: { status: 'posted' } } });
    expect(table('financial_ledger')).toHaveLength(4);
    expect(net('SUSPENSE')).toBe(0);
  });
  it('A1: a failing loss posting ends the pass: no DISPUTE_LOST, no label, no loss row, case not resolved until it posts', async () => {
    await service.intake(ev());
    const real = db.insert;
    db.insert = async (t, ...a) => { if (t === 'financial_ledger') throw new Error('db down'); return real(t, ...a); };
    clock.t = T('2026-12-20T12:21:00.000Z');
    await service.sweep();
    await service.sweep();   // still failing: retried, still nothing downstream
    expect(dispute()).toMatchObject({ state: 'lost', followUpsDone: false, label: null, riskEvent: null, lossId: null, caseResolved: false, postings: { lost: { status: 'pending' } } });
    expect(table('risk_events')).toHaveLength(0);
    expect(table('pay_losses')).toHaveLength(0);
    expect(table('cases')[0].status).not.toBe('RESOLVED');
    expect(service.status().lastFailureCode).toMatch(/^posting_lost:/);
    db.insert = real;
    await service.sweep();
    expect(dispute()).toMatchObject({ followUpsDone: true, riskEvent: 'written', caseResolved: true, label: { outcome: 'lost' } });
    expect(table('risk_events').map(r => r.eventType).sort()).toEqual(['DISPUTE_LOST', 'LOSS_POSTED']);
  });
  it('A1: a step that throws after the posting does not write back a stale row (the posted record survives)', async () => {
    await service.intake(ev());
    const realRecord = service.losses.recordChargebackLoss.bind(service.losses);
    let fail = true;
    service.losses.recordChargebackLoss = async (x) => { if (fail) { fail = false; throw new Error('loss db down'); } return realRecord(x); };
    clock.t = T('2026-12-20T12:21:00.000Z');
    await service.sweep();
    expect(dispute()).toMatchObject({ followUpsDone: false, lossId: null, label: null, riskEvent: null, postings: { lost: { status: 'posted' } } });
    await service.sweep();
    expect(dispute()).toMatchObject({ followUpsDone: true, lossId: lossIdFor('chargeback_lost', D), postings: { lost: { status: 'posted' } } });
    expect(table('financial_ledger')).toHaveLength(4);
    expect(table('pay_losses')).toHaveLength(1);
  });
  it('posting after a reversal is impossible: a won dispute cannot be lost, and a forced loss posting is refused', async () => {
    await service.intake(ev());
    await db.update('pay_disputes', 'dispute_id', D, { ...dispute(), state: 'submitted', submission: { decisionDueAt: '2026-12-20T12:00:00.000Z', citedFactIds: [] } });
    await service.sweep();
    const won = dispute();
    expect(won.state).toBe('won');
    await expect(service._terminal(won, 'deadline_missed', { actor: 'system', outcome: {} })).rejects.toMatchObject({ code: 'invalid_transition' });
    const forced = await service._ensurePosting({ ...won, state: 'lost' }, 'lost');
    expect(forced.postings.lost).toMatchObject({ status: 'refused', code: 'already_reversed' });
    expect(table('financial_ledger')).toHaveLength(4);
    expect(net('FRAUD_LOSS')).toBe(0);
  });
  it('over-amount across sources: a refund already posted makes the chargeback loss posting refused (flagged), never posted', async () => {
    await service.intake(ev());
    await db.insert('pay_losses', 'loss_id', 'PLS-refund', { lossId: 'PLS-refund', source: 'refund', checkoutId: 'CHK-TEST-000001', amountCents: 4999, posting: { status: 'posted' }, runId: 'PSIM-TEST', simulated: true });
    clock.t = T('2026-12-20T12:21:00.000Z');
    await service.sweep();
    expect(dispute()).toMatchObject({ state: 'lost', attention: 'posting_refused:over_amount', postings: { lost: { status: 'refused', code: 'over_amount' } }, followUpsDone: true });
    expect(net('FRAUD_LOSS')).toBe(0);
    expect(table('pay_losses')).toHaveLength(1);
  });
  it('A13: a loss amount that differs from the posted opened amount is refused with a code and flagged; nothing posted', async () => {
    await service.intake(ev());
    const d = dispute();
    await db.update('pay_disputes', 'dispute_id', D, { ...d, postings: { ...d.postings, opened: { ...d.postings.opened, amountCents: 4000 } } });
    const spy = vi.spyOn(service.losses, 'postChargebackLoss');
    clock.t = T('2026-12-20T12:21:00.000Z');
    await service.sweep();
    expect(dispute()).toMatchObject({ state: 'lost', attention: 'posting_refused:loss_amount_mismatch', postings: { lost: { status: 'refused', code: 'loss_amount_mismatch' } }, followUpsDone: true });
    expect(spy).not.toHaveBeenCalled();
    expect(net('FRAUD_LOSS')).toBe(0);
    expect(table('financial_ledger')).toHaveLength(2);
  });
  it('A14: a foreign pair under the loss posting key is key_conflict: refused, flagged, never retried', async () => {
    await service.intake(ev());
    await new ledgerModule.FinancialLedger().record({ type: 'LOAN_REPAYMENT', amount: 49.99, reference: postingKeyFor('lost', D) });
    const spy = vi.spyOn(service.losses, 'postChargebackLoss');
    clock.t = T('2026-12-20T12:21:00.000Z');
    await service.sweep();
    expect(dispute()).toMatchObject({ state: 'lost', attention: 'posting_refused:key_conflict', postings: { lost: { status: 'refused', code: 'key_conflict' } }, followUpsDone: true, lossId: null });
    await service.sweep();
    await service.sweep();
    expect(spy).toHaveBeenCalledTimes(1);
    expect(table('financial_ledger')).toHaveLength(4);   // 2 opened + the planted pair; nothing of ours under the key
    expect(net('FRAUD_LOSS')).toBe(0);
    expect(table('pay_losses')).toHaveLength(0);
  });
  it('A14: a key_conflict on the opening posting is refused and flagged at intake, never retried by the sweep', async () => {
    await new ledgerModule.FinancialLedger().record({ type: 'LOAN_REPAYMENT', amount: 49.99, reference: postingKeyFor('opened', D) });
    expect(await service.intake(ev())).toEqual({ status: 'opened', disputeId: D });
    expect(dispute()).toMatchObject({ attention: 'posting_refused:key_conflict', postings: { opened: { status: 'refused', code: 'key_conflict' } } });
    await service.sweep();
    expect(table('financial_ledger')).toHaveLength(2);
    expect(net('SUSPENSE')).toBe(0);
  });
  it('A16/A17: every chargeback loss goes through the injected LossService.postChargebackLoss (never a post of its own)', async () => {
    const built = buildDisputeService({ db, clock: now, evidence, decider });
    expect(built.service.losses).toBe(built.losses);
    await built.service.intake(ev());
    const spy = vi.spyOn(built.losses, 'postChargebackLoss').mockImplementationOnce(async () => { throw new PostingRefused('over_amount'); });
    clock.t = T('2026-12-20T12:21:00.000Z');
    await built.service.sweep();
    expect(spy).toHaveBeenCalledWith(expect.objectContaining({ kind: 'lost', amountCents: 4999, dispute: expect.objectContaining({ disputeId: D }) }));
    expect(dispute()).toMatchObject({ postings: { lost: { status: 'refused', code: 'over_amount' } } });
    expect(net('FRAUD_LOSS')).toBe(0);   // capacity was free: only the injected service's refusal stopped it
    expect(() => new DisputeService({ getDb: () => db, ledger: built.ledger })).toThrow(/losses/);
  });
  it('an analyst acceptance posts through the LossService with the analyst basis; no DISPUTE_LOST', async () => {
    await service.intake(ev());
    await service.withLock(D, () => service._terminal(dispute(), 'accept', { actor: 'analyst', outcome: { state: 'accepted', decidedBy: 'analyst_accepted', at: '2026-12-20T12:01:00.000Z', reviewerId: 'ana' } }));
    expect(dispute()).toMatchObject({ state: 'accepted', postings: { accepted: { status: 'posted', amountCents: 4999 } }, lossId: lossIdFor('chargeback_accepted', D), followUpsDone: true, label: { outcome: 'accepted', decidedBy: 'analyst_accepted' } });
    expect(table('pay_losses')[0]).toMatchObject({ source: 'chargeback_accepted', basis: 'analyst' });
    expect(table('risk_events').map(r => r.eventType)).toEqual(['LOSS_POSTED']);
    expect(table('cases')[0]).toMatchObject({ status: 'RESOLVED', resolution: 'DISPUTE_ACCEPTED' });
    expect(net('SUSPENSE')).toBe(0);
  });
  it('an analyst-only move by the system is refused (actor mismatch)', async () => {
    await service.intake(ev());
    await expect(service._terminal(dispute(), 'accept', { actor: 'system', outcome: {} })).rejects.toBeInstanceOf(DisputeError);
  });
  it('run cleanup counts and deletes the run dispute cases (and only those); a non-simulated dispute case refuses it', async () => {
    const { countRunRows, cleanupRun } = await import('../simulator/cleanup.js');
    await service.intake(ev());
    clock.t = T('2026-12-20T12:21:00.000Z');
    await service.sweep();
    await db.insert('cases', 'case_id', 'CASE-OTHER', { caseId: 'CASE-OTHER', type: 'trust_safety', runId: 'PSIM-TEST', simulated: true });
    expect(await countRunRows({ getDb: () => db, runId: 'PSIM-TEST' })).toMatchObject({ cases: 1, pay_disputes: 1, pay_losses: 1, financial_ledger: 4, risk_events: 2 });
    const deleted = await cleanupRun({ getDb: () => db, runId: 'PSIM-TEST' });
    expect(deleted).toMatchObject({ cases: 1, pay_disputes: 1, financial_ledger: 4 });
    expect(Object.keys(deleted).sort()).toEqual(Object.keys(await countRunRows({ getDb: () => db, runId: 'PSIM-TEST' })).sort());
    expect(table('cases').map(c => c.caseId)).toEqual(['CASE-OTHER']);
    expect(table('financial_ledger')).toHaveLength(0);
    await db.insert('cases', 'case_id', 'CASE-PAY-REAL', { caseId: 'CASE-PAY-REAL', type: 'payments_dispute', runId: 'PSIM-TEST', simulated: false });
    await expect(cleanupRun({ getDb: () => db, runId: 'PSIM-TEST' })).rejects.toMatchObject({ code: 'not_simulated' });
    expect(table('cases')).toHaveLength(2);
  });
  it('sweep is single-flight', async () => {
    const a = service.sweep();
    const b = service.sweep();
    expect(a).toBe(b);
    await a;
  });
});

describe('fix round 1 (review I1-I3)', () => {
  const plantSingle = (key) => db.insert('financial_ledger', 'entry_id', `LED-PLANT-${key}`, { entryId: `LED-PLANT-${key}`, ledgerEntryGroup: 'LED-PLANT', accountType: 'SUSPENSE', entryType: 'DEBIT', amount: 49.99, transactionType: 'DISPUTE_LOSS', reference: key, metadata: { source: 'payments', simulated: true } });
  const caseRow = () => table('cases')[0];

  it('I1: a final refusal (over_amount) records lost, DISPUTE_LOST and the label, but keeps the case open at CRITICAL with the code', async () => {
    await service.intake(ev());
    await db.insert('pay_losses', 'loss_id', 'PLS-refund', { lossId: 'PLS-refund', source: 'refund', checkoutId: 'CHK-TEST-000001', amountCents: 4999, posting: { status: 'posted' }, runId: 'PSIM-TEST', simulated: true });
    clock.t = T('2026-12-20T12:21:00.000Z');
    await service.sweep();
    expect(dispute()).toMatchObject({ state: 'lost', followUpsDone: true, riskEvent: 'written', caseResolved: false, label: { outcome: 'lost' }, attention: 'posting_refused:over_amount' });
    expect(caseRow()).toMatchObject({ status: 'OPEN', priority: 'CRITICAL', resolution: null, attention: 'posting_refused:over_amount' });
    expect(table('risk_events').map(r => r.eventType)).toEqual(['DISPUTE_LOST']);
    const n = table('financial_ledger').length;
    await service.sweep();
    expect(table('financial_ledger')).toHaveLength(n);
    expect(dispute().followUpsDone).toBe(true);
    expect(caseRow().status).toBe('OPEN');
  });
  it('I1: an imbalanced loss posting is recorded the same way (final, case open at CRITICAL)', async () => {
    await service.intake(ev());
    await plantSingle(postingKeyFor('lost', D));
    clock.t = T('2026-12-20T12:21:00.000Z');
    await service.sweep();
    expect(dispute()).toMatchObject({ state: 'lost', followUpsDone: true, label: { outcome: 'lost' }, riskEvent: 'written', attention: 'ledger_imbalanced', postings: { lost: { status: 'imbalanced' } }, caseResolved: false });
    expect(caseRow()).toMatchObject({ status: 'OPEN', priority: 'CRITICAL', resolution: null, attention: 'ledger_imbalanced' });
  });
  it('I1: a key_conflict on the loss posting keeps the case open too; a posted outcome resolves it', async () => {
    await service.intake(ev());
    await new ledgerModule.FinancialLedger().record({ type: 'LOAN_REPAYMENT', amount: 49.99, reference: postingKeyFor('lost', D) });
    clock.t = T('2026-12-20T12:21:00.000Z');
    await service.sweep();
    expect(caseRow()).toMatchObject({ status: 'OPEN', priority: 'CRITICAL', resolution: null, attention: 'posting_refused:key_conflict' });
    expect(dispute().followUpsDone).toBe(true);
  });
  it('I2: key_conflict (opened) then opened_not_posted keeps the first code; both are listed', async () => {
    await new ledgerModule.FinancialLedger().record({ type: 'LOAN_REPAYMENT', amount: 49.99, reference: postingKeyFor('opened', D) });
    await service.intake(ev());
    clock.t = T('2026-12-20T12:21:00.000Z');
    await service.sweep();
    expect(dispute()).toMatchObject({ attention: 'posting_refused:key_conflict', attentionCodes: ['posting_refused:key_conflict', 'posting_refused:opened_not_posted'], postings: { lost: { status: 'refused', code: 'opened_not_posted' } } });
    expect(caseRow()).toMatchObject({ status: 'OPEN', attention: 'posting_refused:key_conflict' });
  });
  it('I2: ledger_imbalanced (opened) then a terminal refusal keeps ledger_imbalanced first', async () => {
    await plantSingle(postingKeyFor('opened', D));
    await service.intake(ev());
    expect(dispute().attention).toBe('ledger_imbalanced');
    clock.t = T('2026-12-20T12:21:00.000Z');
    await service.sweep();
    expect(dispute()).toMatchObject({ attention: 'ledger_imbalanced', attentionCodes: ['ledger_imbalanced', 'posting_refused:opened_not_posted'] });
  });
  it('I2: a posting code then assemble_failed keeps the posting code first', async () => {
    evidence.assemble.mockRejectedValue(new Error('builder down'));
    ({ service } = buildDisputeService({ db, clock: now, evidence, decider, config: { maxAssembleAttempts: 1 } }));
    await new ledgerModule.FinancialLedger().record({ type: 'LOAN_REPAYMENT', amount: 49.99, reference: postingKeyFor('opened', D) });
    await service.intake(ev());
    expect(dispute()).toMatchObject({ state: 'opened', attention: 'posting_refused:key_conflict', attentionCodes: ['posting_refused:key_conflict', 'assemble_failed'] });
  });
  it('I2: attentionCodes are deduplicated and bounded to 10; attention is never overwritten', () => {
    let row = { attention: null, attentionCodes: [] };
    for (let i = 0; i < 15; i++) row = withAttention(row, `code_${String.fromCharCode(97 + i)}`);
    row = withAttention(row, 'code_a');
    expect(row.attention).toBe('code_a');
    expect(row.attentionCodes).toHaveLength(10);
    expect(new Set(row.attentionCodes).size).toBe(10);
    expect(withAttention({}, 'x')).toEqual({ attention: 'x', attentionCodes: ['x'] });
  });
  it('I3: a checkout whose issuer result has not arrived waits as received (no money, no case), at intake and on relink; it opens once the result is approved', async () => {
    db = fakeQueryDb(); dbRef.current = db;
    ({ service } = buildDisputeService({ db, clock: now, evidence, decider }));
    expect(await service.intake(ev())).toEqual({ status: 'received', disputeId: D });   // no checkout yet
    await seedCheckout(db, { issuer: null });
    await service.sweep();   // relink: the checkout exists, its issuer result does not
    expect(dispute()).toMatchObject({ state: 'received', refused: null });
    expect(table('financial_ledger')).toHaveLength(0);
    expect(table('cases')).toHaveLength(0);
    const c = db.tables.get('pay_checkouts').get('CHK-TEST-000001').data;
    await db.update('pay_checkouts', 'checkout_id', c.checkoutId, { ...c, issuer: { eventId: 'PIE-TEST-000001', ts: '2026-12-10T12:00:02.000Z', decision: 'approved', responseCode: '00', threeDS: 'challenge_passed', liabilityShift: false } });
    expect((await service.sweep()).relinked).toBe(1);
    expect(dispute().state).toBe('evidence_due');
    expect(net('SUSPENSE')).toBe(-4999);
  });
  it('I3: at intake a stored checkout without an issuer result gives received; a final non-approved result on relink refuses', async () => {
    db = fakeQueryDb(); dbRef.current = db;
    ({ service } = buildDisputeService({ db, clock: now, evidence, decider }));
    await seedCheckout(db, { issuer: null });
    expect(await service.intake(ev())).toEqual({ status: 'received', disputeId: D });
    const c = db.tables.get('pay_checkouts').get('CHK-TEST-000001').data;
    await db.update('pay_checkouts', 'checkout_id', c.checkoutId, { ...c, issuer: { eventId: 'PIE-TEST-000001', ts: '2026-12-10T12:00:02.000Z', decision: 'declined', responseCode: '05', threeDS: 'not_attempted', liabilityShift: false } });
    await service.sweep();
    expect(dispute()).toMatchObject({ state: 'received', refused: 'checkout_not_authorized' });
    expect(table('financial_ledger')).toHaveLength(0);
  });
});

describe('final review M2: one chargeback per checkout', () => {
  const second = (over = {}) => ev({ eventId: 'PDE-TEST-000002', disputeRef: 'PDR-TEST-000002', ...over });
  it('a second reference on the same checkout is refused at intake (no row, no posting, no case); a refused first one does not block', async () => {
    expect((await service.intake(ev())).status).toBe('opened');
    expect(await service.intake(second())).toEqual({ status: 'rejected', code: 'duplicate_checkout_dispute' });
    expect(table('pay_disputes')).toHaveLength(1);
    expect(table('financial_ledger')).toHaveLength(2);
    expect(table('cases')).toHaveLength(1);
    expect(net('SUSPENSE')).toBe(-4999);
    expect(service.status().rejectedBy.duplicate_checkout_dispute).toBe(1);
    await db.update('pay_disputes', 'dispute_id', D, { ...dispute(), refused: 'run_mismatch' });
    expect((await service.intake(second())).status).toBe('opened');
  });
  it('two references on one checkout arriving together: exactly one is stored and moves money', async () => {
    const res = await Promise.all([service.intake(ev()), service.intake(second())]);
    expect(res.map(r => r.status).sort()).toEqual(['opened', 'rejected']);
    expect(res.find(r => r.status === 'rejected').code).toBe('duplicate_checkout_dispute');
    expect(table('pay_disputes')).toHaveLength(1);
    expect(table('financial_ledger')).toHaveLength(2);
  });
  it('a second received row on the same checkout (stored before the check existed) is refused on relink; the other opens', async () => {
    db = fakeQueryDb(); dbRef.current = db;
    ({ service } = buildDisputeService({ db, clock: now, evidence, decider }));
    expect((await service.intake(ev())).status).toBe('received');
    const D2 = disputeIdFor('PDR-TEST-000002');
    await db.insert('pay_disputes', 'dispute_id', D2, { ...dispute(), disputeId: D2, disputeRef: 'PDR-TEST-000002', eventId: 'PDE-TEST-000002' });
    await seedCheckout(db);
    expect((await service.sweep()).relinked).toBe(1);
    const rows = table('pay_disputes');
    expect(rows.filter(r => r.refused === 'duplicate_checkout_dispute')).toHaveLength(1);
    expect(rows.filter(r => r.state === 'evidence_due' && !r.refused)).toHaveLength(1);
    expect(table('financial_ledger')).toHaveLength(2);
    expect(net('SUSPENSE')).toBe(-4999);
  });
});

describe('final review M5: received rows never starve the sweep', () => {
  it('stale received rows sort after deadlines and decisions: with maxScan 1 a missed deadline is reached first', async () => {
    await service.intake(ev());   // opened -> evidence_due on CHK-TEST-000001
    for (const i of [3, 4]) {   // two received rows whose checkouts never arrive, due EARLIER than the open dispute
      await service.intake(ev({ eventId: `PDE-TEST-00000${i}`, disputeRef: `PDR-TEST-00000${i}`, checkoutId: `CHK-NONE-00000${i}`, openedAt: '2026-12-20T11:00:00.000Z', dueAt: '2026-12-20T11:20:00.000Z' }));
    }
    expect(table('pay_disputes').filter(d => d.state === 'received')).toHaveLength(2);
    ({ service } = buildDisputeService({ db, clock: now, evidence, decider, config: { maxScan: 1 } }));
    clock.t = T('2026-12-20T12:21:00.000Z');
    expect(await service.sweep()).toMatchObject({ scanned: 1, missed: 1, truncated: true });
    expect(dispute()).toMatchObject({ state: 'lost' });
  });
  it('sweepOrder: unfinished linked rows, then open rows by deadline, then received rows', async () => {
    const { sweepOrder } = await import('../disputes/dispute-service.js');
    const rows = [
      { disputeId: 'r', state: 'received', followUpsDone: false, dueAt: '2026-01-01' },
      { disputeId: 'o', state: 'evidence_due', followUpsDone: true, dueAt: '2026-02-01' },
      { disputeId: 'u', state: 'lost', followUpsDone: false, dueAt: '2026-03-01' }
    ];
    expect([...rows].sort(sweepOrder).map(r => r.disputeId)).toEqual(['u', 'o', 'r']);
  });
});
