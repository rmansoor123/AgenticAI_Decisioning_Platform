// seller verification Task 3: the honest assessment made again after an answer.
import { describe, it, expect, vi } from 'vitest';
import { assessSeller } from '../../assess.js';
import { checkResult, unknownResult } from '../../checks/result.js';
import { reviewPriorityView } from '../../detection/view.js';
import { PRIORITY_LIMIT_MS, renewHonestAssessment } from '../../record.js';
import { honestAssessmentView } from '../../view.js';
import { sellerDb } from './helpers/seller-db.js';

const KEY = 'ab'.repeat(32), AT = '2026-12-26T12:00:00.000Z', LATER = Date.parse('2026-12-26T15:00:00.000Z');
const SELLER = Object.freeze({ sellerId: 'SLR-1', name: 'Ann Invented', businessName: 'Invented Crates Ltd', documentNumber: 'P94837201', routingNumber: '110000000', accountNumber: '1111222233', country: 'US', status: 'BLOCKED', onboardingRiskAssessment: { decision: 'REJECT', riskScore: 80, evaluatedAt: AT } });
const FACTS = { bank: { ownershipMatch: true }, identity: { nameMatch: true } };
const confirmed = (check) => checkResult({ check, outcome: 'confirmed', reason: 'verified', basis: 'provider', source: check === 'bank' ? 'plaid' : 'stripe-identity', simulated: false, checkedAt: AT, facts: FACTS[check] });
const against = (check) => checkResult({ check, outcome: 'contradicted', reason: 'mismatch', basis: 'provider', source: 'plaid', simulated: false, checkedAt: AT, facts: {} });
const notRun = (check) => unknownResult(check, 'not_run');

async function setup({ results = [confirmed('identity'), notRun('bank')], links, seller = {} } = {}) {
  const t = sellerDb();
  const honestAssessment = await assessSeller({ sellerData: SELLER, evidence: [], screenPerson: async () => null, findDuplicates: async () => [], now: () => Date.parse(AT), links });
  t.put('SLR-1', { ...SELLER, honestAssessment, ...seller });
  const s = { ...t, results, clock: LATER, setAside: [], answersFor: vi.fn(async () => ({ results: s.results, setAside: s.setAside })), row: () => t.sellers.get('SLR-1') };
  s.renew = (over = {}) => renewHonestAssessment({ db: s.db, sellerId: 'SLR-1', answersFor: s.answersFor, key: KEY, now: () => s.clock, isPostgres: () => true, ...over });
  s.view = () => honestAssessmentView(s.row(), { key: KEY });
  return s;
}
const codeOf = (promise) => promise.then(v => `resolved ${v}`, e => e.code);
const checksOf = (a, check) => a.checks.filter(c => c.check === check).map(c => `${c.outcome}/${c.reason}`);

