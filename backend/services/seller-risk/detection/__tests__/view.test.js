// seller plan S3 Task 3: what the pages get of a stored review priority.
import { describe, it, expect } from 'vitest';
import { contradicted, AT, BAD, BLOCKED_LINK, GOOD, LATER, honestOf, linksOf } from './helpers.js';
import { pointsNow } from '../points.js';
import { reviewOf } from '../review.js';
import { reviewPriorityView } from '../view.js';

const MADE = '2026-12-26T12:00:00.000Z';
const sellerOf = (honestAssessment, linkAssessment = linksOf(), more = {}) => {
  const seller = { status: 'UNDER_REVIEW', email: 'ann@example.com', honestAssessment, linkAssessment, ...more };
  return { ...seller, reviewPriority: { ...reviewOf(seller, pointsNow()), at: MADE } };
};

describe('reviewPriorityView', () => {
  it('gives the priority, its reasons and what it rests on, and nothing else', () => {
    expect(reviewPriorityView(sellerOf(honestOf([...BAD, contradicted('sanctions', 'list_match')]), BLOCKED_LINK))).toEqual({
      state: 'current', renewed: [], priority: 'high', answered: 4, of: 9, notes: ['sanctions_match_first'], at: MADE, version: 'seller-priority-v1', checksAt: AT, checksRenewedAt: null, linksAt: AT, simulated: false,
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
