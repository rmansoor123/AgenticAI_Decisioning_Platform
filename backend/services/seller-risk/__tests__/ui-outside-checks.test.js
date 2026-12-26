// seller verification Task 4: "Checks by an outside service" on the seller page, with the answers of the real views.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as React from 'react';
import { mount, stubServer, stubStorage, words } from '../../../__tests__/helpers/mini-dom.js';
import { answerOf, STATES } from './helpers/outside-world.js';
import { reasonsOf } from '../checks/result.js';
import * as f from '../../../../src/components/seller-risk/outsideChecksFormat.js';

const { MemoryRouter } = await import('react-router-dom');
const { default: HonestAssessment } = await import('../../../../src/components/seller-risk/HonestAssessment.jsx');
let page; let server;
beforeEach(() => { stubStorage({}); vi.spyOn(console, 'error').mockImplementation(() => {}); });
afterEach(async () => { await page?.unmount(); page = null; server?.restore(); vi.restoreAllMocks(); });
async function show(name) {
  const data = await answerOf(STATES[name]);
  await page?.unmount(); server?.restore();
  server = stubServer(() => data);
  page = await mount(React.createElement(MemoryRouter, { initialEntries: ['/risk-profiles'] }, React.createElement(HonestAssessment, { sellerId: 'SLR-1' })));
  return page.text();
}
const NOT_YET = 'This answer is not in the assessment yet.';
const TITLE = 'Checks by an outside service';
const heads = (level) => page.root.all(n => n.localName === level).map(words);
/** The part of one check: the list item with this heading. */
const card = (name) => page.root.all(n => n.localName === 'li' && n.all(h => h.localName === 'h5' && words(h) === name).length > 0).map(words)[0];