describe('renewHonestAssessment', () => {
  it('makes the decision again, says when, and changes nothing else of the seller', async () => {
    const s = await setup();
    const { honestAssessment: before, ...rest } = structuredClone(s.row());
    expect(await s.renew()).toBe('renewed');
    const { honestAssessment: after, reviewPriority: _made, ...restAfter } = s.row();
    expect(restAfter).toEqual(rest);
    expect(after).toMatchObject({ at: before.at, renewedAt: '2026-12-26T15:00:00.000Z', claims: before.claims, duplicates: before.duplicates });
    expect(checksOf(after, 'identity')).toEqual(['confirmed/verified']);
    expect(s.view().honest).toMatchObject({ action: after.action, renewedAt: after.renewedAt, missing: after.missing });
    expect(s.answersFor.mock.calls[0][0]).toMatchObject({ sellerId: 'SLR-1', accountNumber: SELLER.accountNumber });
  });
  it('twice gives the same, whatever the order of the keys in the database', async () => {
    const s = await setup();
    await s.renew();
    const first = structuredClone(s.row());
    s.row().honestAssessment = Object.fromEntries(Object.entries(s.row().honestAssessment).reverse());
    s.clock += 1000;
    expect(await s.renew()).toBe('unchanged');
    expect(s.row()).toEqual(first);
  });
  it('an answer that found nothing is said to be renewed, with the same decision', async () => {
    const s = await setup({ results: [unknownResult('identity', 'not_answered', { source: 'stripe-identity', checkedAt: AT }), notRun('bank')] });
    const before = structuredClone(s.row().honestAssessment);
    expect(await s.renew()).toBe('renewed');
    expect(s.row().honestAssessment).toEqual({ ...before, renewedAt: '2026-12-26T15:00:00.000Z' });
  });
  it('an answer that does not count any more brings the earlier check back', async () => {
    const s = await setup();
    const before = structuredClone(s.row().honestAssessment.checks);
    await s.renew();
    s.results = [notRun('identity'), notRun('bank')];
    expect(await s.renew()).toBe('renewed');
    expect(s.row().honestAssessment.checks).toEqual(before);
    expect(s.row().honestAssessment).not.toHaveProperty('verification');
  });
  it('takes the links as they are now', async () => {
    const link = (blocked) => ({ status: 'done', blocked, groupPartial: false, notCompared: 0, notComparedMore: false, missing: 0, at: AT });
    const s = await setup({ links: link(null), seller: { linkAssessment: link('linked_to_blocked') } });
    await s.renew();
    expect(s.row().honestAssessment).toMatchObject({ version: 'seller-honest-v2', links: { blocked: 'linked_to_blocked' } });
    expect(s.row().honestAssessment.reasons).toContain('linked_to_blocked');
    expect(s.view().honest.links.blocked).toBe('linked_to_blocked');
  });
  it.each([
    ['unavailable', { status: 'unavailable', reason: 'timeout', at: '2026-12-26T14:00:00.000Z' }], ['off', { status: 'off', reason: 'hash_key_missing', at: '2026-12-26T14:00:00.000Z' }], ['unreadable', 'x'],
  ])('a link assessment that is %s does not take back the stored answer about links', async (_name, linkAssessment) => {
    const done = (blocked) => ({ status: 'done', blocked, groupPartial: false, notCompared: 0, notComparedMore: false, missing: 0, at: AT });
    for (const blocked of ['linked_to_blocked', null]) {
      const s = await setup({ links: done(blocked), seller: { linkAssessment } });
      const { links } = structuredClone(s.row().honestAssessment);
      expect(await s.renew()).toBe('renewed');
      expect(s.row().honestAssessment.links).toEqual({ ...links, at: AT });
      expect(s.row().honestAssessment.reasons.includes('linked_to_blocked')).toBe(blocked !== null);
      expect(s.view()).not.toHaveProperty('unreadable');
      // a finished one always counts, also when it says less
      s.row().linkAssessment = { ...done(null), at: '2026-12-26T14:30:00.000Z' };
      await s.renew();
      expect(s.row().honestAssessment.links).toMatchObject({ blocked: 'none', at: '2026-12-26T14:30:00.000Z' });
    }
    const old = await setup({ seller: { linkAssessment } });
    await old.renew();
    expect(old.row().honestAssessment).toMatchObject({ version: 'seller-honest-v1' });
  });
  it('keeps the stored answer about links when the row has no newer one, and v1 without links', async () => {
    const s = await setup({ links: { status: 'done', blocked: 'linked_to_blocked', groupPartial: false, notCompared: 0, notComparedMore: false, missing: 0, at: AT } });
    const { links } = structuredClone(s.row().honestAssessment);
    await s.renew();
    expect(s.row().honestAssessment.links).toEqual(links);
    const old = await setup();
    await old.renew();
    expect(old.row().honestAssessment).toMatchObject({ version: 'seller-honest-v1' });
    expect(old.view().honest).not.toBeNull();
  });
  it('is done when the seller is gone, before or during it, or has no honest assessment', async () => {
    const s = await setup();
    s.hooks.onRenew = () => s.sellers.delete('SLR-1');
    expect(await s.renew()).toBe('seller_missing');
    expect(await s.renew()).toBe('seller_missing');
    s.put('SLR-1', SELLER);
    expect(await s.renew()).toBe('no_assessment');
    expect(s.row()).toEqual(SELLER);
  });
  it('waits for the assessment of a run that has just ended', async () => {
    const s = await setup();
    s.put('SLR-1', SELLER);
    s.clock = Date.parse(AT) + 5000;
    expect(await codeOf(s.renew())).toBe('assessment_running');
    s.clock = Date.parse(AT) + 60_000;
    expect(await s.renew()).toBe('no_assessment');
  });
  it('rejects with a code when it failed, and leaves the row', async () => {
    const s = await setup();
    const before = structuredClone(s.row());
    s.hooks.sellersDown = true;
    await expect(s.renew()).rejects.toMatchObject({ code: '57P01' });
    s.hooks.sellersDown = false;
    s.answersFor.mockRejectedValueOnce(Object.assign(new Error('x'), { code: 'query_failed' }));
    expect(await codeOf(s.renew())).toBe('query_failed');
    expect(await codeOf(s.renew({ isPostgres: () => false }))).toBe('not_postgres');
    expect(s.row()).toEqual(before);
    s.row().honestAssessment.checks[0].reason = 'invented';
    expect(await codeOf(s.renew())).toBe('check_result_invalid');
  });
  it('a stored answer that failed at the provider is no failure of the renewal', async () => {
    const s = await setup({ results: [unknownResult('identity', 'unavailable', { checkedAt: AT }), notRun('bank')] });
    expect(await s.renew()).toBe('renewed');
  });
});

