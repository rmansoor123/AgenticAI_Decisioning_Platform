import { describe, it, expect, vi, beforeEach } from 'vitest';
import { AppealService, AppealError, sellerView } from '../appeals/appeal-service.js';
import { resolveTarget } from '../appeals/appeal-targets.js';
import { LabelStore, APPEAL_LABEL_SOURCE } from '../../../agents/core/safety/label-store.js';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';

const SELLER = 'SLR-GOV-1';
const VERDICT = { verdictId: 'SV-1', checkpoint: 'message', triggeredPolicyId: 'TS-MSG-OFFPLATFORM-PAY', policyResults: [{ policyId: 'TS-MSG-OFFPLATFORM-PAY', version: 3, wouldBe: 'block' }] };
const put = (db, table, id, data) => db.tables.has(table) ? db.tables.get(table).set(id, { data }) : db.tables.set(table, new Map([[id, { data }]]));

function setup({ clockMs = Date.parse('2026-12-12T10:00:00Z') } = {}) {
  const db = fakeQueryDb();
  put(db, 'conversations', 'CONV-1', { conversationId: 'CONV-1', sellerId: SELLER, buyerId: 'BUY-1' });
  put(db, 'messages', 'MSG-1', { messageId: 'MSG-1', conversationId: 'CONV-1', senderId: SELLER, senderRole: 'seller', deliveryState: 'held', holdReason: 'review', verdictId: 'SV-1' });
  put(db, 'messages', 'MSG-2', { messageId: 'MSG-2', conversationId: 'CONV-1', senderId: 'BUY-1', senderRole: 'buyer', deliveryState: 'blocked', verdictId: 'SV-2' });
  put(db, 'messages', 'MSG-3', { messageId: 'MSG-3', conversationId: 'CONV-1', senderId: SELLER, senderRole: 'seller', deliveryState: 'delivered', verdictId: 'SV-3' });
  put(db, 'listings', 'LST-1', { listingId: 'LST-1', sellerId: SELLER, status: 'SUSPENDED', safety: { blocked: true, verdictId: 'SV-L', policyId: 'TS-LST-SCAM-PATTERN' } });
  put(db, 'seller_images', 'IMG-1', { imageId: 'IMG-1', sellerId: SELLER, hidden: true, safety: { blocked: true, verdictId: 'SV-I', policyId: 'TS-IMG-SYNTHETIC' } });
  put(db, 'cases', 'CASE-1', { caseId: 'CASE-1', type: 'trust_safety', entityId: 'MSG-1', verdictId: 'SV-1', resolution: { reviewer: ' Alice ', label: 'violation' } });
  const labelStore = new LabelStore({ getDb: () => db, now: () => new Date(clockMs).toISOString() });
  const audit = { record: vi.fn(async () => null) };
  const eventBus = { publish: vi.fn() };
  const verdicts = { 'SV-1': VERDICT, 'SV-L': { verdictId: 'SV-L', checkpoint: 'listing', triggeredPolicyId: 'TS-LST-SCAM-PATTERN', policyResults: [{ policyId: 'TS-LST-SCAM-PATTERN', version: 1, wouldBe: 'block' }] } };
  let n = 0;
  const svc = new AppealService({ getDb: () => db, labelStore, getVerdict: async (id) => verdicts[id] ?? null, audit, eventBus, clock: () => clockMs, idFn: () => `APL-${String(++n).padStart(12, '0')}` });
  return { db, svc, labelStore, audit, eventBus };
}

const TEXT = 'This was a normal question about shipping, please review it again.';

