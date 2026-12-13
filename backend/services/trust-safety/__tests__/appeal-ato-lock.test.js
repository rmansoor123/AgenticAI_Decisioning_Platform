// Plan ATO-3 ruling 18 / R6: sellers appeal an ATO lock (a recovery freeze or a lock case). The appeal routes to the open
// recovery case (else the lock case); anyone who worked that case cannot decide it; overturning never unlocks by itself.
import { describe, it, expect, beforeEach } from 'vitest';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { LabelStore } from '../../../agents/core/safety/label-store.js';
import { AppealService } from '../appeals/appeal-service.js';
import { TARGET_TYPES } from '../appeals/appeal-targets.js';

const REC = 'CASE-ATO-AAAAAAAAAAAA';
const LOCK = 'CASE-ATO-BBBBBBBBBBBB';
let db, svc;
const TEXT = 'This was me travelling, please restore my account.';
beforeEach(async () => {
  db = fakeQueryDb();
  await db.insert('seller_identities', 'seller_id', 'SLR-AP1', { sellerId: 'SLR-AP1', state: 'RECOVERING' });
  await db.insert('cases', 'case_id', REC, { caseId: REC, type: 'account_security', checkpoint: 'ATO_RECOVERY', status: 'IN_REVIEW', sellerId: 'SLR-AP1', firstReviewer: 'alice', reviewers: ['alice', 'dave'], createdAt: '2026-12-13T00:00:00.000Z' });
  await db.insert('cases', 'case_id', LOCK, { caseId: LOCK, type: 'account_security', checkpoint: 'ATO_ACTION', status: 'OPEN', sellerId: 'SLR-AP1', recommendedAction: 'LOCK', createdAt: '2026-12-12T00:00:00.000Z' });
  let n = 0;
  svc = new AppealService({ getDb: () => db, labelStore: new LabelStore({ getDb: () => db }), getVerdict: async () => null, clock: () => Date.parse('2026-12-13T12:00:00.000Z'), idFn: () => `APL-${String(++n).padStart(12, '0')}` });
});

