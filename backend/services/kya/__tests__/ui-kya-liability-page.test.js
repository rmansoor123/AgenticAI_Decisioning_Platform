// plan K4 Task 6, fix round 1: the Liability page as it runs. What is asked of the server (path, method, both tokens, body with the version
// on screen), what the dialog says before it is asked, and that every answer is followed by reading the case, the list and the sums again.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as React from 'react';
import { mount, stubServer, stubStorage, words } from '../../../__tests__/helpers/mini-dom.js';
import { LIABILITY_LIMITS } from '../liability/views.js';
import { EVALUATION, aCase, confirmed, recovered, started } from './helpers/liability-case.js';

const { MemoryRouter } = await import('react-router-dom');
const { default: KyaLiability } = await import('../../../../src/pages/kya/KyaLiability.jsx');
const { CODE_TEXT } = await import('../../../../src/components/kya/kyaCodes.js');
const ID = aCase().liabilityId; const OP = aCase().operatorId; const CASE = `/api/kya/liability/${ID}`;
const SUMMARY = { disputes: 1, cases: { total: 1, simulated: 1, proposed: 1, confirmed: 0, recovered: 0, reversed: 0 }, attention: 0, waitingForSecondReviewer: 0, reservesBelowZero: { operators: 0, cases: 0 }, grossCents: 4999, recoveredCents: 0, reversedCents: 0, netCents: 4999, byParty: {}, byProposedParty: { operator: { cases: 1, lossCents: 4999 } }, byRule: {}, limits: LIABILITY_LIMITS };
const COUNTS = `${EVALUATION.principal.victims.count} of ${EVALUATION.principal.victims.of}`;
let page; let server; let on;
beforeEach(() => {
  stubStorage({ 'ts-admin-token': 'admin-t', 'ts-reviewer-token': 'reviewer-t' });
  on = { c: aCase(), post: () => ({ status: 'confirmed', pendingSecondReview: false, version: 4 }) };
  server = stubServer((path, { method }) => {
    if (method === 'POST') return on.post(path);
    if (path === '/api/kya/liability/summary') return on.summary ? on.summary() : SUMMARY;
    if (path === '/api/kya/liability/evaluation') return on.evaluation ? on.evaluation() : EVALUATION;
    if (path === CASE) return on.detail ? on.detail() : on.c;
    if (path.startsWith('/api/kya/liability?')) return on.list ? on.list() : { total: 1, disputesRead: true, cases: [on.c], nextCursor: null };
    return new Error(`not expected: ${path}`);
  });
});
afterEach(async () => { await page?.unmount(); page = null; server.restore(); });
const open = async (c) => { if (c) on.c = c; page = await mount(React.createElement(MemoryRouter, null, React.createElement(KyaLiability))); await page.click(ID); };
const dialog = () => page.find('group')[0] ?? null;
const said = () => words(page.find('status')[0]);
const asked = (since) => server.calls.slice(since).filter(c => c.method === 'GET').map(c => c.path.replace(/\?.*/, '?')).sort();
const EVERYTHING = ['/api/kya/liability/summary', '/api/kya/liability?', CASE].sort();
const confirm = async (party) => { await page.choose(/^Party/, party); await page.click(`Confirm: case ${ID}`); };
const refuse = (status, error, more = {}) => ({ status, error, ...more });
const panel = () => page.root.all(n => n.getAttribute('aria-label') === `Liability case ${ID}`)[0];

