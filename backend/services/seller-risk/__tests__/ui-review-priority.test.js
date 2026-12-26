// seller plan S3 Task 4: the review priority on the seller page and the list of the sellers that wait: the words, what may not be said, the order that only
// the reader changes. The answers come from the real views, made of stored assessments.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as React from 'react';
import { mount, stubServer, stubStorage, words } from '../../../__tests__/helpers/mini-dom.js';
import { AT, BAD, BLOCKED_LINK, contradicted, DETAILS, GOOD, honestOf, honestWithAnswers, KEY, LATER, linksOf, waitingDb } from '../detection/__tests__/helpers.js';
import { CHECKS } from '../checks/result.js';
import { FINDINGS } from '../detection/findings.js';
import { pointsNow } from '../detection/points.js';
import { PRIORITIES } from '../detection/priority.js';
import { reviewOf } from '../detection/review.js';
import { GROUPS, sellersToReview } from '../detection/review-list.js';
import { OLDER, reviewPriorityView } from '../detection/view.js';
import { honestAssessmentView } from '../view.js';
import * as f from '../../../../src/components/seller-risk/reviewPriorityFormat.js';

const { MemoryRouter } = await import('react-router-dom');
const { default: HonestAssessment } = await import('../../../../src/components/seller-risk/HonestAssessment.jsx');
const { default: SellersToReview } = await import('../../../../src/components/seller-risk/SellersToReview.jsx');

let page; let server; let answer;
beforeEach(() => { stubStorage({}); vi.spyOn(console, 'error').mockImplementation(() => {}); });
afterEach(async () => { await page?.unmount(); page = null; server?.restore(); vi.restoreAllMocks(); });
async function open(element, data) {
  await page?.unmount(); server?.restore();
  answer = () => data; server = stubServer((p) => answer(p));
  page = await mount(React.createElement(MemoryRouter, { initialEntries: ['/x'] }, element));
  return page.text();
}
const sellerOf = (honestAssessment, linkAssessment = linksOf(), more = {}) => {
  const seller = { status: 'UNDER_REVIEW', honestAssessment, linkAssessment };
  return { ...seller, reviewPriority: { ...reviewOf(seller, pointsNow()), at: '2026-12-26T12:00:00.000Z' }, ...more };
};
const show = (seller, options) => { const priority = reviewPriorityView(seller, options); return open(React.createElement(HonestAssessment, { sellerId: 'ME' }), { ...honestAssessmentView(seller), ...(priority && { priority }) }); };
/** The words of the part under this heading. */
const under = (level, title) => words(page.root.all(n => n.localName === level && words(n) === title)[0].parentNode);
const part = () => under('h4', 'Review priority');

describe('the words', () => {
  it('for every finding, priority, note and part', () => {
    expect(Object.keys(f.REASON_TEXT).sort()).toEqual(Object.keys(FINDINGS).sort());
    expect(Object.keys(f.SHORT_REASON).sort()).toEqual(Object.keys(FINDINGS).filter(c => FINDINGS[c].side === 'against').sort());
    expect(Object.keys(f.PRIORITY_TEXT)).toEqual([...PRIORITIES]);
    expect(Object.keys(f.PART_TEXT).sort()).toEqual([...CHECKS, 'checks', 'links', 'duplicates'].sort());
    expect(Object.keys(f.GROUP_TITLE)).toEqual([...GROUPS]);
  });
  it('no percentage, no guilt, no code', () => {
    const all = JSON.stringify([...Object.values(f).filter(v => typeof v === 'string'), ...[f.REASON_TEXT, f.SHORT_REASON, f.PRIORITY_TEXT, f.NOTE_TEXT, f.PART_TEXT].map(Object.values)]);
    expect(all).not.toMatch(/%|per ?cent|probab|guilt|score|criminal|fraudster|country of|nationality|_/i);
  });
});