describe('appeal targets (plan e ruling 9)', () => {
  it('resolves seller-owned enforced targets and refuses everything else', async () => {
    const { db } = setup();
    const g = () => db;
    expect(await resolveTarget(g, { targetType: 'message', targetId: 'MSG-1', sellerId: SELLER })).toMatchObject({ ok: true, target: { verdictId: 'SV-1', checkpoint: 'message', enforcement: 'held' } });
    expect(await resolveTarget(g, { targetType: 'message', targetId: 'MSG-2', sellerId: SELLER })).toMatchObject({ ok: false, status: 403, code: 'not_your_content' });
    expect(await resolveTarget(g, { targetType: 'message', targetId: 'MSG-3', sellerId: SELLER })).toMatchObject({ ok: false, status: 409, code: 'not_enforced' });
    expect(await resolveTarget(g, { targetType: 'listing', targetId: 'LST-1', sellerId: SELLER })).toMatchObject({ ok: true, target: { policyId: 'TS-LST-SCAM-PATTERN', enforcement: 'listing_suspended' } });
    expect(await resolveTarget(g, { targetType: 'listing', targetId: 'LST-1', sellerId: 'SLR-OTHER' })).toMatchObject({ ok: false, status: 403 });
    expect(await resolveTarget(g, { targetType: 'seller_image', targetId: 'IMG-1', sellerId: SELLER })).toMatchObject({ ok: true, target: { enforcement: 'image_hidden' } });
    expect(await resolveTarget(g, { targetType: 'review', targetId: 'X', sellerId: SELLER })).toMatchObject({ ok: false, status: 400, code: 'unsupported_target' });
    expect(await resolveTarget(g, { targetType: 'listing', targetId: 'NOPE', sellerId: SELLER })).toMatchObject({ ok: false, status: 404 });
  });
});

describe('filing (ruling 10)', () => {
  it('stores a PII-redacted appeal with policy and prior reviewers; the seller view has no text', async () => {
    const { svc, db } = setup();
    const a = await svc.file({ sellerId: SELLER, targetType: 'message', targetId: 'MSG-1', text: `${TEXT} Call me at seller@example.com` });
    expect(a).toMatchObject({ appealId: 'APL-000000000001', status: 'open', policyId: 'TS-MSG-OFFPLATFORM-PAY', verdictId: 'SV-1', targetKey: 'message:MSG-1', priorReviewersAtFiling: ['alice'], decision: null });
    expect(a.text).not.toContain('seller@example.com');
    expect(db.tables.get('safety_appeals').get(a.appealId).data.text).toBe(a.text);
    expect(sellerView(a)).toEqual({ appealId: a.appealId, targetType: 'message', targetId: 'MSG-1', status: 'open', filedAt: a.filedAt, decidedAt: null, outcome: null });
  });

  it('validates input, allows one OPEN appeal per target (re-filing after a decision), and at most N per seller per day', async () => {
    const { svc } = setup();
    await expect(svc.file({ sellerId: SELLER, targetType: 'message', targetId: 'MSG-1', text: 'short' })).rejects.toMatchObject({ code: 'invalid_text', status: 400 });
    await expect(svc.file({ sellerId: SELLER, targetType: 'message', targetId: 'MSG-1', text: 'x'.repeat(2001) })).rejects.toMatchObject({ code: 'invalid_text' });
    await expect(svc.file({ sellerId: 'bad id!', targetType: 'message', targetId: 'MSG-1', text: TEXT })).rejects.toMatchObject({ code: 'invalid_request' });
    await svc.file({ sellerId: SELLER, targetType: 'message', targetId: 'MSG-1', text: TEXT });
    await expect(svc.file({ sellerId: SELLER, targetType: 'message', targetId: 'MSG-1', text: TEXT })).rejects.toMatchObject({ code: 'already_appealed', status: 409 });
    const first = (await svc.list({ status: 'open' }))[0];
    await svc.decide(first.appealId, { reviewer: { reviewerId: 'bob', active: true }, outcome: 'upheld' });
    await expect(svc.file({ sellerId: SELLER, targetType: 'message', targetId: 'MSG-1', text: TEXT })).resolves.toMatchObject({ status: 'open' });
    const limited = new AppealService({ getDb: svc.getDb, labelStore: svc.labelStore, getVerdict: svc.getVerdict, clock: svc.clock, maxPerSellerPerDay: 1 });
    await expect(limited.file({ sellerId: SELLER, targetType: 'listing', targetId: 'LST-1', text: TEXT })).rejects.toMatchObject({ code: 'appeal_limit', status: 429 });
  });
});

