// Plan ATO-3 rulings 6-8, 16 / R3, R5, R9: rollback appends compensating entries (append-only journal); a bank entry
// needs a second reviewer; settled payouts become funds_lost (one risk_events row, ids and amounts only); double
// rollback rejected; release to the restored account; unlock (second reviewer) sets ACTIVE + 14-day watch and labels
// the related action records; false-positive close labels benign; abort labels nothing.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { sanitizeAuditEvent } from '../../../agents/core/safety/governance/audit-log.js';
import { LabelStore } from '../../../agents/core/safety/label-store.js';
import { createRecoveryService } from '../recovery/service.js';
import { candidateGroupsView } from '../recovery/views.js';
import { IdentityStore } from '../identity-store.js';
import { RECOVERY_CONFIG } from '../settlement.js';

const NOW = Date.parse('2026-12-13T12:00:00.000Z');
const ago = (h) => new Date(NOW - h * 3600e3).toISOString();
const RUN = 'SIM-3-RB';
const S = 'SLR-RB1';
const A = { reviewerId: 'alice', active: true };
const B = { reviewerId: 'bob', active: true };
const OWNER_BANK = { token: 'btok_owner_00001', last4: '1111' };
const ATK_BANK = { token: 'btok_attacker_001', last4: '9999' };
const PII = /owner\.rb1@|attacker\.rb1@|btok_|\+1-555-0/;   // masked values (x***@example.test, ****1111) are allowed
let db, audit, notifier, labels, clock;

async function world() {
  db = fakeQueryDb({ appendOnly: [{ table: 'account_change_journal', allowDelete: (d) => d.simulated === true }] });
  await new IdentityStore({ getDb: () => db }).provision({ sellerId: S, email: 'attacker.rb1@example.test', phone: '+1-555-0999', mfa: { enabled: true, method: 'totp' }, bank: ATK_BANK, state: 'ACTIVE', watchUntil: null, runId: RUN, simulated: true });
  const j = (id, field, before, after, h, sessionId = 'SES-ATK') => db.insert('account_change_journal', 'entry_id', id, { entryId: id, sellerId: S, field, before, after, sessionId, actor: 'seller', sourceEventId: id.replace('JRN-', ''), compensates: null, ts: ago(h), runId: RUN, simulated: true });
  await j('JRN-AEV-E1', 'email', 'owner.rb1@example.test', 'attacker.rb1@example.test', 5);
  await j('JRN-AEV-B1', 'bank', OWNER_BANK, ATK_BANK, 4);
  await j('JRN-AEV-OLD', 'phone', '+1-555-0000', '+1-555-0999', 24 * 20, 'SES-OLD');   // outside the window
  await db.insert('auth_events', 'event_id', 'AEV-PAY-1', { eventId: 'AEV-PAY-1', type: 'PAYOUT_REQUESTED', sellerId: S, outcome: 'success', amount: 2500, ts: ago(3), runId: RUN, simulated: true });
  for (const [id, policyId, h, sessionId] of [['ACT-STEP', 'TS-ATO-STEP-UP', 5, 'SES-ATK'], ['ACT-HOLD', 'TS-ATO-PAYOUT-HOLD', 3, 'SES-ATK'], ['ACT-ELSEWHERE', 'TS-ATO-STEP-UP', 2, 'SES-OWNER'], ['ACT-OLD', 'TS-ATO-STEP-UP', 24 * 20, 'SES-OLD']]) {
    await db.insert('ato_actions', 'action_id', id, { actionId: id, policyId, policyVersion: 1, sellerId: S, sessionId, outcome: 'would_have', mode: 'shadow', ts: ago(h), runId: RUN, simulated: true });
  }
  await db.insert('kill_chain_states', 'chain_id', `KC-${S}`, { chainId: `KC-${S}`, sellerId: S, stage: 'CASHOUT', startedAt: ago(6) });
}
const rows = (t) => [...(db.tables.get(t)?.values() || [])].map(r => r.data);
const make = (config = RECOVERY_CONFIG, over = {}) => createRecoveryService({
  getDb: () => db, notifier, getAudit: () => audit, getLabelStore: () => labels, clock, log: () => {}, config,
  verifier: { verify: async () => ({ status: 'passed', reason: 'identity_verified', confirmedDeviceIds: [] }) }, ...over
});
async function toReset(svc) {
  const { caseId } = await svc.open({ sellerId: S }, A);
  await svc.freeze(caseId, A);
  await svc.reverify(caseId, A);
  await svc.reset(caseId, A);
  return caseId;
}

