// Plan P3 Task 9 (R2, rulings 6, 7, 15): analyst actions need a token-resolved reviewer, an exact packet version and a
// passing packet; submission is analyst-initiated and before the deadline; the simulated issuer decides from the submitted
// packet's cited facts; acceptance posts the loss; every action is audited with codes only; outcomes become labels.
// Amendments A3 (one reviewerIdOf), A12/A14/A16 (postings only through the service paths; key_conflict is a refused
// posting with attention), A18 (every analyst action runs under withLock(disputeId): parallel actions give one outcome).
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'fs';
const { dbRef } = vi.hoisted(() => ({ dbRef: { current: null } }));
vi.mock('../../../shared/common/database-factory.js', () => ({ getDbOps: () => dbRef.current }));
import ledgerModule from '../../financial-platform/services/ledger.js';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { normalizeDisputeEvent } from '../../../agents/core/payment-risk/dispute-event.js';
import { citedFactIds } from '../../../agents/core/payment-risk/representment.js';
import { isKnownReason } from '../disputes/reasons.js';
import { EvidenceBuilder } from '../disputes/evidence.js';
import { ACCEPT_REASONS } from '../disputes/dispute-service.js';
import { createSimulatedIssuerDecider, decisionRoll, winProbability } from '../simulator/issuer-decision.js';
import { disputeIdFor, evidenceIdFor, postingKeyFor } from '../disputes/ids.js';
import { disputeEvent } from './helpers/dispute-events.js';
import { seedCheckout, buildDisputeService, IDENTITY_RE } from './helpers/dispute-world.js';

const ANA = { reviewerId: 'ana' };
const D = disputeIdFor('PDR-TEST-000001');
let db, clock, service, audit;
const now = () => clock.t;
const at = (iso) => { clock.t = Date.parse(iso); };
const dispute = () => db.tables.get('pay_disputes').get(D).data;
const evidence = () => db.tables.get('pay_dispute_evidence').get(evidenceIdFor(D)).data;
const table = (t) => [...(db.tables.get(t)?.values() || [])].map(r => r.data);
beforeEach(async () => {
  db = fakeQueryDb();
  dbRef.current = db;
  clock = { t: Date.parse('2026-12-20T12:00:30.000Z') };
  audit = { record: vi.fn(async () => {}) };
  ({ service } = buildDisputeService({ db, clock: now, evidence: new EvidenceBuilder({ getDb: () => db }), decider: createSimulatedIssuerDecider(), audit }));
  await seedCheckout(db);
  await service.intake(normalizeDisputeEvent(disputeEvent(), { isKnownReason }).event);
});

describe('approve and submit, then the simulated issuer decides', () => {
  it('records the reviewer from the token, recomputes strength from the cited facts and labels the outcome', async () => {
    expect(await service.approvePacket({ disputeId: D, packetVersion: 1, reviewer: ANA })).toEqual({ packetVersion: 1, approvedBy: 'ana' });
    expect(table('cases')[0].status).toBe('IN_REVIEW');
    at('2026-12-20T12:02:00.000Z');
    const s = await service.submit({ disputeId: D, packetVersion: 1, reviewer: { reviewerId: 'bob' } });
    expect(s).toEqual({ state: 'submitted', decisionDueAt: '2026-12-20T12:07:00.000Z' });
    const sub = dispute().submission;
    expect(sub).toMatchObject({ reviewerId: 'bob', approvedBy: 'ana', packetVersion: 1, packetSource: 'manual', citedFactIds: citedFactIds(evidence().packet) });
    expect(sub.strength).toBe(evidence().manualStrength);
    at('2026-12-20T12:07:00.000Z');
    await service.sweep();
    const d = dispute();
    const expectWin = decisionRoll(D) < winProbability(sub.strength);
    expect(d.state).toBe(expectWin ? 'won' : 'lost');
    expect(d.outcome).toMatchObject({ decidedBy: 'simulated_issuer', strength: sub.strength, model: 'sim-issuer-decision-v1' });
    expect(d.label).toMatchObject({ outcome: d.state, decidedBy: 'simulated_issuer', fraudReason: true });
    expect(audit.record.mock.calls.map(c => c[0].type)).toEqual(['payments.dispute_packet_reviewed', 'payments.dispute_submitted']);
    expect(audit.record.mock.calls.map(c => c[0].actor)).toEqual(['ana', 'bob']);
    expect(JSON.stringify(audit.record.mock.calls)).not.toMatch(IDENTITY_RE);
  });
  it('the decision uses the SUBMITTED packet: citing nothing favorable gives strength 0', async () => {
    const amountOnly = { sections: [{ heading: 'Order', claims: [{ text: 'Order amount: $49.99.', cites: ['F12'] }] }] };
    expect(await service.editPacket({ disputeId: D, packetVersion: 1, sections: amountOnly.sections, reviewer: ANA })).toEqual({ packetVersion: 2 });
    await service.approvePacket({ disputeId: D, packetVersion: 2, reviewer: ANA });
    await service.submit({ disputeId: D, packetVersion: 2, reviewer: ANA });
    expect(dispute().submission).toMatchObject({ strength: 0, citedFactIds: ['F12'], packetSource: 'edit' });
  });
  it('nothing automatic submits: an approved packet stays evidence_due through sweeps until an analyst submits', async () => {
    await service.approvePacket({ disputeId: D, packetVersion: 1, reviewer: ANA });
    for (const t of ['2026-12-20T12:05:00.000Z', '2026-12-20T12:10:00.000Z', '2026-12-20T12:19:00.000Z']) { at(t); await service.sweep(); }
    expect(dispute()).toMatchObject({ state: 'evidence_due', submission: null });
  });
});

