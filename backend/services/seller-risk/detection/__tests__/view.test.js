// seller plan S3 Task 3: what the pages get of a stored review priority.
import { describe, it, expect } from 'vitest';
import { confirmed, contradicted, AT, BAD, BLOCKED_LINK, DETAILS, GOOD, KEY, LATER, honestOf, honestWithAnswers, linksOf } from './helpers.js';
import { honestAssessmentView } from '../../view.js';
import { stillAbout } from '../../verification/outside.js';
import { pointsNow } from '../points.js';
import { reviewOf } from '../review.js';
import { STATED, reviewPriorityView } from '../view.js';

const MADE = '2026-12-26T12:00:00.000Z';
const sellerOf = (honestAssessment, linkAssessment = linksOf(), more = {}) => {
  const seller = { status: 'UNDER_REVIEW', email: 'ann@example.com', honestAssessment, linkAssessment, ...more };
  return { ...seller, reviewPriority: { ...reviewOf(seller, pointsNow()), at: MADE } };
};

describe('reviewPriorityView', () => {
  it('gives the priority, its reasons and what it rests on, and nothing else', () => {
    expect(reviewPriorityView(sellerOf(honestOf([...BAD, contradicted('sanctions', 'list_match')]), BLOCKED_LINK))).toEqual({
      state: 'current', renewed: [], older: [], priority: 'high', answered: 4, of: 9, notes: ['sanctions_match_first'], at: MADE, version: 'seller-priority-v1', checksAt: AT, checksRenewedAt: null, linksAt: AT, simulated: false,
      reasons: [
        { code: 'linked_to_blocked', side: 'against', points: 17 }, { code: 'bank_mismatch', side: 'against', points: 10 }, { code: 'email_disposable', side: 'against', points: 6 },
        { code: 'sanctions_list_match', side: 'against', points: 2 }, { code: 'identity_confirmed', side: 'for', points: 0 },
      ],
    });
    expect(reviewPriorityView(sellerOf(honestOf(GOOD))).reasons).toContainEqual({ code: 'bank_confirmed', side: 'for', points: -1 });
  });
  it('null when none was made, and the mark of a simulated seller', () => {
    for (const s of [null, undefined, {}, { reviewPriority: null }]) expect(reviewPriorityView(s)).toBe(null);
    expect(reviewPriorityView(sellerOf(honestOf(GOOD), linksOf(), { simulated: true })).simulated).toBe(true);
  });
  it('says when an assessment is another one by now, also when that is gone', () => {
    const seller = sellerOf(honestOf(BAD));
    const of = (change) => { const { state, renewed, priority } = reviewPriorityView({ ...seller, ...change }); return [state, renewed, priority]; };
    expect(of({ linkAssessment: linksOf({ at: LATER }) })).toEqual(['outdated', ['links'], 'high']);
    expect(of({ honestAssessment: honestOf(GOOD, { renewedAt: LATER }) })).toEqual(['outdated', ['checks'], 'high']);
    expect(of({ honestAssessment: null, linkAssessment: undefined })).toEqual(['outdated', ['checks', 'links'], 'high']);
    expect(reviewPriorityView(sellerOf(honestOf(GOOD), null))).toMatchObject({ state: 'current', linksAt: null, notes: ['unread_links'] });
  });
  describe('details that changed since', () => {
    const outside = (over = {}, honest = honestWithAnswers([contradicted('bank', 'mismatch')]), links = linksOf()) => ({ ...sellerOf(honest, links, DETAILS), ...over });
    const of = (seller, options = { key: KEY }) => { const { state, renewed, older } = reviewPriorityView(seller, options); return [state, renewed, older]; };
    it('an outside answer that counts is about the details stated now, or the priority is not current', () => {
      expect(of(outside())).toEqual(['current', [], []]);
      expect(honestAssessmentView(outside(), { key: KEY }).honest).toMatchObject({ contradicted: [{ check: 'bank', reason: 'mismatch' }] });   // the page of the checks agrees
      for (const change of [{ accountNumber: '9' }, { name: 'Bob Invented' }, { businessName: 'Other Ltd' }, { simulated: true }]) expect([change, ...of(outside(change))]).toEqual([change, 'outdated', [], ['answer_dropped']]);
      expect(of(outside({ documentNumber: 'X1' }))).toEqual(['current', [], []]);   // it was about the bank account
      for (const options of [{}, { key: null }, { key: 'cd'.repeat(32) }]) expect(of(outside(), options)).toEqual(['outdated', [], ['answer_dropped']]);
    });
    it('new bank details with new links: the priority was made again, from the old answer', () => {
      const changed = { ...outside(), accountNumber: '9', linkAssessment: linksOf({ at: LATER, different: { taxId: 1, bankAccount: 2 } }) };
      expect(of({ ...changed, reviewPriority: { ...reviewOf(changed, pointsNow()), at: MADE } })).toEqual(['outdated', [], ['answer_dropped', 'checks_before_change']]);
    });
    it('an answer that was set aside is told too', () => {
      const aside = honestWithAnswers([], { setAside: [{ check: 'bank', reason: 'other_details', finding: 'contradicted' }] });
      expect(of(outside({}, aside))).toEqual(['outdated', [], ['answer_set_aside']]);
      expect(honestAssessmentView(outside({}, aside), { key: KEY }).honest.verificationSetAside).toHaveLength(1);
    });
    it('without outside answers: links that are newer than the checks of a seller who stated different details', () => {
      const seller = (at, different) => sellerOf(honestOf(GOOD), linksOf({ at, different }));
      expect(of(seller(LATER, { bankAccount: 2 }))).toEqual(['outdated', [], ['checks_before_change']]);
      for (const [at, different] of [[LATER, { bankAccount: 1 }], [AT, { bankAccount: 2 }], [LATER, {}]]) expect(of(seller(at, different))).toEqual(['current', [], []]);
    });
    it('of an assessment that is another one by now nothing is said about its answers', () => {
      expect(of({ ...outside({ accountNumber: '9' }), honestAssessment: honestWithAnswers([contradicted('bank', 'mismatch')], { renewedAt: LATER }) })).toEqual(['outdated', ['checks'], []]);
    });
    it('no detail is given out, and those that are read are the ones that the list asks for', () => {
      expect(JSON.stringify(reviewPriorityView(outside({ accountNumber: '918273645' }), { key: KEY }))).not.toMatch(/918273645|Invented|slv_/);
      const read = new Set();
      const honest = honestWithAnswers([contradicted('bank', 'mismatch'), confirmed('identity', 'verified')]);
      const watched = (over) => new Proxy({ ...DETAILS, ...over }, { get: (target, name) => { read.add(name); return target[name]; } });
      for (const over of [{}, { name: '' }]) stillAbout(watched(over), honest.verification, KEY);
      expect([...read].sort()).toEqual([...STATED, 'sellerId', 'simulated'].sort());
    });
  });
  it('a row with one wrong part is unreadable as a whole', () => {
    const seller = sellerOf(honestOf(BAD));
    const p = seller.reviewPriority;
    for (const change of [
      { priority: 'low' }, { priority: 'normal' }, { sum: 1 }, { items: [] }, { items: [...p.items, { code: 'nigerian', points: 20 }] }, { items: p.items.map(i => ({ ...i, points: 1 })) }, { items: [...p.items, p.items[0]] },
      { notes: ['x'] }, { notes: ['unread_SECRET'] }, { notes: ['unread_links'] }, { at: 'x' }, { version: 'v9' }, { basedOn: { answered: 9, of: 9 } }, { extra: 1 }, { madeFrom: null }, { madeFrom: { ...p.madeFrom, checks: { at: 'x' } } },
    ]) expect([change, reviewPriorityView({ ...seller, reviewPriority: { ...p, ...change } })]).toEqual([change, { state: 'unreadable', simulated: false }]);
    for (const reviewPriority of ['x', 7, [], {}]) expect(reviewPriorityView({ ...seller, reviewPriority })).toEqual({ state: 'unreadable', simulated: false });
    // consistent in itself, but not what the assessments it names give
    expect(reviewPriorityView({ ...seller, honestAssessment: honestOf(GOOD) }).state).toBe('unreadable');
  });
  it('without the right points there is none, whatever is stored', () => {
    const points = () => { throw new Error('x'); };
    for (const s of [sellerOf(honestOf(BAD)), {}]) expect(reviewPriorityView(s, { points })).toEqual({ state: 'unavailable', simulated: false });
  });
});