beforeEach(async () => {
  await world();
  audit = { events: [], record: (e) => { audit.events.push(sanitizeAuditEvent(e)); } };
  notifier = { onRecovery: vi.fn() };
  labels = new LabelStore({ getDb: () => db, now: () => ago(0) });
  clock = () => NOW;
});

describe('rollback', () => {
  it('candidates are the window\'s seller/system entries grouped by session, masked, with funds at risk on bank entries', async () => {
    const svc = make({ ...RECOVERY_CONFIG, settlementDelayMs: 0 });
    const caseId = await toReset(svc);
    const groups = candidateGroupsView(await svc.rollbackCandidates(caseId));
    expect(groups.map(g => [g.sessionId, g.entries.map(e => e.entryId)])).toEqual([['SES-ATK', ['JRN-AEV-E1', 'JRN-AEV-B1']]]);
    expect(groups[0].entries[1]).toMatchObject({ field: 'bank', before: '****1111', after: '****9999', compensated: false, funds: { settledUsd: 2500, settledCount: 1, heldCount: 0 } });
    expect(JSON.stringify(groups)).not.toMatch(PII);
  });

  it('a bank entry needs a second reviewer; compensations append (originals untouched), the identity is restored', async () => {
    const svc = make();
    const caseId = await toReset(svc);
    const originals = JSON.stringify(rows('account_change_journal').filter(e => e.actor === 'seller'));
    await expect(svc.rollback(caseId, A, { entryIds: ['JRN-AEV-E1', 'JRN-AEV-B1'] })).rejects.toMatchObject({ code: 'second_reviewer_required', status: 403 });
    const c = await svc.rollback(caseId, B, { entryIds: ['JRN-AEV-E1', 'JRN-AEV-B1'] });
    expect(c.recovery).toMatchObject({ step: 'ROLLED_BACK', rollback: { entryIds: ['JRN-AEV-B1', 'JRN-AEV-E1'], bank: true }, fundsLost: null });
    const comps = rows('account_change_journal').filter(e => e.compensates);
    expect(comps.map(e => [e.compensates, e.actor, e.field, e.caseId]).sort()).toEqual([['JRN-AEV-B1', 'analyst', 'bank', caseId], ['JRN-AEV-E1', 'analyst', 'email', caseId]]);
    expect(comps.every(e => /^JRN-RB-[0-9a-f]{20}$/.test(e.entryId) && e.simulated === true && e.runId === RUN)).toBe(true);
    expect(JSON.stringify(rows('account_change_journal').filter(e => e.actor === 'seller'))).toBe(originals);   // append-only
    expect(rows('seller_identities')[0]).toMatchObject({ email: 'owner.rb1@example.test', bank: OWNER_BANK });
  });

  it('double rollback is rejected: the step cannot repeat, the journal refuses a second compensation, another case gets already_compensated', async () => {
    const svc = make();
    const caseId = await toReset(svc);
    await svc.rollback(caseId, A, { entryIds: ['JRN-AEV-E1'] });
    await expect(svc.rollback(caseId, A, { entryIds: ['JRN-AEV-E1'] })).rejects.toMatchObject({ code: 'invalid_transition', status: 409 });
    const comp = rows('account_change_journal').find(e => e.compensates === 'JRN-AEV-E1');
    await expect(db.insert('account_change_journal', 'entry_id', comp.entryId, { ...comp, after: 'x' })).rejects.toMatchObject({ code: 'P0001' });
    await svc.close(caseId, A, { outcome: 'aborted', reasonCode: 'duplicate_case' });
    clock = () => NOW + 60000;
    const svc2 = make();
    const case2 = await toReset(svc2);
    await expect(svc2.rollback(case2, B, { entryIds: ['JRN-AEV-E1'] })).rejects.toMatchObject({ code: 'already_compensated', status: 409 });
    await expect(svc2.rollback(case2, B, { entryIds: ['JRN-AEV-OLD'] })).rejects.toMatchObject({ code: 'entry_not_candidate', status: 409 });
    await expect(svc2.rollback(case2, B, { entryIds: 'JRN-AEV-B1' })).rejects.toMatchObject({ code: 'invalid_request', status: 400 });
  });

  it('a settled payout under the rolled-back bank becomes funds_lost: one risk_events row (ids and amount only) and an audit entry', async () => {
    const svc = make({ ...RECOVERY_CONFIG, settlementDelayMs: 0 });
    const caseId = await toReset(svc);
    const c = await svc.rollback(caseId, B, { entryIds: ['JRN-AEV-B1'] });
    expect(c.recovery.fundsLost).toMatchObject({ amountUsd: 2500, journalEntryIds: ['JRN-AEV-B1'], payoutEventIds: ['AEV-PAY-1'], riskEventId: expect.stringMatching(/^RE-ATO-FL-[0-9a-f]{16}$/) });
    const [re] = rows('risk_events');
    expect(re).toEqual({ eventId: c.recovery.fundsLost.riskEventId, sellerId: S, domain: 'ato', eventType: 'FUNDS_LOST', riskScore: 100, metadata: { amountUsd: 2500, currency: 'USD', caseId, journalEntryIds: ['JRN-AEV-B1'], payoutEventIds: ['AEV-PAY-1'] }, createdAt: ago(0), runId: RUN, simulated: true });
    expect(JSON.stringify(re)).not.toMatch(PII);
    expect(audit.events.find(e => e.type === 'account_security.funds_lost')).toMatchObject({ summary: { amountUsd: 2500, payouts: 1, entries: 1 } });
    expect(rows('seller_identities')[0].bank).toEqual(OWNER_BANK);   // the bank details are restored even though the money is lost
  });
});