describe('guards', () => {
  it.each(['approvePacket', 'editPacket', 'declineDraft', 'submit', 'accept'])('forged reviewer: %s refuses a missing or malformed reviewer before any change', async (m) => {
    for (const reviewer of [undefined, null, {}, { reviewerId: '' }, { reviewerId: 'Admin Token' }, { id: 'ana' }]) {
      await expect(service[m]({ disputeId: D, packetVersion: 1, sections: [], reasonCode: 'confirmed_fraud', reviewer })).rejects.toMatchObject({ code: 'reviewer_required', status: 401 });
    }
    expect(dispute().state).toBe('evidence_due');
    expect(evidence().packet).toMatchObject({ version: 1, approvedBy: null });
    expect(audit.record).not.toHaveBeenCalled();
  });
  it('exact packet version; one approval; submit needs an approved packet; unknown dispute is 404', async () => {
    await expect(service.approvePacket({ disputeId: D, packetVersion: 2, reviewer: ANA })).rejects.toMatchObject({ code: 'packet_version_mismatch', status: 409 });
    await expect(service.submit({ disputeId: D, packetVersion: 1, reviewer: ANA })).rejects.toMatchObject({ code: 'packet_not_approved' });
    await service.approvePacket({ disputeId: D, packetVersion: 1, reviewer: ANA });
    await expect(service.approvePacket({ disputeId: D, packetVersion: 1, reviewer: ANA })).rejects.toMatchObject({ code: 'packet_already_approved' });
    await expect(service.approvePacket({ disputeId: 'PDS-' + 'a'.repeat(20), packetVersion: 1, reviewer: ANA })).rejects.toMatchObject({ code: 'dispute_not_found', status: 404 });
  });
  it('an edit must pass the same no-invented-facts check; an edit resets the approval', async () => {
    const invented = [{ heading: 'Delivery', claims: [{ text: 'Delivered with tracking to the cardholder.', cites: ['F12'] }] }];
    await expect(service.editPacket({ disputeId: D, packetVersion: 1, sections: invented, reviewer: ANA })).rejects.toMatchObject({ code: 'packet_check_failed', status: 422, codes: ['unsupported_delivery_claim'] });
    await expect(service.editPacket({ disputeId: D, packetVersion: 1, sections: [{ heading: 'Order', claims: [{ text: 'Trust us.', cites: [] }] }], reviewer: ANA })).rejects.toMatchObject({ codes: ['uncited_claim'] });
    expect(audit.record).not.toHaveBeenCalled();   // a refused edit writes nothing and audits nothing
    expect(evidence().packet).toMatchObject({ version: 1, source: 'manual' });
    await service.approvePacket({ disputeId: D, packetVersion: 1, reviewer: ANA });
    await service.editPacket({ disputeId: D, packetVersion: 1, sections: evidence().packet.sections.slice(0, 1), reviewer: ANA });
    expect(evidence().packet).toMatchObject({ version: 2, source: 'edit', approvedBy: null, editedBy: 'ana' });
    await expect(service.submit({ disputeId: D, packetVersion: 2, reviewer: ANA })).rejects.toMatchObject({ code: 'packet_not_approved' });
  });
  it('decline applies to a draft only and restores the manual packet as a new version', async () => {
    await expect(service.declineDraft({ disputeId: D, packetVersion: 1, reviewer: ANA })).rejects.toMatchObject({ code: 'not_a_draft' });
    const ev = evidence();
    await db.update('pay_dispute_evidence', 'evidence_id', ev.evidenceId, { ...ev, packet: { version: 2, source: 'draft', sections: [{ heading: 'Order', claims: [{ text: 'Order amount: $49.99.', cites: ['F12'] }] }], approvedBy: null } });
    expect(await service.declineDraft({ disputeId: D, packetVersion: 2, reviewer: ANA })).toEqual({ packetVersion: 3 });
    expect(evidence().packet).toMatchObject({ version: 3, source: 'manual', sections: ev.manualPacket.sections });
    expect(evidence().reviews.map(r => r.action)).toEqual(['decline']);
  });
  it('submission after the deadline is refused; the sweep then loses the dispute', async () => {
    await service.approvePacket({ disputeId: D, packetVersion: 1, reviewer: ANA });
    at('2026-12-20T12:20:00.000Z');
    await expect(service.submit({ disputeId: D, packetVersion: 1, reviewer: ANA })).rejects.toMatchObject({ code: 'deadline_passed' });
    await service.sweep();
    expect(dispute()).toMatchObject({ state: 'lost', outcome: { decidedBy: 'deadline_missed' } });
  });
  it('a stored approved packet that no longer passes the check cannot be submitted (re-checked at submission)', async () => {
    await service.approvePacket({ disputeId: D, packetVersion: 1, reviewer: ANA });
    const ev = evidence();
    await db.update('pay_dispute_evidence', 'evidence_id', ev.evidenceId, { ...ev, packet: { ...ev.packet, sections: [{ heading: 'Order', claims: [{ text: 'Trust us.', cites: [] }] }] } });
    await expect(service.submit({ disputeId: D, packetVersion: 1, reviewer: ANA })).rejects.toMatchObject({ code: 'packet_check_failed', status: 422, codes: ['uncited_claim'] });
    expect(dispute().state).toBe('evidence_due');
  });
});