describe('what is sent', () => {
  it.each([
    ['the suggested party', aCase('operator', { version: 7 }), 'operator', { version: 7, party: 'operator', reasonCode: 'evidence_reviewed' }],
    ['another party', aCase('operator'), 'platform', { version: 3, party: 'platform', reasonCode: 'override_documented' }],
    ['a party where the rules name nobody', aCase('nobody'), 'principal', { version: 3, party: 'principal', reasonCode: 'override_documented' }]
  ])('confirm %s: nothing before the second click, then one request with both tokens', async (_n, c, party, body) => {
    await open(c); await confirm(party); expect(server.posts()).toEqual([]); await page.click('Confirm', dialog());
    expect(server.posts()).toEqual([{ path: `${CASE}/confirm`, method: 'POST', body, headers: { 'Content-Type': 'application/json', 'X-Safety-Admin-Token': 'admin-t', 'X-Safety-Reviewer-Token': 'reviewer-t' } }]);
  });
  it('recover, reverse and reopen: their own route, the version, and the reason that was picked', async () => {
    await open(confirmed('operator', { version: 4 })); await page.click(`Recover: case ${ID}`); await page.click('Confirm', dialog());
    on.c = recovered({ version: 5 }); await page.click('Refresh'); await page.choose(/^Reason/, 'appeal_upheld'); await page.click(`Reverse: case ${ID}`); expect(words(dialog())).toMatch(/Give 49\.99 USD back to the reserve of operator KOP-A/); await page.click('Confirm', dialog());
    on.c = confirmed('platform', { version: 6 }); await page.click('Refresh'); await page.choose(/^Reason/, 'new_evidence'); await page.click(`Reopen: case ${ID}`); expect(words(dialog())).toMatch(/confirmation of the platform by ana no longer counts/); await page.click('Confirm', dialog());
    expect(server.posts().map(c => [c.path, c.body])).toEqual([[`${CASE}/recover`, { version: 4 }], [`${CASE}/reverse`, { version: 5, reasonCode: 'appeal_upheld' }], [`${CASE}/reopen`, { version: 6, reasonCode: 'new_evidence' }]]);
  });
  it('a deposit: checked first, the dialog names amount, operator and reference', async () => {
    await open(); on.post = () => ({ status: 'posted', balanceCents: 11050 }); const button = `Deposit: operator ${OP}`;
    expect(page.isOff(page.button(button))).toBe(true); await page.type('Deposit in USD', '10.505'); await page.type('Reference of the deposit', 'deposit-0001'); expect(page.isOff(page.button(button))).toBe(true); expect(page.text()).toContain(CODE_TEXT.amount_invalid);
    await page.type('Deposit in USD', '10.50'); await page.click(button); expect(words(dialog())).toMatch(/Book 10\.50 USD to the reserve of operator KOP-AAAAAAAAAAAAAAAA under the reference deposit-0001/); expect(server.posts()).toEqual([]);
    await page.click('Confirm', dialog()); expect(server.posts()).toMatchObject([{ path: `/api/kya/operators/${OP}/reserve-deposits`, body: { amountUsd: 10.5, depositRef: 'deposit-0001' } }]);
    expect(said()).toMatch(/The deposit was booked\. The reserve now holds 110\.50 USD/);
  });
  it('beside the deposit stands why it may still be refused, and a refusal comes back in words', async () => {
    await open(); expect(words(panel())).toMatch(/can still refuse.*not active.*already used for another amount.*stopped/i);
    for (const [status, code] of [[409, 'operator_not_active'], [409, 'posting_conflict'], [503, 'stopped']]) { on.post = () => refuse(status, code); await page.type('Deposit in USD', '5'); await page.type('Reference of the deposit', `deposit-${code}`); await page.click(`Deposit: operator ${OP}`); await page.click('Confirm', dialog()); expect(said()).toContain(`Deposit failed. ${CODE_TEXT[code]}`); }
  });
  it('nothing chosen: nothing is sent and nothing is asked', async () => {
    await open(); await page.click(`Confirm: case ${ID}`); expect(dialog()).toBeNull(); expect(words(panel())).toContain('Choose a party.'); expect(server.posts()).toEqual([]);
  });
  it('Cancel sends nothing and goes back to the button', async () => {
    await open(); await confirm('operator'); expect(document.activeElement).toBe(page.button('Cancel')); await page.click('Cancel'); expect(dialog()).toBeNull(); expect(server.posts()).toEqual([]); expect(document.activeElement).toBe(page.button(`Confirm: case ${ID}`));
  });
});

describe('what the dialog says', () => {
  it('the account holder: the note with both counts, and that yours is only the first approval', async () => {
    await open(aCase('principal')); await confirm('principal'); const t = words(dialog());
    expect(t).toContain(COUNTS); expect(t).toContain(EVALUATION.principal.text); expect(t).toMatch(/Confirm that the account holder carries the loss/); expect(t).toMatch(/nothing is confirmed until the second/);
  });
  it('the second approval names the first one', async () => {
    await open(aCase('principal', { version: 4, pendingApproval: { party: 'principal', reviewerId: 'ana', reasonCode: 'evidence_reviewed', at: '2026-12-24T12:30:00.000Z' } })); await confirm('principal'); expect(words(dialog())).toMatch(/The first was ana/); expect(words(dialog())).not.toMatch(/nothing is confirmed until/);
  });
  it('a recovery: amount, operator, and the reserve now and afterwards', async () => {
    await open(confirmed()); await page.click(`Recover: case ${ID}`); expect(words(dialog())).toMatch(/Take 49\.99 USD from the reserve of operator KOP-A.*100\.00 USD now and 50\.01 USD afterwards/);
  });
  it('a started recovery that the service would refuse cannot be started again', async () => {
    await open(started({ debitPosted: false, reserve: { balanceCents: 1 } })); expect(page.isOff(page.button(`Recover: case ${ID}`))).toBe(true); expect(page.isOff(page.button(`Reopen: case ${ID}`))).toBe(false); expect(words(panel())).toMatch(/Not possible now: The reserve holds 0\.01 USD/);
  });
});