describe('the review priority', () => {
  const priorityOf = (s) => reviewPriorityView(s.row(), { key: KEY });
  it('is there when the renewal is told, made from the renewed assessment', async () => {
    const s = await setup({ results: [against('identity'), confirmed('bank')] });
    expect(await s.renew()).toBe('renewed');
    // read at once: the command ends the process as soon as it knows the answer
    expect(s.row().reviewPriority.madeFrom.checks.renewedAt).toBe(s.row().honestAssessment.renewedAt);
    expect(priorityOf(s)).toMatchObject({ state: 'current', answered: 2 });
    s.results = [confirmed('identity'), confirmed('bank')];
    s.clock += 1000;
    await s.renew();
    expect(priorityOf(s)).toMatchObject({ state: 'current', reasons: [{ code: 'bank_confirmed' }, { code: 'identity_confirmed' }] });
  });
  it('that cannot be made changes nothing about the renewal, and the log has a code only', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const s = await setup();
    s.hooks.onPriority = () => { throw Object.assign(new Error('Ann Invented'), { code: '57P01' }); };
    expect(await s.renew()).toBe('renewed');
    expect(warn.mock.calls).toEqual([['[ReviewPriority] not recorded:', '57P01']]);
    expect(s.row()).not.toHaveProperty('reviewPriority');
    warn.mockRestore();
  });
  it('that hangs is given up long before the limit of the renewal, and is not written afterwards', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const s = await setup();
    let reads = 0, free;
    s.hooks.onRead = () => (++reads === 2 ? new Promise(r => { free = r; }) : undefined);
    const start = performance.now();
    expect(await s.renew({ priorityLimitMs: 30 })).toBe('renewed');
    expect(performance.now() - start).toBeLessThan(3000);
    expect(warn.mock.calls).toEqual([['[ReviewPriority] not recorded:', 'timeout']]);
    free();
    await new Promise(r => setTimeout(r, 10));
    expect(s.row()).not.toHaveProperty('reviewPriority');
    expect(PRIORITY_LIMIT_MS).toBeLessThanOrEqual(2500);   // the service gives a renewal 10 s in all
    warn.mockRestore();
  });
  it('is not touched when nothing was renewed or only looked', async () => {
    const s = await setup();
    expect(await s.renew({ isLook: true, onlyMissing: true })).toBe('lacking');
    expect(s.row()).not.toHaveProperty('reviewPriority');
  });
});