describe('decision (rulings 11-14)', () => {
  let ctx; let appeal;
  const alice = { reviewerId: 'alice', active: true };
  const bob = { reviewerId: 'bob', active: true };
  beforeEach(async () => {
    ctx = setup();
    await ctx.labelStore.add({ verdictId: 'SV-1', caseId: 'CASE-1', policyId: 'TS-MSG-OFFPLATFORM-PAY', label: 'violation', predicted: true, reviewer: 'carol', source: 'review_queue' });
    appeal = await ctx.svc.file({ sellerId: SELLER, targetType: 'message', targetId: 'MSG-1', text: TEXT });
  });

  it('refuses every earlier reviewer (case resolution AND review labels), server-side, case-insensitively', async () => {
    await expect(ctx.svc.decide(appeal.appealId, { reviewer: alice, outcome: 'overturned' })).rejects.toMatchObject({ code: 'second_reviewer_required', status: 403 });
    await expect(ctx.svc.decide(appeal.appealId, { reviewer: { reviewerId: 'carol', active: true }, outcome: 'overturned' })).rejects.toMatchObject({ code: 'second_reviewer_required' });
    await expect(ctx.svc.decide(appeal.appealId, { reviewer: { reviewerId: 'dave', active: false }, outcome: 'upheld' })).rejects.toMatchObject({ status: 403 });
    await expect(ctx.svc.decide(appeal.appealId, { reviewer: bob, outcome: 'maybe' })).rejects.toMatchObject({ code: 'invalid_outcome', status: 400 });
    expect(ctx.audit.record).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'appeal.decided' }));
  });

  it('a reviewer whose label was superseded before the decision is still refused (F1)', async () => {
    for (const [id, row] of ctx.db.tables.get('safety_labels') ?? []) if (row.data.reviewer === 'carol') ctx.db.tables.get('safety_labels').delete(id);
    expect((await ctx.labelStore.list({ verdictId: 'SV-1' })).some(l => l.reviewer === 'carol')).toBe(false);
    // priorReviewersAtFiling captured carol at filing time
    await expect(ctx.svc.decide(appeal.appealId, { reviewer: { reviewerId: ' CAROL ', active: true }, outcome: 'overturned' })).rejects.toMatchObject({ code: 'second_reviewer_required', status: 403 });
  });

  it('case.reviewers accumulated by relabels also block (F1)', async () => {
    ctx.db.tables.get('cases').get('CASE-1').data.reviewers = ['frank'];
    await expect(ctx.svc.decide(appeal.appealId, { reviewer: { reviewerId: 'Ｆrank', active: true }, outcome: 'overturned' })).rejects.toMatchObject({ code: 'second_reviewer_required' });
  });

  it('an inspector-only reviewer superseded before filing is still refused; a chain of supersessions blocks the first (plan e I1)', async () => {
    // alice -> bob -> carol on a verdict with no case: each superseding label carries the earlier reviewers forward.
    const lbl = (reviewer, supersededReviewers) => ({ verdictId: 'SV-L', policyId: 'TS-LST-SCAM-PATTERN', label: 'violation', predicted: true, reviewer, source: 'inspector', supersededReviewers });
    await ctx.labelStore.add(lbl('alice', []));
    for (const [id] of ctx.db.tables.get('safety_labels')) if (ctx.db.tables.get('safety_labels').get(id).data.reviewer === 'alice') ctx.db.tables.get('safety_labels').delete(id);
    await ctx.labelStore.add(lbl('bob', ['alice']));
    for (const [id, row] of ctx.db.tables.get('safety_labels')) if (row.data.reviewer === 'bob') ctx.db.tables.get('safety_labels').delete(id);
    await ctx.labelStore.add(lbl('carol', ['alice', 'bob']));
    const a = await ctx.svc.file({ sellerId: SELLER, targetType: 'listing', targetId: 'LST-1', text: TEXT });
    expect(a.priorReviewersAtFiling).toEqual(['alice', 'bob', 'carol']);
    await expect(ctx.svc.decide(a.appealId, { reviewer: { reviewerId: 'Alice', active: true }, outcome: 'overturned' })).rejects.toMatchObject({ code: 'second_reviewer_required', status: 403 });
  });

  it('a re-filed appeal excludes the deciders of earlier appeals on the same target (M3)', async () => {
    const dave = { reviewerId: 'dave', active: true };
    await ctx.svc.decide(appeal.appealId, { reviewer: dave, outcome: 'upheld' });
    const second = await ctx.svc.file({ sellerId: SELLER, targetType: 'message', targetId: 'MSG-1', text: TEXT });
    await expect(ctx.svc.decide(second.appealId, { reviewer: { reviewerId: ' DAVE', active: true }, outcome: 'overturned' })).rejects.toMatchObject({ code: 'second_reviewer_required', status: 403 });
    await expect(ctx.svc.decide(second.appealId, { reviewer: { reviewerId: 'erin', active: true }, outcome: 'overturned' })).resolves.toMatchObject({ status: 'decided' });
  });

  it('fails closed when any priorReviewers lookup hits its cap (final review M2): 403 second_reviewer_unverifiable, nothing written', async () => {
    const labelsBefore = (await ctx.labelStore.list({ verdictId: 'SV-1' })).length;
    const realList = ctx.labelStore.list.bind(ctx.labelStore);
    // labels cap (500)
    ctx.labelStore.list = async (q) => (q.verdictId ? Array.from({ length: 500 }, (_, i) => ({ labelId: `L${i}`, reviewer: `r${i}`, source: 'review_queue' })) : realList(q));
    await expect(ctx.svc.decide(appeal.appealId, { reviewer: { reviewerId: 'erin', active: true }, outcome: 'overturned' })).rejects.toMatchObject({ code: 'second_reviewer_unverifiable', status: 403 });
    ctx.labelStore.list = realList;
    // cases cap (20)
    for (let i = 0; i < 19; i++) put(ctx.db, 'cases', `CASE-X${i}`, { caseId: `CASE-X${i}`, type: 'trust_safety', entityId: 'MSG-1' });
    await expect(ctx.svc.decide(appeal.appealId, { reviewer: { reviewerId: 'erin', active: true }, outcome: 'overturned' })).rejects.toMatchObject({ code: 'second_reviewer_unverifiable', status: 403 });
    for (let i = 0; i < 19; i++) ctx.db.tables.get('cases').delete(`CASE-X${i}`);
    // appeals cap (200)
    const realQuery = ctx.db.query.bind(ctx.db);
    ctx.db.query = async (table, where, params, limit) => (table === 'safety_appeals' && limit === 200 && /targetKey/.test(where) ? Array.from({ length: 200 }, () => ({ data: {} })) : realQuery(table, where, params, limit));
    await expect(ctx.svc.decide(appeal.appealId, { reviewer: { reviewerId: 'erin', active: true }, outcome: 'overturned' })).rejects.toMatchObject({ code: 'second_reviewer_unverifiable', status: 403 });
    ctx.db.query = realQuery;
    expect((await ctx.labelStore.list({ verdictId: 'SV-1' })).length).toBe(labelsBefore);
    expect((await ctx.svc.get(appeal.appealId)).status).toBe('open');
    // uncapped: a fresh reviewer decides normally
    await expect(ctx.svc.decide(appeal.appealId, { reviewer: { reviewerId: 'erin', active: true }, outcome: 'overturned' })).resolves.toMatchObject({ status: 'decided' });
  });

  it('two concurrent filings on one target: one accepted, one rejected as already open (final review M1)', async () => {
    const results = await Promise.allSettled([
      ctx.svc.file({ sellerId: SELLER, targetType: 'listing', targetId: 'LST-1', text: TEXT }),
      ctx.svc.file({ sellerId: SELLER, targetType: 'listing', targetId: 'LST-1', text: TEXT })
    ]);
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.filter(r => r.status === 'rejected');
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason).toMatchObject({ code: 'already_appealed', status: 409 });
  });

  it('overturned -> benign appeal label (original label kept), decision recorded, audited, nothing applied without applyToHold', async () => {
    const decided = await ctx.svc.decide(appeal.appealId, { reviewer: bob, outcome: 'overturned', note: 'context: shipping question; mail me at r@example.com' });
    const labels = await ctx.labelStore.list({ verdictId: 'SV-1' });
    expect(labels.map(l => [l.label, l.source, l.reviewer])).toEqual(expect.arrayContaining([['violation', 'review_queue', 'carol'], ['benign', APPEAL_LABEL_SOURCE, 'bob']]));
    expect(labels.find(l => l.source === APPEAL_LABEL_SOURCE)).toMatchObject({ policyId: 'TS-MSG-OFFPLATFORM-PAY', policyVersion: 3, predicted: true, caseId: 'CASE-1' });
    expect(decided).toMatchObject({ status: 'decided', decision: { outcome: 'overturned', reviewerId: 'bob', labelSkipped: null, applied: { kind: 'none', reason: 'not_requested' } } });
    expect(decided.decision.note).not.toContain('r@example.com');
    expect(ctx.eventBus.publish).not.toHaveBeenCalled();
    expect(ctx.audit.record).toHaveBeenCalledWith(expect.objectContaining({ type: 'appeal.decided', actor: 'bob', subject: { kind: 'appeal', id: appeal.appealId }, summary: expect.objectContaining({ outcome: 'overturned', targetType: 'message', labelled: true, appliedToHold: false }) }));
    await expect(ctx.svc.decide(appeal.appealId, { reviewer: { reviewerId: 'erin', active: true }, outcome: 'upheld' })).rejects.toMatchObject({ code: 'already_decided', status: 409 });
  });

  it('applyToHold on a held message publishes the existing label event (ids only); never for listings', async () => {
    const decided = await ctx.svc.decide(appeal.appealId, { reviewer: bob, outcome: 'overturned', applyToHold: true });
    expect(ctx.eventBus.publish).toHaveBeenCalledWith('safety:label:recorded', { labelId: decided.decision.labelId, caseId: 'CASE-1', verdictId: 'SV-1', policyId: 'TS-MSG-OFFPLATFORM-PAY', label: 'benign', entityType: 'message', entityId: 'MSG-1' });
    expect(decided.decision.applied).toEqual({ kind: 'message_hold', via: 'safety:label:recorded' });
    const listingAppeal = await ctx.svc.file({ sellerId: SELLER, targetType: 'listing', targetId: 'LST-1', text: TEXT });
    const l = await ctx.svc.decide(listingAppeal.appealId, { reviewer: bob, outcome: 'overturned', applyToHold: true });
    expect(l.decision.applied).toEqual({ kind: 'none', reason: 'no_existing_automatic_path' });
    expect(l.decision.nextStep).toMatchObject({ kind: 'human_route', route: 'PATCH /api/listing/listings/:listingId/status', caveat: expect.stringContaining('re-suspend') });
    expect(ctx.eventBus.publish).toHaveBeenCalledTimes(1);
  });

  it('no policy -> decision recorded without a label', async () => {
    ctx.db.tables.get('messages').get('MSG-3').data.deliveryState = 'held';
    const a = await ctx.svc.file({ sellerId: SELLER, targetType: 'message', targetId: 'MSG-3', text: TEXT });
    const d = await ctx.svc.decide(a.appealId, { reviewer: bob, outcome: 'upheld' });
    expect(d.decision).toMatchObject({ labelId: null, labelSkipped: 'no_policy' });
  });

  it('concurrent decisions in one process: exactly one wins', async () => {
    const results = await Promise.allSettled([ctx.svc.decide(appeal.appealId, { reviewer: bob, outcome: 'upheld' }), ctx.svc.decide(appeal.appealId, { reviewer: { reviewerId: 'erin', active: true }, outcome: 'overturned' })]);
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.find(r => r.status === 'rejected').reason).toBeInstanceOf(AppealError);
    expect((await ctx.labelStore.list({ verdictId: 'SV-1' })).filter(l => l.source === APPEAL_LABEL_SOURCE)).toHaveLength(1);
  });
});