describe('on the seller page', () => {
  it('a credit answer is no verdict', () => {
    expect(f.reasonText('credit_not_verified')).toBe('The credit check could not confirm the history, or found debts. Most people with debts are honest.');
    expect(JSON.stringify([f.REASON_TEXT, f.SHORT_REASON])).not.toMatch(/speaks against/);
  });
  it('the priority, reasons in sentences with points, for and against under headings of their own, and that it is a suggestion', async () => {
    await show(sellerOf(honestOf([...GOOD.slice(0, 2), contradicted('email', 'disposable')]), BLOCKED_LINK));
    const t = part();
    expect(t).toContain('High: look at this seller first');
    expect(under('h5', 'Speaks for an earlier look')).toBe('Speaks for an earlier look The seller has the bank account, tax id, ID document or register number of a blocked seller. That can also be a spouse or partner. (17 points towards an earlier look) The e-mail address is a throwaway one. Some people use one against advertising. (6 points towards an earlier look)');
    expect(under('h5', 'Speaks for the seller')).toBe('Speaks for the seller The bank account is in the name of the seller. (1 point towards a later look)');
    expect(under('h5', 'Found, but without weight for the order')).toContain('The identity was confirmed. (no points)');
    for (const s of [f.SUGGESTION, f.ORIGIN, '3 of 9 checks gave an answer.', 'Worked out 2026-12-26 12:00:00 UTC from the checks of 2026-12-26 10:00:00 UTC, and the links of 2026-12-26 10:00:00 UTC. Rules seller-priority-v1.']) expect(t).toContain(s);
    expect(t).not.toMatch(/%|22|_|older data|not waiting|simulated seller\./);
  });
  it('none was made, unreadable, no points: a sentence each and never a priority', async () => {
    await show({ status: 'UNDER_REVIEW', honestAssessment: honestOf(GOOD) });
    expect(part()).toBe(`Review priority ${f.NOT_MADE}`);
    const seller = sellerOf(honestOf(GOOD));
    await show({ ...seller, reviewPriority: { ...seller.reviewPriority, priority: 'high' } });
    expect(part()).toBe(`Review priority ${f.UNREADABLE}`);
    await show(seller, { points: () => { throw new Error('x'); } });
    expect(part()).toBe(`Review priority ${f.UNAVAILABLE}`);
    await open(React.createElement(HonestAssessment, { sellerId: 'ME' }), { present: {}, honest: null, priority: { state: 'new_code' } });
    expect(part()).toBe(`Review priority ${f.UNREADABLE}`);
  });
  it('details that changed since: a sentence for each case, also when the seller page has the key', async () => {
    const seller = { ...sellerOf(honestWithAnswers([contradicted('bank', 'mismatch')], { setAside: [{ check: 'identity', reason: 'other_details', finding: 'contradicted' }] }), linksOf({ at: LATER, different: { bankAccount: 2 } })), ...DETAILS };
    await show(seller, { key: KEY });
    expect(part()).not.toContain(f.OLDER_TEXT.answer_dropped);
    for (const code of ['answer_set_aside', 'checks_before_change']) expect(part()).toContain(f.OLDER_TEXT[code]);
    await show({ ...seller, accountNumber: '9' }, { key: KEY });
    expect(part()).toContain(f.OLDER_TEXT.answer_dropped); expect(part()).not.toContain('From older data: the');
    expect(Object.keys(f.OLDER_TEXT).sort()).toEqual([...OLDER].sort()); expect(Object.keys(f.OLDER_SHORT).sort()).toEqual([...OLDER].sort());
  });
  it('older data, a simulated seller, one that does not wait, and too little known', async () => {
    await show({ ...sellerOf(honestOf(BAD)), linkAssessment: linksOf({ at: LATER }), simulated: true, status: 'BLOCKED' });
    expect(part()).toContain('From older data: the links to other sellers of this seller have changed since.');
    expect(part()).toContain(f.SIMULATED_SELLER); expect(part()).toContain(f.NOT_WAITING);
    await show(sellerOf(honestOf([]), null));
    expect(part()).toContain('Normal: in the usual order'); expect(part()).toContain(f.NOTE_TEXT.too_little_known); expect(part()).toContain(f.NO_REASONS);
    expect(part()).toContain('Not counted, because it is missing or could not be read: links to other sellers.'); expect(part()).toContain('links were not known');
    await show(sellerOf(honestOf([...GOOD, contradicted('sanctions', 'list_match')])));
    expect(part()).toContain(f.NOTE_TEXT.sanctions_match_first);
  });
});