describe('what stands on the page', () => {
  it('nothing while it is off and nobody was asked', async () => {
    expect(await show('off-never-asked')).not.toMatch(/outside service|Stripe|Plaid/);
  });
  it('off with an old request: a quiet line, and only the check that was asked', async () => {
    expect(await show('off-with-old-answers')).toContain(f.SWITCHED_OFF);
    expect(heads('h4')).toContain(TITLE);
    expect(heads('h5')).toEqual(['Identity']);
    expect(await show('off-while-waiting')).toContain(f.SWITCHED_OFF);
    expect(await show('never-asked')).not.toContain(f.SWITCHED_OFF);
  });
  it.each([
    ['never-asked', 'Identity', 'Identity Never asked Service: Stripe. No request was made for this seller.'],
    ['one-not-set-up', 'Bank account', 'Bank account Not set up This check is not set up, so nobody can be asked.'],
    ['waiting-for-the-seller', 'Identity', 'Identity Waiting for the seller Service: Stripe. Asked 2026-12-26 07:00:00 UTC. The seller has time until 2026-12-28 07:00:00 UTC.'],
    ['time-is-over', 'Identity', 'Identity Waiting for the seller Service: Stripe. Asked 2026-12-24 00:00:00 UTC. The time for the seller ended 2026-12-26 00:00:00 UTC. The last answer has not been read yet.'],
    ['being-started', 'Bank account', 'Bank account Being started Service: Plaid. Asked 2026-12-26 11:00:00 UTC. The request is not with the seller yet.'],
    ['both-confirmed', 'Bank account', 'Bank account Answered Service: Plaid. Asked 2026-12-25 06:00:00 UTC, ended 2026-12-25 07:00:00 UTC. Confirmed: the account belongs to the name that was stated.'],
  ])('%s', async (name, check, text) => { await show(name); expect(card(check)).toBe(text); });
  it('a finding against the seller says that it is no proof', async () => {
    await show('both-against');
    for (const check of ['Identity', 'Bank account']) expect(card(check)).toMatch(/Against the seller: .*This is no proof of fraud; a person should look at it\.$/);
    await show('document-did-not-pass');
    expect(card('Identity')).toMatch(/did not pass/);
  });
  it('ended without an answer counts neither for nor against', async () => {
    await show('ended-without-an-answer');
    for (const check of ['Identity', 'Bank account']) expect(card(check)).toMatch(/Ended without a usable answer .*neither for nor against the seller/);
  });
  it.each([
    ['document-with-a-short-form', 'Identity', 'the document passed, but the names could not be compared'], ['document-in-another-script', 'Identity', 'the document passed, but the names could not be compared'],
    ['account-with-a-doubtful-owner', 'Bank account', 'the account was found, but it is not clear that it belongs to the stated name'], ['account-under-another-code', 'Bank account', 'the bank gave its accounts, but it is not clear that the stated one is among them'],
  ])('%s: the seller finished, only the comparison is in doubt', async (name, check, words_) => {
    await show(name);
    expect(card(check)).toMatch(/^(Identity|Bank account) Answered Service: /);
    expect(card(check)).toContain(`In doubt: ${words_}. That counts neither for nor against the seller.`);
    expect(card(check)).not.toMatch(/did not finish|cannot check|No answer|No result|Against/);
  });
  it('a test answer proves nothing, and one that is waited for is marked too', async () => {
    await show('test-answers');
    for (const check of ['Identity', 'Bank account']) expect(card(check)).toMatch(/Answered Test .*This is a test answer\. It proves nothing\./);
    await show('waiting-with-test-keys');
    expect(card('Identity')).toMatch(/Test .*will be a test answer/);
    await show('both-confirmed');
    expect(card('Identity')).not.toMatch(/test/i);
  });
  it('an earlier finding that counts is named with its time', async () => {
    await show('earlier-finding-counts');
    expect(card('Identity')).toMatch(/An earlier answer of 2026-12-24 21:00:00 UTC counts\. Against the seller: /);
    expect(card('Bank account')).toMatch(/Waiting for the seller .*An earlier answer of 2026-12-24 21:00:00 UTC counts\. Confirmed: /);
  });
  it('why an answer is not counted', async () => {
    await show('details-changed-since');
    expect(card('Bank account')).toMatch(/Not counted: .*details of the seller have changed/);
    expect(card('Identity')).not.toMatch(/Not counted/);
    for (const [name, why] of [['key-is-missing', /key .* is not set up/], ['answer-unreadable', /cannot be read/], ['marked-as-simulated', /marked as simulated/]]) { await show(name); expect(card('Identity')).toMatch(why); }
  });
  it('a full stop hides no word against the seller, before and after the next answer', async () => {
    expect(await show('full-stop-after-a-contradiction')).toMatch(/The outside bank account check spoke against the seller, but it is not counted/);
    expect(card('Bank account')).toMatch(/Against the seller: .*Not counted: .*details of the seller have changed/);
    expect(await show('full-stop-then-another-answer')).toMatch(/An earlier outside bank account check spoke against the seller, but it was about other details/);
    expect(card('Bank account')).toMatch(/Against the seller: .*Not counted: .*details of the seller have changed/);
  });
  it('right after a change of the key it says which checks are not counted, and what they said', async () => {
    const t = await show('key-just-changed');
    expect(card('Identity')).toMatch(/Against the seller: .*Not counted: .*another key/);
    expect(card('Bank account')).toMatch(/Confirmed: .*Not counted: .*another key/);
    expect(t).toMatch(/The outside identity check spoke against the seller, but it is not counted/);
    expect(t).toMatch(/The outside bank account check confirmed the seller, but it is not counted/);
  });
  it('a finding set aside behind a newer answer', async () => {
    await show('set-aside-behind-a-newer-answer');
    expect(card('Identity')).toMatch(/An earlier answer spoke against the seller\. Not counted: .*another key/);
  });
  it('that the assessment was renewed, and that an answer is not in it yet', async () => {
    expect(await show('both-confirmed')).toMatch(/Made again 2026-12-26 09:00:00 UTC, after an outside check/);
    expect(card('Identity')).not.toContain(NOT_YET);
    expect(await show('not-in-the-assessment-yet')).not.toMatch(/Made again/);
    expect(card('Identity')).toContain(NOT_YET);
  });
  it('a failed read, or no assessment, leaves the rest of the page', async () => {
    expect(await show('could-not-be-read')).toContain(f.NOT_READ);
    expect(heads('h4')).toContain('Checks');
    expect(await show('no-assessment')).toContain('No honest assessment is recorded.');
    expect(card('Identity')).toMatch(/Confirmed/);
    expect(card('Identity')).not.toContain(NOT_YET);
  });
  it('the table names the service in words too', async () => {
    await show('both-confirmed');
    const rows = page.root.all(n => n.localName === 'tr').map(words).join('\n');
    expect(rows).toMatch(/Identity Confirmed an outside provider · Stripe /);
    expect(rows).toMatch(/Bank account Confirmed an outside provider · Plaid /);
  });
  it('one part per check with a heading, no button, and no code in any state', async () => {
    for (const name of Object.keys(STATES)) {
      const t = await show(name);
      expect([name, page.buttons().length]).toEqual([name, 0]);
      expect([name, t]).toEqual([name, expect.not.stringMatching(/[a-z]_[a-z]|stripe-identity|undefined|null|NaN|\[object/)]);
      expect([name, heads('h5').every(h => ['Identity', 'Bank account'].includes(h))]).toEqual([name, true]);
    }
  });
});

describe('why the assessment still says that a check has not been run', () => {
  const STILL_NOT_RUN = 'Only an answer that counts for or against the seller enters the assessment. So it still says that this check has not been run.';
  it.each([
    ['ended-without-an-answer', ['Identity', 'Bank account']], ['cannot-be-handled', ['Identity', 'Bank account']], ['test-answers', ['Identity', 'Bank account']], ['key-just-changed', ['Identity', 'Bank account']],
    ['document-with-a-short-form', ['Identity']], ['account-with-a-doubtful-owner', ['Bank account']], ['details-changed-since', ['Bank account']], ['full-stop-after-a-contradiction', ['Bank account']],
    ['set-aside-behind-a-newer-answer', ['Identity']], ['answer-unreadable', ['Identity']], ['marked-as-simulated', ['Identity']],
    ['never-asked', []], ['one-not-set-up', []], ['waiting-for-the-seller', []], ['time-is-over', []], ['being-started', []], ['both-confirmed', []], ['both-against', []],
    ['earlier-finding-counts', []], ['not-in-the-assessment-yet', []], ['no-assessment', []],
  ])('%s: said of %j', async (name, checks) => {
    await show(name);
    expect(['Identity', 'Bank account'].filter(c => card(c)?.includes(STILL_NOT_RUN))).toEqual(checks);
  });

  /** The state in which it is said, with one thing changed. */
  async function saidWith({ check = {}, honest = (h) => h } = {}) {
    const data = await answerOf(STATES['ended-without-an-answer']);
    const identity = data.verification.checks.find(c => c.check === 'identity');
    return f.checkLines({ ...identity, ...check }, honest(data.honest)).filter(l => l.text === STILL_NOT_RUN);
  }
  const withReason = (reason) => (h) => ({ ...h, checks: h.checks.map(c => (c.check === 'identity' ? { ...c, reason } : c)) });
  it('once, and not as a warning', async () => expect(await saidWith()).toEqual([{ text: STILL_NOT_RUN, isWarning: false }]));
  it.each([
    ['without an assessment', { honest: () => null }],
    ['when the assessment has another reason', { honest: withReason('not_provided') }],
    ['when only another check has not been run', { honest: (h) => ({ ...h, checks: h.checks.filter(c => c.check !== 'identity') }) }],
    ['while a request is waiting', { check: { state: 'waiting', answer: null } }],
    ['while a request is being started', { check: { state: 'starting', answer: null } }],
    ['for a check that was never asked', { check: { state: 'never_asked', answer: null, asked: null } }],
    ['for a check that is not set up', { check: { state: 'not_set_up', answer: null, asked: null } }],
    ['when an earlier finding counts', { check: { counted: { outcome: 'confirmed', reason: 'verified', at: '2026-12-24T21:00:00.000Z', doubt: null } } }],
    ['when the newest answer is a finding that counts', { check: { state: 'answered', answer: { outcome: 'contradicted', reason: 'mismatch', at: '2026-12-24T21:00:00.000Z', doubt: null } } }],
  ])('not %s', async (_name, change) => expect(await saidWith(change)).toEqual([]));
});

describe('the words', () => {
  it('for every answer that a check can give', () => {
    for (const check of ['identity', 'bank']) for (const outcome of ['contradicted', 'unknown', 'confirmed']) for (const reason of reasonsOf(check, outcome)) {
      const text = f.answerText(check, { outcome, reason });
      expect([check, reason, text]).toEqual([check, reason, expect.stringMatching(/^[A-Z].*\.$/)]);
      expect(text).not.toMatch(/_|undefined/);
    }
  });
  it('for a code that this page does not know, without showing it', () => {
    expect(f.answerText('bank', { outcome: 'unknown', reason: 'new_code' })).not.toMatch(/new_code|undefined/);
    expect(f.answerText('bank', { outcome: 'contradicted', reason: 'new_code' })).toMatch(/^Against the seller: /);
    expect([f.stateText('new_state'), f.serviceText('new_provider'), f.notCountedText('new_why')].join()).not.toMatch(/new_|undefined/);
  });
  it('of an answer without facts is true for every way to it', () => {
    // a cancelled check, one that ran out, more banks than are read
    for (const check of ['identity', 'bank']) expect(f.answerText(check, { outcome: 'unknown', reason: 'not_answered' })).toBe('No answer: the check ended without one that can be used. That counts neither for nor against the seller.');
    for (const doubt of ['names_not_compared', 'owner_unclear', 'account_unclear', 'new_doubt']) expect(f.answerText('bank', { outcome: 'unknown', reason: 'not_answered', doubt })).toMatch(/^In doubt: [a-z ,]+\. That counts neither/);
  });
});