describe('release, unlock, close', () => {
  it('release frees the case holds to the restored account; unlock needs a second reviewer, sets ACTIVE + 14-day watch, labels actions', async () => {
    const svc = make();
    const caseId = await toReset(svc);
    await svc.rollback(caseId, B, { entryIds: ['JRN-AEV-B1'] });
    const rel = await svc.release(caseId, A);
    expect(rel.recovery.release).toMatchObject({ released: 1, amountUsd: 2500 });
    expect(rows('ato_payout_holds')).toEqual([expect.objectContaining({ eventId: 'AEV-PAY-1', status: 'RELEASED', releaseReason: 'recovery_release', releasedToLast4: '1111' })]);
    expect(audit.events.filter(e => e.type === 'account_security.payout_hold_changed').map(e => e.summary.holdStatus)).toEqual(['HELD', 'RELEASED']);
    await expect(svc.unlock(caseId, A)).rejects.toMatchObject({ code: 'second_reviewer_required' });
    await expect(svc.unlock(caseId, null)).rejects.toMatchObject({ code: 'reviewer_required', status: 401 });
    const done = await svc.unlock(caseId, B);
    expect(done).toMatchObject({ status: 'RESOLVED', resolution: { outcome: 'recovered', reviewer: 'bob' }, recovery: { step: 'UNLOCKED', outcome: 'recovered', unlock: { watchUntil: new Date(NOW + 14 * 86400000).toISOString() }, labels: { status: 'written', count: 2 } } });
    expect(rows('seller_identities')[0]).toMatchObject({ state: 'ACTIVE', lockReason: null, watchUntil: new Date(NOW + 14 * 86400000).toISOString(), recoveryCaseId: null });
    const ls = rows('safety_labels');
    expect(ls.map(l => l.verdictId)).not.toContain('ACT-ELSEWHERE');   // F-S4: a benign action in another session stays unlabelled
    expect(ls.map(l => [l.verdictId, l.policyId, l.label, l.predicted, l.source, l.caseId, l.runId, l.checkpoint]).sort()).toEqual([
      ['ACT-HOLD', 'TS-ATO-PAYOUT-HOLD', 'violation', true, 'ato_recovery', caseId, RUN, 'account_action'],
      ['ACT-STEP', 'TS-ATO-STEP-UP', 'violation', true, 'ato_recovery', caseId, RUN, 'account_action']
    ]);
    expect(notifier.onRecovery).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'recovery_complete', watch: true }));
  });

  it('a false-positive close after freeze needs a second reviewer, releases holds, restores ACTIVE and labels benign; abort labels nothing', async () => {
    const svc = make();
    const { caseId } = await svc.open({ sellerId: S }, A);
    await svc.freeze(caseId, A);
    await expect(svc.close(caseId, A, { outcome: 'false_positive', reasonCode: 'owner_confirmed_activity' })).rejects.toMatchObject({ code: 'second_reviewer_required' });
    await expect(svc.close(caseId, B, { outcome: 'false_positive', reasonCode: 'because' })).rejects.toMatchObject({ code: 'invalid_request' });
    const c = await svc.close(caseId, B, { outcome: 'false_positive', reasonCode: 'owner_confirmed_activity' });
    expect(c).toMatchObject({ status: 'RESOLVED', recovery: { step: 'CLOSED', outcome: 'false_positive', labels: { status: 'written', count: 2 } } });
    expect(rows('seller_identities')[0].state).toBe('ACTIVE');
    expect(rows('safety_labels').every(l => l.label === 'benign')).toBe(true);
    expect(rows('safety_labels').map(l => l.verdictId).sort()).toEqual(['ACT-HOLD', 'ACT-STEP']);   // F-S4: the owner's own-session action is not labelled
    expect(rows('ato_payout_holds').every(h => h.status === 'RELEASED' && h.releaseReason === 'recovery_false_positive')).toBe(true);
    await world();
    const svc2 = make();
    const { caseId: c2 } = await svc2.open({ sellerId: S }, A);
    await svc2.freeze(c2, A);
    const ab = await svc2.close(c2, A, { outcome: 'aborted', reasonCode: 'owner_unreachable' });
    expect(ab.recovery).toMatchObject({ outcome: 'aborted', labels: { status: 'none', count: 0 } });
    expect(rows('seller_identities')[0].state).toBe('RECOVERING');   // stays protected
    expect(rows('safety_labels')).toEqual([]);
  });

  it('release is refused (bank_not_restored) after an email-only rollback, and allowed once the bank entry is compensated or absent', async () => {
    const svc = make();
    const caseId = await toReset(svc);
    await svc.rollback(caseId, A, { entryIds: ['JRN-AEV-E1'] });
    await expect(svc.release(caseId, A)).rejects.toMatchObject({ code: 'bank_not_restored', status: 409 });
    expect(rows('ato_payout_holds').every(h => h.status === 'HELD')).toBe(true);
  });

  it('release is fine when the window has no bank entry', async () => {
    await db.delete('account_change_journal', 'entry_id', 'JRN-AEV-B1').catch(() => {});
    const entries = db.tables.get('account_change_journal');
    entries.delete('JRN-AEV-B1');
    const svc = make();
    const caseId = await toReset(svc);
    await svc.rollback(caseId, A, { entryIds: ['JRN-AEV-E1'] });
    await expect(svc.release(caseId, A)).resolves.toMatchObject({ recovery: { step: 'RELEASED' } });
  });

  it('a repeated label pass writes nothing new', async () => {
    const svc = make();
    const caseId = await toReset(svc);
    await svc.rollback(caseId, B, { entryIds: ['JRN-AEV-E1', 'JRN-AEV-B1'] });
    await svc.release(caseId, A);
    const done = await svc.unlock(caseId, B);
    expect(rows('safety_labels')).toHaveLength(2);
    expect(await svc._labelActions(done, 'violation', 'bob')).toEqual({ status: 'written', count: 0, reason: null });
    expect(rows('safety_labels')).toHaveLength(2);
  });

  it('labelling is failure-isolated (a throwing label store never blocks unlock)', async () => {
    const svc = make(RECOVERY_CONFIG, { getLabelStore: () => ({ list: async () => { throw new Error('db down'); }, add: async () => {} }) });
    const caseId = await toReset(svc);
    await svc.rollback(caseId, B, { entryIds: ['JRN-AEV-E1', 'JRN-AEV-B1'] });
    await svc.release(caseId, A);
    const done = await svc.unlock(caseId, B);
    expect(done.recovery.labels).toMatchObject({ status: 'failed', count: 0 });
    expect(svc.status().labelsFailed).toBe(1);
  });
});