describe('a started recovery whose posting cannot be read any more', () => {
  it('an open dialog says only that, promises no sum, and cannot be confirmed; the block says the same', async () => {
    await open(started({ debitPosted: false })); await page.click(`Recover: case ${ID}`); expect(words(dialog())).toMatch(/no money has left the reserve for it.*50\.01 USD afterwards/);
    on.c = started({ debitPosted: null }); await page.click('Refresh');
    expect(words(dialog())).toMatch(/^Whether money has left could not be read/); expect(words(dialog())).not.toMatch(/no money has left|USD|Take|reserve holds/); expect(page.isOff(page.button('Confirm', dialog()))).toBe(true);
    expect(words(panel())).toMatch(/Not possible now: Whether money has left could not be read/); expect(words(panel())).not.toMatch(/Not possible now: The reserve holds/); expect(server.posts()).toEqual([]);
  });
});

describe('after an answer', () => {
  it.each([
    ['done', () => ({ status: 'confirmed', pendingSecondReview: false, version: 4 }), /Confirmed: the agent's operator/], ['a first approval', () => ({ status: 'proposed', pendingSecondReview: true, version: 4 }), /Nothing is confirmed yet/],
    ['refused', () => refuse(409, 'version_conflict'), /This case has changed since you opened it \(perhaps by your own earlier click\)/], ['no reviewer', () => refuse(401, 'reviewer_required', { reviewerRequired: true }), /reviewer token/], ['no answer', () => new Error('lost'), /was not confirmed: check the current status/]
  ])('%s: it is said, and the case, the list and the sums are each read again once', async (_n, post, text) => {
    await open(); on.post = post; await confirm('operator'); const since = server.calls.length; await page.click('Confirm', dialog());
    expect(said()).toMatch(text); expect(asked(since)).toEqual(EVERYTHING);
  });
  it('a conflict brings the case as it is now, with the first approval of the other reviewer and no open dialog', async () => {
    await open(aCase('principal')); await confirm('principal'); on.post = () => refuse(409, 'version_conflict'); on.c = aCase('principal', { version: 4, pendingApproval: { party: 'principal', reviewerId: 'ana', reasonCode: 'evidence_reviewed', at: '2026-12-24T12:30:00.000Z' } });
    await page.click('Confirm', dialog()); expect(dialog()).toBeNull(); expect(words(panel())).toMatch(/First approval for the account holder by ana/);
    on.post = () => ({ status: 'confirmed', pendingSecondReview: false, version: 5 }); await confirm('principal'); await page.click('Confirm', dialog()); expect(server.posts().map(c => c.body.version)).toEqual([3, 4]);
  });
  it('while it runs: said, every control of the case is off, and a second click sends nothing', async () => {
    await open(); let release; on.post = () => new Promise((r) => { release = () => r({ status: 'confirmed', version: 4 }); }); await confirm('operator'); await page.clickTwice('Confirm', dialog());
    expect(server.posts()).toHaveLength(1); expect(said()).toMatch(/Confirm is running/); expect(dialog()).toBeNull();
    for (const n of panel().all(x => ['button', 'select', 'input'].includes(x.localName) && words(x) !== 'Close')) expect([words(n), page.isOff(n)]).toEqual([words(n), true]);
    await page.act(release); expect(said()).toMatch(/Confirmed/); expect(page.isOff(page.button(`Confirm: case ${ID}`))).toBe(false);
  });
  it('a deposit under way blocks the other actions of the case too', async () => {
    await open(confirmed()); let release; on.post = () => new Promise((r) => { release = () => r({ status: 'posted', balanceCents: 1 }); });
    await page.type('Deposit in USD', '5'); await page.type('Reference of the deposit', 'deposit-0001'); await page.click(`Deposit: operator ${OP}`); await page.click('Confirm', dialog());
    expect(page.isOff(page.button(`Recover: case ${ID}`))).toBe(true); await page.act(release);
  });
  it('when the case cannot be read again it is marked as old and nothing can be done with it', async () => {
    await open(); await confirm('operator'); on.detail = () => refuse(503, 'kya_store_timeout'); await page.click('Confirm', dialog());
    expect(words(panel())).toMatch(/data below is stale/); expect(page.isOff(page.button(`Confirm: case ${ID}`))).toBe(true);
    on.detail = null; await page.click('Retry'); expect(page.isOff(page.button(`Confirm: case ${ID}`))).toBe(false);
  });
});

describe('the list and the panel', () => {
  const last = () => new URL(server.calls.filter(c => c.path.startsWith('/api/kya/liability?')).at(-1).path, 'http://x').searchParams;
  it('Older sends the cursor of the page on screen, Newer goes back, and each filter starts at the first page again', async () => {
    on.list = () => ({ total: 9, disputesRead: true, cases: [on.c], nextCursor: `next-${last().get('cursor') ?? 'first'}` }); await open();
    const older = async () => { await page.click('Older'); return last().get('cursor'); };
    expect(last().get('cursor')).toBeNull(); expect(await older()).toBe('next-first'); expect(await older()).toBe('next-next-first'); expect(page.text()).toContain('page 3');
    await page.click('Newer'); expect(last().get('cursor')).toBe('next-first'); expect(page.text()).toContain('page 2');
    await page.click('confirmed'); expect([last().get('status'), last().get('cursor')]).toEqual(['confirmed', null]); expect(page.text()).toContain('page 1');
    expect(await older()).toBe('next-first'); await page.tick(page.root.all(n => n.localName === 'input' && /flagged only/.test(words(n.parentNode)))[0], true);
    expect([last().get('attention'), last().get('cursor')]).toEqual(['true', null]); expect(page.text()).toContain('page 1');
  });
  it('Close gives the focus back to the row of the case, or to the filter in use when the row has left the list', async () => {
    await open(); expect(document.activeElement).toBe(panel()); await page.click('Close'); expect(panel()).toBeUndefined(); expect(document.activeElement).toBe(page.button(ID));
    await page.click(ID); on.list = () => ({ total: 0, disputesRead: true, cases: [], nextCursor: null }); await page.click('Refresh'); await page.click('Close'); expect(document.activeElement.getAttribute('aria-pressed')).toBe('true');
  });
  it('while the case is read again nothing can be decided on what is on screen', async () => {
    await open(); await confirm('operator'); let release; on.detail = () => new Promise((r) => { release = () => r(on.c); }); await page.click('Refresh');
    for (const b of [page.button(`Confirm: case ${ID}`), page.button('Confirm', dialog())]) expect(page.isOff(b)).toBe(true); expect(server.posts()).toEqual([]);
    await page.act(release); expect(page.isOff(page.button(`Confirm: case ${ID}`))).toBe(false);
  });
});

describe('reading', () => {
  it('Refresh reads the sums, the list and the open case, and an open dialog about an older version goes away', async () => {
    await open(aCase('principal')); await confirm('principal'); const since = server.calls.length; on.c = aCase('operator', { version: 4 }); await page.click('Refresh');
    expect(asked(since)).toEqual(EVERYTHING); expect(dialog()).toBeNull(); expect(words(panel())).toMatch(/Suggested: the agent's operator/);
  });
  it('the note with its counts reaches the sums, the list and the case', async () => {
    on.summary = () => ({ ...SUMMARY, byProposedParty: { principal: { cases: 1, lossCents: 1 } } }); await open(aCase('principal'));
    const notes = page.find('note').map(words); expect(notes).toHaveLength(3); for (const n of notes) expect(n).toContain(COUNTS);
  });
  it('a read that failed says so, each for itself', async () => {
    on.summary = () => refuse(503, 'liability_off:stopped'); on.evaluation = () => refuse(500, 'kya_error'); await open(); expect(page.find('alert').map(words).join()).toMatch(/Liability is off/); expect(page.find('alert')).toHaveLength(2);
    await page.unmount(); on.summary = null; on.evaluation = null; on.list = () => refuse(503, 'kya_store_timeout'); page = await mount(React.createElement(MemoryRouter, null, React.createElement(KyaLiability))); expect(page.find('alert').map(words).join()).toContain(CODE_TEXT.kya_store_timeout); expect(page.text()).toContain('49.99 USD');
  });
  it('unread disputes, unread evidence and a dispute that is gone are three different things', async () => {
    on.list = () => ({ total: 1, disputesRead: false, cases: [{ ...on.c, dispute: null }], nextCursor: null }); await open(aCase('operator', { evidence: 'not_read' }));
    expect(page.text()).toMatch(/disputes of Payments could not be read/); expect(words(page.root.all(n => n.localName === 'tbody')[0])).toMatch(/not read/); expect(words(panel())).toMatch(/could not be compared with what is stored now/);
  });
});