describe('accept (decline to fight)', () => {
  it('posts the loss, writes LOSS_POSTED (no DISPUTE_LOST), labels accepted and audits the reason', async () => {
    expect(ACCEPT_REASONS).toEqual(['not_worth_contesting', 'confirmed_fraud', 'evidence_insufficient']);
    await expect(service.accept({ disputeId: D, reasonCode: 'because', reviewer: ANA })).rejects.toMatchObject({ code: 'invalid_reason', status: 400 });
    const r = await service.accept({ disputeId: D, reasonCode: 'confirmed_fraud', reviewer: ANA });
    expect(r).toMatchObject({ state: 'accepted', postingStatus: 'posted' });
    expect(dispute()).toMatchObject({ outcome: { decidedBy: 'analyst_accepted', reviewerId: 'ana', analystReason: 'confirmed_fraud' }, label: { outcome: 'accepted', decidedBy: 'analyst_accepted' } });
    expect(table('pay_losses')).toEqual([expect.objectContaining({ source: 'chargeback_accepted', basis: 'analyst', reviewerId: 'ana', analystReason: 'confirmed_fraud' })]);
    expect(table('risk_events').map(e => e.eventType)).toEqual(['LOSS_POSTED']);
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ type: 'payments.dispute_accepted', actor: 'ana', subject: { kind: 'dispute', id: D } }));
    await expect(service.accept({ disputeId: D, reasonCode: 'confirmed_fraud', reviewer: ANA })).rejects.toMatchObject({ code: 'invalid_transition' });
    expect(table('financial_ledger')).toHaveLength(4);
  });
  it('a submitted dispute can no longer be accepted', async () => {
    await service.approvePacket({ disputeId: D, packetVersion: 1, reviewer: ANA });
    await service.submit({ disputeId: D, packetVersion: 1, reviewer: ANA });
    await expect(service.accept({ disputeId: D, reasonCode: 'confirmed_fraud', reviewer: ANA })).rejects.toMatchObject({ code: 'invalid_transition' });
  });
  it('A14: a key_conflict on the accepted posting is a refused posting with attention; never retried, no loss row', async () => {
    await new ledgerModule.FinancialLedger().record({ type: 'LOAN_REPAYMENT', amount: 49.99, reference: postingKeyFor('accepted', D) });
    const spy = vi.spyOn(service.losses, 'postChargebackLoss');
    const r = await service.accept({ disputeId: D, reasonCode: 'confirmed_fraud', reviewer: ANA });
    expect(r).toEqual({ state: 'accepted', postingStatus: 'refused', lossId: null });
    expect(dispute()).toMatchObject({ attention: 'posting_refused:key_conflict', postings: { accepted: { status: 'refused', code: 'key_conflict' } } });
    await service.sweep();
    await service.sweep();
    expect(spy).toHaveBeenCalledTimes(1);
    expect(table('pay_losses')).toHaveLength(0);
    expect(table('financial_ledger')).toHaveLength(4);   // 2 opened + the planted pair; nothing of ours under the key
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ type: 'payments.dispute_accepted', summary: expect.objectContaining({ postingStatus: 'refused' }) }));
  });
});