describe('funds_lost retry safety and exhaustive candidates', () => {
  it('funds_lost is counted and audited once even when the rollback effect is retried', async () => {
    const svc = make({ ...RECOVERY_CONFIG, settlementDelayMs: 0 });
    const caseId = await toReset(svc);
    const c = await svc._load(caseId);
    const args = { amountUsd: 2500, journalEntryIds: ['JRN-AEV-B1'], payoutEventIds: ['AEV-PAY-1'], at: ago(0), actor: 'bob' };
    await svc._recordFundsLost(c, args);
    await svc._recordFundsLost(c, args);
    expect(rows('risk_events')).toHaveLength(1);
    expect(svc.status().fundsLostCases).toBe(1);
    expect(audit.events.filter(e => e.type === 'account_security.funds_lost')).toHaveLength(1);
  });

  it('candidates are exhaustive: more than 1000 window entries are all returned', async () => {
    const svc = make({ ...RECOVERY_CONFIG, settlementDelayMs: 0 });
    const caseId = await toReset(svc);
    for (let i = 0; i < 1100; i++) await db.insert('account_change_journal', 'entry_id', `JRN-BULK-${i}`, { entryId: `JRN-BULK-${i}`, sellerId: S, field: 'phone', before: '+1-555-0000', after: '+1-555-0999', sessionId: 'SES-BULK', actor: 'seller', compensates: null, ts: ago(4.5), runId: RUN, simulated: true });
    expect((await svc.rollbackCandidates(caseId)).length).toBe(1102);
  });
});