describe('the list of the sellers that wait', () => {
  const rowOf = (id, honest, links = linksOf(), more = {}) => { const s = honest ? sellerOf(honest, links) : {}; return { seller_id: id, created_at: AT, business_name: `Shop ${id}`, simulated_mark: null, stated: null, honest, links, priority: s.reviewPriority ?? null, ...more }; };
  const dataOf = (rows, failed) => sellersToReview({ db: waitingDb(rows, failed), isPostgres: () => true });
  const ROWS = [rowOf('OLD', null), rowOf('N1', honestOf(GOOD)), rowOf('H1', honestOf(BAD)), rowOf('H2', honestOf(BAD), BLOCKED_LINK, { simulated_mark: true }), rowOf('X', honestOf([]))];
  const start = async (rows = ROWS, failed = 0) => open(React.createElement(SellersToReview), await dataOf(rows, failed));
  const ids = () => page.root.all(n => n.localName === 'a').map(words);
  const heads = () => page.root.all(n => n.localName === 'h4').map(words);
  const pressed = () => page.buttons().filter(b => b.getAttribute('aria-pressed') === 'true').map(words);

  it('starts with the earliest sign-up; the reader sorts by priority and back; nothing is asked or sent for that', async () => {
    const t = await start();
    expect([ids(), heads(), pressed()]).toEqual([['OLD', 'N1', 'H1', 'H2', 'X'], [], ['Earliest sign-up first']]);
    expect(t).toContain('5 sellers wait for a review.'); expect(t).toContain(f.SUGGESTION); expect(words(page.find('status')[0])).toBe('Sorted by time of sign-up.');
    await page.click('Review priority first');
    expect([ids(), heads(), pressed()]).toEqual([['H2', 'H1', 'X', 'N1', 'OLD'], ['High (2)', 'Normal (2)', 'Not assessed (1)'], ['Review priority first']]);
    expect(page.text()).toContain(f.GROUP_NOTE.none); expect(words(page.find('status')[0])).toBe('Sorted by review priority: a possible match on a sanctions list before all others, then by priority and points. Where these are equal, the earliest sign-up is first.');
    await page.click('Earliest sign-up first');
    expect(ids()).toEqual(['OLD', 'N1', 'H1', 'H2', 'X']);
    expect(server.calls.map(c => [c.method, c.path])).toEqual([['GET', '/api/onboarding/sellers-to-review']]);
  });
  it('each seller with its priority in words, why, and a link to its page', async () => {
    await start();
    const items = page.root.all(n => n.localName === 'li').map(words);
    expect(items[0]).toBe('OLD Not assessed Shop OLD Signed up 2026-12-26 10:00:00 UTC');
    expect(items[3]).toBe('H2 High priority Simulated Shop H2 Linked to a blocked seller; bank account of another name Signed up 2026-12-26 10:00:00 UTC');
    expect(items[4]).toContain('Normal priority Shop X Too little known');
    expect(page.root.all(n => n.localName === 'a')[0].getAttribute('href')).toBe('/risk-profiles?seller=OLD');
  });
  it('says how many are missing because their evaluation failed, also when nobody waits', async () => {
    expect(await start()).not.toContain('evaluation');
    expect(await start(ROWS, 1)).toContain('1 seller is not in this list because the evaluation failed. A person has to look at that seller too.');
    expect(await start([], 1200)).toContain('1,200 sellers are not in this list because the evaluation failed. A person has to look at them too.');
  });
  it('claims no waiting time', async () => {
    const t = await start();
    await page.click('Review priority first');
    expect(t + page.text() + f.countText({ sellers: Array(1000), more: true })).not.toMatch(/waited|waiting time|longest/i);
    expect(f.countText({ sellers: Array(1000), more: true })).toBe('More than 1,000 sellers wait for a review. Only the 1,000 that signed up first are listed and compared.');
  });
  it('the keyboard goes on at the first new seller, also when the button is gone', async () => {
    const at = () => { const node = document.activeElement; return [node.localName, words(node)]; };
    await start(Array.from({ length: 60 }, (_, i) => rowOf(`N${i}`, honestOf(i < 55 ? GOOD : BAD))));
    await page.click('Show more (35 not shown)'); expect(at()).toEqual(['a', 'N25']);
    await page.click('Show more (10 not shown)'); expect(at()).toEqual(['a', 'N50']);
    await page.click('Review priority first'); expect(at()).toEqual(['button', 'Review priority first']);
    await page.click('Show more (35 not shown)'); expect(at()).toEqual(['a', 'N20']);
    await page.click('Refresh the list'); expect(at()).toEqual(['button', 'Refresh the list']);
  });
  it('more are shown when asked for; the numbers of the groups are those of all', async () => {
    await start([...Array.from({ length: 30 }, (_, i) => rowOf(`N${i}`, honestOf(GOOD))), rowOf('H', honestOf(BAD))]);
    expect(ids()).toHaveLength(25);
    await page.click('Review priority first');
    expect([ids()[0], heads()]).toEqual(['H', ['High (1)', 'Normal (30)']]);
    await page.click('Show more (6 not shown)');
    expect(ids()).toHaveLength(31); expect(page.buttons().map(words).some(b => b.startsWith('Show more'))).toBe(false);
  });
  it('nobody waits, more than are read, loading and an error with a retry', async () => {
    expect(await start([])).toContain('No seller waits for a review.');
    expect(f.countText({ sellers: ROWS, more: true })).toBe('More than 5 sellers wait for a review. Only the 5 that signed up first are listed and compared.');
    expect(await open(React.createElement(SellersToReview), { status: 500, error: 'The list could not be read.' })).toContain('The list could not be read.');
    expect(page.text()).not.toContain('No seller waits');
    const data = await dataOf(ROWS); answer = () => data;
    await page.click('Retry');
    expect(ids()).toHaveLength(5);
  });
  it('an unknown group is told as not assessed', () => {
    expect(f.badgeText({ group: 'new', state: 'current' })).toBe('Not assessed');
    expect(f.badgeText({ group: 'none', state: 'unreadable' })).toBe('Priority not readable');
    expect(f.whyLine({ reasons: ['new'], notes: [], state: 'outdated', renewed: ['checks'], older: [] })).toBe('From older data');
    expect(f.whyLine({ reasons: [], notes: [], state: 'outdated', renewed: [], older: ['answer_dropped', 'checks_before_change'] })).toBe('An outside answer may be about older details; the checks may be about older details');
    expect(f.whyLine({ reasons: [], notes: [], state: 'outdated', renewed: [], older: ['new'] })).toBe('From older data');
    expect(f.whyLine({ reasons: ['sanctions_list_match'], notes: ['sanctions_match_first'], state: 'current' })).toBe('Possible match on a sanctions list');
    expect(f.whyLine({ reasons: [], notes: [], state: 'current' })).toBe(null);
  });
});