describe('A18: analyst actions run under the dispute lock (one outcome, one posting)', () => {
  const settled = (rs) => ({ ok: rs.filter(r => r.status === 'fulfilled').length, codes: rs.filter(r => r.status === 'rejected').map(r => r.reason.code) });
  it('parallel submit + accept: exactly one wins; the state and the ledger agree', async () => {
    await service.approvePacket({ disputeId: D, packetVersion: 1, reviewer: ANA });
    const rs = await Promise.allSettled([
      service.submit({ disputeId: D, packetVersion: 1, reviewer: ANA }),
      service.accept({ disputeId: D, reasonCode: 'confirmed_fraud', reviewer: { reviewerId: 'bob' } })
    ]);
    expect(settled(rs)).toEqual({ ok: 1, codes: ['invalid_transition'] });
    expect(dispute()).toMatchObject({ state: 'submitted', postings: { opened: { status: 'posted' } } });
    expect(dispute().postings.accepted).toBeUndefined();
    expect(table('financial_ledger')).toHaveLength(2);   // the opening only
    expect(table('pay_losses')).toHaveLength(0);
  });
  it('parallel accept + submit (accept first): accepted with one loss posting; the submit is refused', async () => {
    await service.approvePacket({ disputeId: D, packetVersion: 1, reviewer: ANA });
    const rs = await Promise.allSettled([
      service.accept({ disputeId: D, reasonCode: 'confirmed_fraud', reviewer: ANA }),
      service.submit({ disputeId: D, packetVersion: 1, reviewer: { reviewerId: 'bob' } })
    ]);
    expect(settled(rs)).toEqual({ ok: 1, codes: ['invalid_state'] });
    expect(dispute()).toMatchObject({ state: 'accepted', submission: null, postings: { accepted: { status: 'posted' } } });
    expect(table('financial_ledger')).toHaveLength(4);
    expect(table('pay_losses')).toHaveLength(1);
  });
  it('parallel accept + accept: one terminal move, one loss posting, one loss row', async () => {
    const spy = vi.spyOn(service.losses, 'postChargebackLoss');
    const rs = await Promise.allSettled([1, 2, 3].map(() => service.accept({ disputeId: D, reasonCode: 'confirmed_fraud', reviewer: ANA })));
    expect(settled(rs)).toEqual({ ok: 1, codes: ['invalid_transition', 'invalid_transition'] });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(table('financial_ledger')).toHaveLength(4);
    expect(table('pay_losses')).toHaveLength(1);
    expect(dispute().stateHistory.filter(h => h.to === 'accepted')).toHaveLength(1);
  });
  it('a deadline sweep racing an accept: one terminal state, one loss posting', async () => {
    at('2026-12-20T12:20:00.000Z');
    const rs = await Promise.allSettled([service.sweep(), service.accept({ disputeId: D, reasonCode: 'not_worth_contesting', reviewer: ANA })]);
    const d = dispute();
    expect(['lost', 'accepted']).toContain(d.state);
    expect(d.stateHistory.filter(h => ['lost', 'accepted'].includes(h.to))).toHaveLength(1);
    expect(table('financial_ledger')).toHaveLength(4);
    expect(table('pay_losses')).toHaveLength(1);
    if (d.state === 'lost') expect(rs[1]).toMatchObject({ status: 'rejected', reason: { code: 'invalid_transition' } });
  });
});

describe('single definitions and the label wall (A3, R8)', () => {
  const src = readFileSync(new URL('../disputes/dispute-service.js', import.meta.url), 'utf8');
  it('the service resolves reviewers through the one reviewerIdOf (no second copy of the reviewer rule)', () => {
    expect(src).toMatch(/reviewerIdOf\(/);
    expect(src).not.toMatch(/REVIEWER_ID_RE/);
  });
  it('the service never imports the simulator (the issuer decider is injected)', () => {
    expect(src.length).toBeGreaterThan(1000);
    expect(src).not.toMatch(/from\s+['"][^'"]*simulator\//);
  });
});