describe('terminal paths leave no case hold behind; reviewer identity', () => {
  const caseHolds = (caseId) => rows('ato_payout_holds').filter(h => h.caseId === caseId);

  it('abort keeps the case holds HELD and bound (the account stays RECOVERING; a later case re-binds them)', async () => {
    const svc = make();
    const { caseId } = await svc.open({ sellerId: S }, A);
    await svc.freeze(caseId, A);
    expect(caseHolds(caseId).some(h => h.status === 'HELD')).toBe(true);
    await svc.close(caseId, A, { outcome: 'aborted', reasonCode: 'owner_unreachable' });
    expect(caseHolds(caseId).length).toBeGreaterThan(0);
    expect(caseHolds(caseId).every(h => h.status === 'HELD')).toBe(true);
    expect(rows('seller_identities')[0].state).toBe('RECOVERING');
    expect(rows('cases').find(x => x.caseId === caseId).recovery.close.holdsReleased).toBe(0);
  });

  it('unlock sweeps a hold created after release, so none survives the case', async () => {
    const svc = make();
    const caseId = await toReset(svc);
    await svc.rollback(caseId, B, { entryIds: ['JRN-AEV-B1'] });
    await svc.release(caseId, A);
    await svc.holds.createCaseHold({ caseId, sellerId: S, eventId: 'AEV-LATE', amount: 10, atIso: ago(0), runId: RUN, simulated: true });
    expect(caseHolds(caseId).some(h => h.status === 'HELD')).toBe(true);
    await svc.unlock(caseId, B);
    expect(caseHolds(caseId).some(h => h.status === 'HELD')).toBe(false);
    expect(caseHolds(caseId).find(h => h.eventId === 'AEV-LATE')).toMatchObject({ status: 'RELEASED', releaseReason: 'case_closed' });
  });

  it('a false-positive close from OPENED needs no second reviewer and leaves the account untouched', async () => {
    const svc = make();
    const { caseId } = await svc.open({ sellerId: S }, A);
    const c = await svc.close(caseId, A, { outcome: 'false_positive', reasonCode: 'no_takeover_found' });
    expect(c).toMatchObject({ status: 'RESOLVED', recovery: { step: 'CLOSED', outcome: 'false_positive' } });
    expect(rows('seller_identities')[0].state).toBe('ACTIVE');
  });

  it('the admin token alone is never a reviewer; a second live case for the seller is refused', async () => {
    const svc = make();
    const { caseId } = await svc.open({ sellerId: S }, A);
    await expect(svc.close(caseId, { admin: true }, { outcome: 'aborted', reasonCode: 'other' })).rejects.toMatchObject({ code: 'reviewer_required', status: 401 });
    await expect(svc.close(caseId, { reviewerId: 'bob', active: false }, { outcome: 'aborted', reasonCode: 'other' })).rejects.toMatchObject({ code: 'reviewer_required' });
    await expect(svc.open({ sellerId: S }, B)).rejects.toMatchObject({ code: 'recovery_case_open', status: 409 });
  });

  it('a mixed-case reviewer id cannot pass as a second reviewer for the opener', async () => {
    const svc = make();
    const caseId = await toReset(svc);
    await expect(svc.rollback(caseId, { reviewerId: 'ALICE', active: true }, { entryIds: ['JRN-AEV-B1'] })).rejects.toMatchObject({ code: 'second_reviewer_required' });
  });
});