describe('an answer that was set aside', () => {
  const OTHER_KEY = { check: 'identity', reason: 'other_key', finding: 'contradicted' };
  it('stays out of the decision, and the assessment and the page say so', async () => {
    const s = await setup({ results: [unknownResult('identity', 'unavailable'), confirmed('bank')] });
    const before = structuredClone(s.row().honestAssessment);
    s.setAside = [OTHER_KEY, { check: 'bank', reason: 'unreadable', finding: null }];
    expect(await s.renew()).toBe('renewed');
    const after = s.row().honestAssessment;
    expect(checksOf(after, 'identity')).toEqual(checksOf(before, 'identity'));
    expect(after.contradicted).toEqual([]);
    expect(after.verificationSetAside).toEqual(s.setAside);
    const { honest } = s.view();
    expect(honest.verificationSetAside).toEqual(s.setAside);
    expect(honest.sentences.filter(t => /another key/.test(t))).toEqual([expect.stringMatching(/identity check spoke against the seller/)]);
    expect(honest.sentences.some(t => /bank account check cannot be read/.test(t))).toBe(true);
    expect(await s.renew()).toBe('unchanged');
    s.setAside = [];
    await s.renew();
    expect(s.row().honestAssessment).not.toHaveProperty('verificationSetAside');
  });
  it('the page refuses one that it does not know', async () => {
    const s = await setup();
    for (const list of ['x', [{ ...OTHER_KEY, check: 'credit' }], [{ ...OTHER_KEY, reason: 'x' }], [{ ...OTHER_KEY, finding: 'x' }], [null]]) {
      s.row().honestAssessment.verificationSetAside = list;
      expect(s.view()).toMatchObject({ unreadable: true });
    }
  });
  it('an answer that the page itself leaves out has a sentence too', async () => {
    const s = await setup({ results: [against('identity'), notRun('bank')] });
    await s.renew();
    const { honest } = honestAssessmentView(s.row(), { key: 'cd'.repeat(32) });
    expect(honest.verificationDropped).toEqual([{ check: 'identity', finding: 'contradicted' }]);
    expect(honest.sentences.filter(t => /The outside identity check spoke against the seller, but it is not counted/.test(t))).toHaveLength(1);
    expect(s.view().honest.sentences.some(t => /not counted/.test(t))).toBe(false);
  });
});

describe('only when an answer is missing', () => {
  it('writes nothing when none is, whatever else has changed', async () => {
    const s = await setup();
    await s.renew();
    s.row().linkAssessment = { status: 'done', blocked: null, groupPartial: false, notCompared: 0, notComparedMore: false, missing: 0, at: AT };
    s.results = [notRun('identity'), notRun('bank')];
    const before = structuredClone(s.row());
    expect(await s.renew({ onlyMissing: true })).toBe('unchanged');
    expect(s.row()).toEqual(before);
    const none = await setup({ results: [notRun('identity'), notRun('bank')] });
    expect(await none.renew({ onlyMissing: true })).toBe('unchanged');
    expect(none.renewals).toEqual([]);
  });
  it('puts in a missing answer or a missing word about one', async () => {
    const s = await setup();
    expect(await s.renew({ onlyMissing: true })).toBe('renewed');
    s.setAside = [{ check: 'bank', reason: 'other_key', finding: 'confirmed' }];
    expect(await s.renew({ onlyMissing: true })).toBe('renewed');
    expect(await s.renew({ onlyMissing: true })).toBe('unchanged');
  });
});

describe('two renewals at the same moment', () => {
  it('the one that read the older results does not write over the other', async () => {
    const s = await setup();
    let free;
    const held = new Promise(resolve => { free = resolve; });
    s.answersFor.mockImplementationOnce(async () => { await held; return { results: [confirmed('identity'), confirmed('bank')], setAside: [] }; });
    const slow = s.renew();
    await vi.waitFor(() => expect(s.answersFor).toHaveBeenCalledTimes(1));
    s.results = [confirmed('identity'), against('bank')];
    expect(await s.renew()).toBe('renewed');
    const newest = structuredClone(s.row().honestAssessment);
    s.clock += 1000;
    free();
    expect(await slow).toBe('unchanged');
    expect(s.renewals).toEqual([1, 0]);
    expect(s.row().honestAssessment).toEqual(newest);
    expect(s.view().honest.contradicted).toEqual([{ check: 'bank', reason: 'mismatch' }]);
  });
  it('both at once end in one record that fits its checks', async () => {
    const s = await setup();
    expect((await Promise.all([s.renew(), s.renew()])).toSorted()).toEqual(['renewed', 'unchanged']);
    expect(s.view()).not.toHaveProperty('unreadable');
  });
  it('gives up when the row never holds still', async () => {
    const s = await setup();
    let n = 0;
    s.hooks.onRenew = () => { s.row().honestAssessment.at = new Date(LATER + n++).toISOString(); };
    expect(await codeOf(s.renew())).toBe('assessment_changed');
    expect(n).toBeLessThan(10);
  });
});
