// backend/services/kya/__tests__/liability-two-reviewers.test.js — ruling U32: naming the account holder needs two different reviewers, like an override.
// One value of config/kya-liability-review-v1.json decides for which parties that is so.
import { describe, it, expect, beforeEach, vi } from 'vitest';
const dbRef = vi.hoisted(() => ({ current: null }));
vi.mock('../../../shared/common/database-factory.js', () => ({ getDbOps: () => dbRef.current }));
const { liabilityWorld, OUTSIDE, ANA, BEN, CAZ } = await import('./helpers/liability-world.js');
const { loadLiabilityReview, checkLiabilityReview } = await import('../liability/review-rule.js');

const AUTHORISED = { ...OUTSIDE, codes: ['reservation_ok'], scope: 'in_scope', reservation: 'settled', compared: { ...OUTSIDE.compared, counterparty: 'same' } };
let w; let d;
const world = async (options = {}) => { w = liabilityWorld({ dbRef, ...options }); await w.operator(); d = w.dispute(1); w.facts[d.disputeId] = AUTHORISED; await w.svc.sweep(); expect((await w.row(d)).proposal.party).toBe('principal'); };
const confirm = (reviewer) => w.confirm(d, reviewer, 'principal');
beforeEach(() => world());

describe('a proposal against the principal', () => {
  it('one reviewer is not enough, also twice; a second one confirms it, and nothing is said to the outside before', async () => {
    expect(await confirm(ANA)).toEqual({ status: 'proposed', pendingSecondReview: true, version: 2 });
    await expect(confirm(ANA)).rejects.toMatchObject({ code: 'second_reviewer_required' });
    expect([(await w.row(d)).status, w.rows('risk_events').length]).toEqual(['proposed', 0]);
    expect(await confirm(BEN)).toEqual({ status: 'confirmed', pendingSecondReview: false, version: 3 });
    expect((await w.row(d)).confirmed).toMatchObject({ party: 'principal', override: false, reviewerId: 'ben', firstReviewerId: 'ana', reasonCode: 'evidence_reviewed' });
    expect(w.audit.map(e => [e.type, e.actor])).toEqual([['kya.liability_approval_recorded', 'ana'], ['kya.liability_confirmed', 'ben']]);
  });
  it('the first approval counts for 24 hours, for this party and for this proposal only', async () => {
    await confirm(ANA); w.now += 24 * 3600e3; expect((await confirm(BEN)).pendingSecondReview).toBe(true);
    await w.svc.confirm({ ...(await w.at(d)), party: 'platform', reasonCode: 'override_documented', reviewer: CAZ }); expect((await confirm(ANA)).pendingSecondReview).toBe(true);
    w.facts[d.disputeId] = { ...AUTHORISED, unusualIntent: true }; await w.svc.sweep();
    expect(await w.row(d)).toMatchObject({ version: 6, pendingApproval: null }); expect((await confirm(BEN)).pendingSecondReview).toBe(true);
  });
  it('two at once from the same screen: one approval, and the other has to read the case again', async () => {
    const at = await w.at(d); const r = await Promise.allSettled([ANA, BEN].map(reviewer => w.svc.confirm({ ...at, party: 'principal', reasonCode: 'evidence_reviewed', reviewer })));
    expect(r.map(x => x.value?.status ?? x.reason.code)).toEqual(['proposed', 'version_conflict']); expect(w.svc.status().confirmed).toBe(0);
  });
  it('proposals against the operator and the platform stay with one', async () => {
    const [o, p] = [w.dispute(2), w.dispute(3)]; w.facts[p.disputeId] = { ...AUTHORISED, codes: ['replay'], reservation: 'none' }; await w.svc.sweep();
    expect([(await w.row(o)).proposal.party, (await w.row(p)).proposal.party]).toEqual(['operator', 'platform']);
    for (const [x, party] of [[o, 'operator'], [p, 'platform']]) expect((await w.confirm(x, ANA, party)).status, party).toBe('confirmed');
  });
});

describe('a screen from before the first approval says "nothing is confirmed until the second", so it can never be the second', () => {
  const reopened = async () => { await confirm(ANA); await confirm(BEN); await w.svc.reopen({ ...(await w.at(d)), reasonCode: 'new_evidence', reviewer: CAZ }); };
  it.each([['a proposal against the account holder', async () => {}, 'principal', 'evidence_reviewed'], ['an override', async () => {}, 'platform', 'override_documented'], ['a reopened case', reopened, 'principal', 'evidence_reviewed']])('%s', async (_n, before, party, reasonCode) => {
    await before(); const seen = await w.at(d); const go = (reviewer, at) => w.svc.confirm({ ...at, party, reasonCode, reviewer });
    expect(await go(ANA, seen)).toEqual({ status: 'proposed', pendingSecondReview: true, version: seen.version + 1 });
    const stored = await w.row(d); const said = w.audit.length;
    for (const reviewer of [BEN, ANA]) await expect(go(reviewer, seen)).rejects.toMatchObject({ code: 'version_conflict', status: 409 });   // ANA: the same request sent again
    await expect(go(ANA, await w.at(d))).rejects.toMatchObject({ code: 'second_reviewer_required' });
    expect(await w.row(d)).toEqual(stored); expect(w.audit).toHaveLength(said);
    expect(await go(BEN, await w.at(d))).toMatchObject({ status: 'confirmed', pendingSecondReview: false });
  });
  it('nor can a screen that shows the first approval of another party', async () => {
    await confirm(ANA); const seen = await w.at(d); await w.svc.confirm({ ...seen, party: 'platform', reasonCode: 'override_documented', reviewer: CAZ });
    await expect(w.svc.confirm({ ...seen, party: 'platform', reasonCode: 'override_documented', reviewer: BEN })).rejects.toMatchObject({ code: 'version_conflict' });
  });
});

describe('the switch', () => {
  it('names the principal only, and is the one thing that decides', async () => {
    const rule = loadLiabilityReview(); expect(rule).toMatchObject({ version: 'kya-liability-review-v1', twoReviewersFor: ['principal'] }); expect(Object.isFrozen(rule.twoReviewersFor)).toBe(true);
    await world({ reviewRule: { twoReviewersFor: [] } }); expect((await confirm(ANA)).status).toBe('confirmed');
    await world({ reviewRule: { twoReviewersFor: ['operator'] } }); const o = w.dispute(2); await w.svc.sweep(); expect((await w.confirm(o)).pendingSecondReview).toBe(true);
  });
  it('a file with another version, an unknown or repeated party, or none at all is refused', () => {
    for (const bad of [null, {}, { version: 'v2', twoReviewersFor: [] }, { version: 'kya-liability-review-v1' }, ...[['nobody'], ['principal', 'principal'], 'principal'].map(twoReviewersFor => ({ version: 'kya-liability-review-v1', twoReviewersFor }))]) expect(() => checkLiabilityReview(bad), JSON.stringify(bad)).toThrow('liability_review_invalid');
    expect(checkLiabilityReview({ version: 'kya-liability-review-v1', twoReviewersFor: [] }).twoReviewersFor).toEqual([]);
  });
});