describe('ato_lock appeals', () => {
  it('is a target type; a lock case routes to the seller\'s open recovery case', async () => {
    expect(TARGET_TYPES).toContain('ato_lock');
    const a = await svc.file({ sellerId: 'SLR-AP1', targetType: 'ato_lock', targetId: LOCK, text: TEXT });
    expect(a).toMatchObject({ targetType: 'ato_lock', targetId: LOCK, caseId: REC, policyId: 'TS-ATO-LOCK', checkpoint: 'account_action', enforcement: 'lock_recommended', priorReviewersAtFiling: ['alice', 'dave'] });
  });

  it('refuses another seller, a resolved case and an account no longer frozen', async () => {
    await expect(svc.file({ sellerId: 'SLR-OTHER', targetType: 'ato_lock', targetId: REC, text: TEXT })).rejects.toMatchObject({ code: 'not_your_content', status: 403 });
    const RES = 'CASE-ATO-CCCCCCCCCCCC';
    await db.insert('cases', 'case_id', RES, { caseId: RES, type: 'account_security', checkpoint: 'ATO_ACTION', status: 'RESOLVED', sellerId: 'SLR-AP1', recommendedAction: 'LOCK', createdAt: '2026-12-10T00:00:00.000Z' });
    await expect(svc.file({ sellerId: 'SLR-AP1', targetType: 'ato_lock', targetId: RES, text: TEXT })).rejects.toMatchObject({ code: 'not_enforced', status: 409 });
    await db.update('seller_identities', 'seller_id', 'SLR-AP1', { sellerId: 'SLR-AP1', state: 'ACTIVE' });
    await expect(svc.file({ sellerId: 'SLR-AP1', targetType: 'ato_lock', targetId: REC, text: TEXT })).rejects.toMatchObject({ code: 'not_enforced', status: 409 });
    await expect(svc.file({ sellerId: 'SLR-AP1', targetType: 'ato_lock', targetId: 'CASE-1234', text: TEXT })).rejects.toMatchObject({ code: 'unsupported_target' });
  });

  it('a reviewer of the routed case cannot decide; another can; overturning labels (source appeal) and never unlocks', async () => {
    const a = await svc.file({ sellerId: 'SLR-AP1', targetType: 'ato_lock', targetId: REC, text: TEXT });
    await expect(svc.decide(a.appealId, { reviewer: { reviewerId: 'dave', active: true }, outcome: 'overturned' })).rejects.toMatchObject({ code: 'second_reviewer_required' });
    const d = await svc.decide(a.appealId, { reviewer: { reviewerId: 'erin', active: true }, outcome: 'overturned' });
    expect(d.decision).toMatchObject({ outcome: 'overturned', reviewerId: 'erin', nextStep: { kind: 'human_route' } });
    const [label] = [...db.tables.get('safety_labels').values()].map(r => r.data);
    expect(label).toMatchObject({ policyId: 'TS-ATO-LOCK', label: 'benign', source: 'appeal', caseId: REC, reviewer: 'erin' });
    expect(db.tables.get('seller_identities').get('SLR-AP1').data.state).toBe('RECOVERING');
  });

  it('one open appeal per account in either order; a lock case with no recovery case routes to itself', async () => {
    const a = await svc.file({ sellerId: 'SLR-AP1', targetType: 'ato_lock', targetId: LOCK, text: TEXT });
    await expect(svc.file({ sellerId: 'SLR-AP1', targetType: 'ato_lock', targetId: REC, text: TEXT })).rejects.toMatchObject({ code: 'already_appealed', status: 409 });
    await svc.decide(a.appealId, { reviewer: { reviewerId: 'erin', active: true }, outcome: 'upheld' });
    const b = await svc.file({ sellerId: 'SLR-AP1', targetType: 'ato_lock', targetId: REC, text: TEXT });
    await expect(svc.file({ sellerId: 'SLR-AP1', targetType: 'ato_lock', targetId: LOCK, text: TEXT })).rejects.toMatchObject({ code: 'already_appealed' });
    expect(b.caseId).toBe(REC);
    // no recovery case: the lock case routes to itself
    const db2 = fakeQueryDb();
    await db2.insert('cases', 'case_id', LOCK, { caseId: LOCK, type: 'account_security', checkpoint: 'ATO_ACTION', status: 'OPEN', sellerId: 'SLR-AP1', recommendedAction: 'LOCK', firstReviewer: 'Frank', createdAt: '2026-12-12T00:00:00.000Z' });
    const svc2 = new AppealService({ getDb: () => db2, labelStore: new LabelStore({ getDb: () => db2 }), getVerdict: async () => null, idFn: () => 'APL-000000000099' });
    const c = await svc2.file({ sellerId: 'SLR-AP1', targetType: 'ato_lock', targetId: LOCK, text: TEXT });
    expect(c).toMatchObject({ caseId: LOCK, priorReviewersAtFiling: ['frank'] });
    await expect(svc2.decide(c.appealId, { reviewer: { reviewerId: 'FRANK', active: true }, outcome: 'overturned' })).rejects.toMatchObject({ code: 'second_reviewer_required' });
  });

  it('normalised ids are blocked; a recovery case opened after filing blocks its reviewers; upheld changes nothing', async () => {
    await db.update('cases', 'case_id', REC, { ...(await db.getById('cases', 'case_id', REC)).data, reviewers: ['alice', 'Dave'] });
    const a = await svc.file({ sellerId: 'SLR-AP1', targetType: 'ato_lock', targetId: REC, text: TEXT });
    await expect(svc.decide(a.appealId, { reviewer: { reviewerId: 'DAVE', active: true }, outcome: 'overturned' })).rejects.toMatchObject({ code: 'second_reviewer_required' });
    const NEW = 'CASE-ATO-DDDDDDDDDDDD';
    await db.update('cases', 'case_id', REC, { ...(await db.getById('cases', 'case_id', REC)).data, status: 'RESOLVED' });
    await db.insert('cases', 'case_id', NEW, { caseId: NEW, type: 'account_security', checkpoint: 'ATO_RECOVERY', status: 'IN_REVIEW', sellerId: 'SLR-AP1', firstReviewer: 'gina', createdAt: '2026-12-13T05:00:00.000Z' });
    await expect(svc.decide(a.appealId, { reviewer: { reviewerId: 'Gina', active: true }, outcome: 'overturned' })).rejects.toMatchObject({ code: 'second_reviewer_required' });
    const d = await svc.decide(a.appealId, { reviewer: { reviewerId: 'erin', active: true }, outcome: 'upheld' });
    expect(d.decision).toMatchObject({ outcome: 'upheld', nextStep: null });
    expect(db.tables.get('seller_identities').get('SLR-AP1').data.state).toBe('RECOVERING');
  });
});
