// Buyer risk B3b-1: the pages Returns and Buyer Trust, mounted without a browser. Their answers come from the real view and the real decision over
// invented rows, so page and server cannot drift apart.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'fs';
import * as React from 'react';
import { mount, nameOf, stubServer, stubStorage, words } from '../../../../__tests__/helpers/mini-dom.js';
import { answerPatch, BUYER_KIND, NAME_MAX, REASON_MAX, RETURN_KIND } from '../../../business/buyer-decisions.js';
import { BUYER_FACT_CODES, RETURN_FACT_CODES } from '../../facts/index.js';
import { QUERIES } from '../../facts/sources.js';
import { reviewOf } from '../index.js';
import { addCase, addState, createWorld, idOfState, reading, STATE_NAMES } from './helpers/world.js';

const UI = '../../../../../src/';
const f = await import(`${UI}components/buyer-risk/reviewFormat.js`);
const { default: Returns } = await import(`${UI}pages/Returns.jsx`);
const { default: BuyerTrust } = await import(`${UI}pages/BuyerTrust.jsx`);
const { default: CaseQueue } = await import(`${UI}pages/CaseQueue.jsx`);
const { default: Layout } = await import(`${UI}components/Layout.jsx`);
const { MemoryRouter } = await import('react-router-dom');

const KINDS = [
  { table: 'returns', about: RETURN_KIND, base: '/api/returns', page: Returns, param: 'return', refuse: 'Refuse the return', approve: 'Approve the return' },
  { table: 'buyer_checks', about: BUYER_KIND, base: '/api/buyer-trust', page: BuyerTrust, param: 'check', refuse: 'Mark as restricted', approve: 'Approve the buyer' },
];
let world, page, server, storage, over;
beforeEach(() => { world = createWorld(); over = {}; storage = { 'ts-admin-token': 'token-1234567', 'ts-actor': 'Anna' }; stubStorage(storage); vi.spyOn(console, 'error').mockImplementation(() => {}); });
afterEach(async () => { await page?.unmount(); page = null; server?.restore(); vi.restoreAllMocks(); });

const failed = (error) => ({ status: error.status ?? 500, error: error.message, codes: error.codes });
async function answer(k, path, { method, body }) {
  const special = await over.answer?.(path, method);
  if (special) return special;
  const rest = path.slice(k.base.length).split('?')[0];
  if (rest === '/stats') return { total: 1, byStatus: {} };
  if (rest === '') return world.db.getAll(k.table).then(rows => rows.map(r => r.data));
  const [, id, what] = /^\/([^/]+)\/(\w+)$/.exec(rest);
  try {
    return what === 'review' && method === 'GET' ? await reviewOf(world.db, k.about, decodeURIComponent(id), { ...reading(), ...over.review }) : await answerPatch(world.db, k.about, decodeURIComponent(id), body, []);
  } catch (error) { return failed(error); }
}
async function open(k, name) {
  const id = name && (idOfState(k.table, name));
  if (name) addState(world, k.table, name);
  server = stubServer((p, call) => answer(k, p, call));
  page = await mount(React.createElement(MemoryRouter, { initialEntries: [id ? `/x?${k.param}=${id}` : '/x'] }, React.createElement(k.page)));
  await settle();
  return id;
}
/** Waits until nothing is loading. */
async function settle() { for (let i = 0; i < 100 && /Loading|Saving/.test(page.text()); i++) await page.act(() => new Promise(r => setTimeout(r, 5))); }
const patches = () => server.calls.filter(c => c.method === 'PATCH');
const section = (title) => words(page.root.all(n => ['h2', 'h3', 'h4'].includes(n.localName) && words(n) === title)[0].parentNode);

describe('the words', () => {
  it('for every fact, source and status', () => {
    expect(Object.keys(f.FACT_TITLE).sort()).toEqual([...RETURN_FACT_CODES, ...BUYER_FACT_CODES].sort());
    expect(Object.keys(f.SOURCE_TEXT).sort()).toEqual([...new Set(Object.values(QUERIES).map(q => q.table))].sort());
    for (const about of [RETURN_KIND, BUYER_KIND]) {
      expect(f.KIND[about.kind]).toMatchObject({ approve: about.approve, refuse: about.refuse, review: about.review });
      for (const s of ['EVALUATING', about.approve, about.refuse, about.review, ...about.past]) expect(f.statusText(s)).not.toBe(s);
    }
    expect([f.REASON_MAX, f.NAME_MAX]).toEqual([REASON_MAX, NAME_MAX]);
  });
  it('an unread, unavailable, busy or unheard-of answer is never "no"', () => {
    const say = (fact) => f.answerText({ answer: 'yes', unread: null, reason: null, ...fact });
    expect(say({})).toBe('Yes'); expect(say({ answer: 'no' })).toBe('No'); expect(say({ answer: 'unknown' })).toBe('Not known');
    for (const fact of [{ answer: 'unavailable' }, { answer: 'unavailable', reason: 'busy' }, { answer: 'unknown', unread: 'shipments' }, { answer: 'new_word' }, { answer: undefined }]) expect(say(fact)).toBe('Could not be checked');
    expect(say({ unread: 'shipments' })).toBe('Yes');
  });
  it('nothing accuses the buyer', () => {
    const all = JSON.stringify(Object.values(f).map(v => (typeof v === 'object' ? Object.values(v) : v)));
    expect(all).not.toMatch(/\blie[ds]?\b|lying|liar|guilt|fraudster|criminal|suspicious|abus|suspect|dishonest|cheat/i);
  });
  it('what cannot be answered for one cause stands together; a "yes" and a "no" never do', () => {
    const fact = (code, answer, text = 't', unread = null) => ({ code, answer, text, unread });
    const codes = f.grouped([fact('a', 'yes'), fact('b', 'no'), fact('c', 'unknown'), fact('d', 'no'), fact('e', 'unknown'), fact('f', 'unavailable'), fact('g', 'unknown', 'other'), fact('h', 'unknown', 't', 'returns')]).map(g => g.map(x => x.code).join(' '));
    expect(codes).toEqual(['a', 'b', 'c e', 'd', 'f h', 'g']);
  });
  it('values in words: a dispute lost by the shop is one decided for the buyer', () => {
    const line = (code, value, answer = 'yes') => f.valueText({ code, value, answer });
    expect(line('disputes', { disputes: 3, checkouts: 5, byOutcome: { won: 1, lost: 2 }, lostWithoutAnswer: 1, notAccepted: 0 })).toBe('3 disputes on 5 checkouts: 1 decided for the shop, 2 decided for the buyer (1 because the shop did not answer in time).');
    expect(line('approved_amount', { amount: 80, currency: 'USD' })).toBe('80.00 USD');
    expect(line('approved_amount', { amount: 80, currency: null })).toBe('80.00 (currency not known)');
    expect(line('return_rate', { orders: 4, returnedOrders: 1, rate: 0.25, notReceivedOrders: 1, unclearReasonOrders: 0, returnsWithoutKnownOrder: 2 })).toBe('1 of 4 orders sent back, 1 of 4 orders said to be not received. 2 returns name no known order and are not counted.');
    expect(line('orders', null)).toBeNull();
    expect(line('unheard_of', { a: 1 })).toBeNull();
  });
});

describe.each(KINDS.map(k => [k.table, k]))('%s: the page', (_name, k) => {
  const rowOf = (id) => world.get(k.table, k.about.idField, id);
  const write = async (reason = 'The shop has it back') => { await page.type('Reason (needed)', reason); };

  it('the list opens a row by a button, and closes it', async () => {
    const id = idOfState(k.table, 'known');
    addState(world, k.table, 'known');
    await open(k);
    expect(server.calls.some(c => c.path.includes('/review'))).toBe(false);
    await page.click(`Look at ${id}`); await settle();
    expect(page.text()).toContain('What the records say');
    await page.click('Close details');
    expect(page.text()).not.toContain('What the records say');
  });
  it('shows statements as statements, the facts, the proposal with its reason, and what follows', async () => {
    await open(k, 'known');
    expect(section('What was stated')).toContain(f.KIND[k.about.kind].statedNote);
    expect(section('What the agent proposes')).toContain('a person has to look at it');
    expect(section('What happens when you decide')).toContain('No money moves');
    expect(section('What happens when you decide')).toContain('Nobody is told automatically');
    expect(page.text()).toContain(f.FAIR_NOTE);
    expect(page.text()).not.toMatch(/FP-SECRET|undefined|\[object|NaN|null/);
  });
  it('no fact has a colour of its own, whatever its answer', async () => {
    await open(k, 'partly');
    const facts = page.root.all(n => n.getAttribute('data-fact') !== null);
    expect(facts.flatMap(n => n.getAttribute('data-fact').split(' ')).sort()).toEqual([...(k.table === 'returns' ? RETURN_FACT_CODES : []), ...BUYER_FACT_CODES].sort());   // none is left out
    expect(facts.map(n => [n, ...n.all(() => true)].map(e => e.getAttribute('class') ?? '').join(' ')).join(' ')).not.toMatch(/red|orange|amber|yellow|green|emerald|rose/);
  });
  it.each(STATE_NAMES.map(n => [n]))('state %s: draws, never accuses, never shows a code', async (name) => {
    await open(k, name);
    expect(page.text()).not.toMatch(/undefined|\[object|NaN|\blied\b|FP-SECRET|UNDER_INVESTIGATION/);
    expect(page.text()).toContain('What the records say');
  });
  it('a decision is sent once with name, reason and the state that was seen; the page shows it and the closed case', async () => {
    const id = await open(k, 'known');
    const { status, updatedAt } = rowOf(id);
    expect(page.isOff(page.button(k.refuse))).toBe(true);
    await write();
    await page.clickTwice(k.refuse); await settle();
    expect(patches().map(c => c.body)).toEqual([{ status: k.about.refuse, reason: 'The shop has it back', reviewer: 'Anna', seen: { status, updatedAt } }]);
    expect(words(page.find('status')[0])).toMatch(/^Saved\./);
    expect(words(page.find('status')[0])).toContain(`Closed: CASE-${id}`);
    expect(section('Decisions so far')).toContain('Anna');
    expect(section('Decisions so far')).toContain('The shop has it back');
    expect(page.field('Reason (needed)').value).toBe('');
  });
  it('the buttons are locked while saving and while the page is read again', async () => {
    let go; const gate = new Promise(r => { go = r; });
    await open(k, 'known'); await write();
    over.answer = async (_p, method) => { if (method === 'PATCH') await gate; };
    await page.click(k.approve);
    expect(page.text()).toContain('Saving…');
    for (const name of [k.approve, k.refuse, 'Keep in review']) expect(page.isOff(page.button(name))).toBe(true);
    go(); await settle();
    expect(patches()).toHaveLength(1);
  });
  it('decided by another person in the meantime: refused, the new state is shown, the typed reason stays', async () => {
    const id = await open(k, 'known'); await write('My reason');
    world.put(k.table, k.about.idField, id, { ...rowOf(id), status: k.about.approve, updatedAt: new Date().toISOString(), decisions: [{ at: new Date().toISOString(), reviewer: 'Ben', reason: 'First', statusBefore: 'X', status: k.about.approve, proposal: null }] });
    await page.click(k.refuse); await settle();
    expect(words(page.find('alert')[0])).toContain('was changed after you opened it, by another person or by the agent');
    expect(section('Decisions so far')).toContain('Ben');
    expect(rowOf(id).status).toBe(k.about.approve);
    await page.click(k.refuse); await settle();   // on the new state it can be decided again
    expect(rowOf(id).decisions.map(d => d.reason)).toEqual(['First', 'My reason']);
  });
  it('a case that cannot be closed is said plainly', async () => {
    const id = await open(k, 'known'); await write();
    world.broken.set('write cases', 'fail');
    await page.click(k.refuse); await settle();
    expect(page.text()).toContain('Saved.');
    expect(page.text()).toContain(`could not be closed. Still open: CASE-${id}`);
    expect(page.text()).toContain('This is decided, but a case is still open');
  });
  it('keep in review says that the case stays open', async () => {
    const id = await open(k, 'known'); await write();
    await page.click('Keep in review'); await settle();
    expect(words(page.find('status')[0])).toContain(`stays open: CASE-${id}`);
  });
  it('no answer while saving: it is not known whether it was stored', async () => {
    await open(k, 'known'); await write();
    over.answer = async (_p, method) => (method === 'PATCH' ? new Error('gone') : null);
    await page.click(k.refuse); await settle();
    expect(words(page.find('alert')[0])).toContain('not known whether');
  });
  it('without a login nothing is asked for; saving a token reads; a wrong one and one that is not set up are told apart', async () => {
    storage['ts-admin-token'] = '';
    await open(k, 'known');
    expect(server.calls.some(c => c.path.includes('/review'))).toBe(false);
    expect(page.text()).toContain(f.LOGIN_TEXT.none);
    over.answer = async (p) => (p.includes('/review') ? { status: 401, error: 'x', adminRequired: true } : null);
    await page.type('Safety admin token', 'bad-token-1'); await page.click('Save token'); await settle();
    expect(page.text()).toContain(f.LOGIN_TEXT.wrong);
    over.answer = async (p) => (p.includes('/review') ? { status: 503, error: 'x', adminRequired: true } : null);
    await page.type('Safety admin token', 'bad-token-2'); await page.click('Save token'); await settle();
    expect(page.text()).toContain(f.LOGIN_TEXT.off);
    over.answer = null;
    await page.type('Safety admin token', 'token-1234567'); await page.click('Save token'); await settle();
    expect(page.text()).toContain('What the records say');
    expect(page.text()).not.toContain('token-1234567');
  });
  it('a failed read can be made again', async () => {
    over.answer = async (p) => (p.includes('/review') ? { status: 500, error: 'boom' } : null);
    await open(k, 'known');
    expect(page.text()).toContain('could not be loaded');
    over.answer = null;
    await page.click('Read again'); await settle();
    expect(page.text()).toContain('What the records say');
  });
  it('the buttons are locked while the page is read again, also with name and reason', async () => {
    await open(k, 'known'); await write();
    let go; const gate = new Promise(r => { go = r; });
    over.answer = async (p) => { if (p.includes('/review')) await gate; };
    await page.click('Read again');
    for (const name of [k.approve, k.refuse, 'Keep in review']) expect(page.isOff(page.button(name))).toBe(true);
    go(); await settle();
    expect(page.isOff(page.button(k.refuse))).toBe(false);
  });
  it('after a wrong token the facts are gone from the page', async () => {
    await open(k, 'known');
    over.answer = async (p) => (p.includes('/review') ? { status: 401, error: 'x', adminRequired: true } : null);
    await page.type('Safety admin token', 'bad-token-1'); await page.click('Save token'); await settle();
    expect(page.text()).toContain(f.LOGIN_TEXT.wrong);
    expect(page.text()).not.toMatch(/What the records say|What was stated/);
  });
  it('cases that could not be read are said, not taken for none', async () => {
    addState(world, k.table, 'unknown');
    world.broken.set('read cases', 'fail');
    await open(k, 'known');
    expect(page.text()).toContain('It could not be read whether a case is open.');
    await write(); await page.click(k.refuse); await settle();
    expect(words(page.find('status')[0])).toContain('The cases could not be read, so a case may still be open.');
  });
  it('the refusals each have their words: no answer in time, still running, and a text that cannot be stored', async () => {
    await open(k, 'known'); await write();
    for (const [answered, text] of [[{ status: 503, error: 'x' }, 'not known whether the decision was stored'], [{ status: 409, error: 'x', codes: ['still_running'] }, 'The agent is still working'], [{ status: 409, error: 'x', codes: ['past_decision'] }, f.PAST],
      [{ status: 400, error: 'x', codes: ['reviewer_invalid'] }, 'your name'], [{ status: 400, error: 'x', codes: ['reason_invalid'] }, 'the reason'], [{ status: 500, error: 'x' }, 'Not saved: the server refused']]) {
      over.answer = async (_p, method) => (method === 'PATCH' ? answered : null);
      await page.click(k.refuse); await settle();
      expect(words(page.find('alert')[0])).toContain(text);
    }
  });
  it('after a decision the list is read again, and the page says that it is decided', async () => {
    const id = await open(k, 'known'); await write();
    expect(page.text()).not.toContain(f.ALREADY);
    const row = () => words(page.root.all(n => n.localName === 'tr').find(n => words(n).includes(id)));
    expect(row()).not.toContain(f.statusText(k.about.refuse));
    await page.click(k.refuse); await settle();
    expect(row()).toContain(f.statusText(k.about.refuse));
    expect(page.text()).toContain(f.ALREADY);
  });
  it('the list can be limited to one status', async () => {
    addState(world, k.table, 'known');
    await open(k);
    await page.choose('Show status', k.about.refuse); await settle();
    expect(server.calls.at(-1).path).toBe(`${k.base}?limit=50&status=${k.about.refuse}`);
  });
  it('the button to open a row stands first, so nobody has to scroll to the right on a phone', async () => {
    addState(world, k.table, 'known');
    await open(k);
    const [head, row] = page.root.all(n => n.localName === 'tr');
    expect(words(head.childNodes[0])).toBe('Details');
    expect(words(row.childNodes[0])).toBe('Look at it');
    expect(new Set([head, row].map(r => r.childNodes.length)).size).toBe(1);
  });
  it('a word that few people know is explained, and what was not searched is said once', async () => {
    addState(world, k.table, 'many');
    await open(k, 'known');
    expect(page.text().match(/[^.]*A chargeback means[^.]*\./g)).toHaveLength(1);
    expect(page.root.all(n => n.getAttribute('data-fact') !== null).some(n => / No /.test(words(n)))).toBe(true);
    expect(page.text().match(/written in another way/g)).toHaveLength(1);
    expect(page.text()).not.toMatch(/Spellings that mix|outer space/);
  });
  it('without a "no" nothing is said about the search', async () => {
    over.review = { take: async () => null };
    await open(k, 'known');
    expect(page.text()).not.toMatch(/written in another way/);
  });
  it('a stored name that is too long is named as the cause', async () => {
    storage['ts-actor'] = 'x'.repeat(101);
    await open(k, 'known'); await write();
    expect(page.isOff(page.button(k.refuse))).toBe(true);
    expect(page.text()).toContain(f.NAME_TOO_LONG);
    await page.type('Your name', 'Eva');
    expect(page.isOff(page.button(k.refuse))).toBe(false);
    expect(page.text()).not.toContain(f.NAME_TOO_LONG);
  });
  it('keep in review after a decision says that the case is open again, or that there is none', async () => {
    const id = await open(k, 'known'); await write();
    await page.click(k.refuse); await settle();
    await write(); await page.click('Keep in review'); await settle();
    expect(words(page.find('status')[0])).toContain(`The case is open again: CASE-${id}.`);
    await page.unmount(); server.restore();
    await open(k, 'decided'); await write();
    await page.click('Keep in review'); await settle();
    expect(words(page.find('status')[0])).toContain('There is no open case for it, so it waits only here.');
  });
  it('leaving the page or the row ends the request, so the server can stop reading', async () => {
    addState(world, k.table, 'known');
    await open(k);
    let signal;
    const fetching = globalThis.fetch;
    globalThis.fetch = (p, options) => { if (p.includes('/review')) { signal = options.signal; return new Promise(() => {}); } return fetching(p, options); };
    await page.click(`Look at ${idOfState(k.table, 'known')}`);
    expect(signal.aborted).toBe(false);
    await page.click('Close details');
    expect(signal.aborted).toBe(true);
  });
  it('a name is needed too', async () => {
    storage['ts-actor'] = '';
    await open(k, 'known'); await write();
    expect(page.isOff(page.button(k.refuse))).toBe(true);
    await page.type('Your name', 'Eva');
    expect(page.isOff(page.button(k.refuse))).toBe(false);
  });
  it('facts missing: said once above and at every fact, never as "no"', async () => {
    over.review = { take: async () => null };
    await open(k, 'known');
    const facts = page.root.all(n => n.getAttribute('data-fact') !== null).map(words);
    expect(facts.every(t => t.includes('Could not be checked'))).toBe(true);
    expect(page.text()).toContain('could not be checked. That says nothing about the buyer');
  });
  it('running gives no buttons; stuck, a missing case and a status without a name are said', async () => {
    await open(k, 'running');
    expect(page.buttons().map(words)).not.toContain(k.refuse);
    expect(page.text()).toContain(f.RUNNING);
    for (const [name, text] of [['stuck', f.STUCK], ['casemissing', f.CASE_MISSING], ['nostated', f.WITHOUT_DECISION]]) {
      await page.unmount(); server.restore();
      await open(k, name);
      expect(page.text(), name).toContain(text);
      expect(page.buttons().map(words)).toContain(k.refuse);
    }
  });
});

it('several orders under one number are said to be no fault of the buyer, a gift is harmless, a refunded return is past', async () => {
  await open(KINDS[0], 'crowd');
  expect(page.text()).toContain(f.NOT_THE_BUYER);
  await page.unmount(); server.restore();
  await open(KINDS[0], 'gift');
  expect(page.text()).toContain('for example a gift');
  await page.unmount(); server.restore();
  addState(world, 'returns', 'known');
  const id = await open(KINDS[0], 'unknown');
  world.put('returns', 'return_id', id, { ...world.get('returns', 'return_id', id), status: 'REFUNDED' });
  await page.click('Read again'); await settle();
  expect(page.text()).toContain(f.PAST);
  expect(page.buttons().map(words)).not.toContain('Refuse the return');
});

it('what is said about a decision: only what is true', () => {
  expect(f.KIND.return.follows).toContain('Later checks read the status: an approved return counts as paid back when another return of the same order is checked, a refused one does not.');
  expect(f.KIND.buyer.follows).toContain('Nothing else in the platform reads it yet: a buyer who is marked as restricted can still buy and send things back.');
  for (const kind of ['return', 'buyer']) expect(f.KIND[kind].follows.at(-1)).toMatch(/^Approving or .* closes the open case\. Keeping it in review leaves the case open, or opens it again if a decision had closed it\.$/);
  expect(f.KIND.return.statedNote).toContain('What is ticked counts neither for nor against the buyer');
  expect(f.KIND.return.statedNote).toContain('The refund asked for and the numbers are compared with the records');
  expect(f.KIND.buyer.statedNote).not.toMatch(/neither for nor against|ticked/);
});
it('before and after the delivery are not mixed up', () => {
  const line = (days, answer) => f.valueText({ code: 'returned_after_delivery', answer, value: { days } });
  expect([line(3, 'yes'), line(-2, 'no'), line(1, 'yes')]).toEqual(['3 days after the delivery.', '2 days before the delivery.', '1 day after the delivery.']);
});
it('sample scores are not called scores of the agent, and the sum of refunds says what it adds', async () => {
  addState(world, 'returns', 'known');
  await open(KINDS[0]);
  expect(page.text()).not.toMatch(/[Ss]core of the agent|Total Refunds/);
  expect(page.text()).toContain('Refunds asked for, all returns');
  expect(page.text()).toContain('Stored score above 0 (agent or sample data)');
});

describe('the pages around it', () => {
  const show = async (element, answers) => { server = stubServer(answers); page = await mount(React.createElement(MemoryRouter, { initialEntries: ['/returns'] }, element)); };
  afterEach(() => { delete window.innerWidth; });
  it('the case page says in words, and without green, that a person decided; the other results stay as they were', async () => {
    const id = addState(world, 'returns', 'known');
    await answerPatch(world.db, RETURN_KIND, id, { status: 'DENIED', reason: 'r', reviewer: 'n', seen: { status: 'UNDER_INVESTIGATION', updatedAt: world.get('returns', 'return_id', id).updatedAt } }, []);
    addCase(world, 'returns', 'X', { caseId: 'CASE-FALSE', status: 'RESOLVED', resolution: 'FALSE_POSITIVE', resolvedAt: new Date().toISOString() });
    await show(React.createElement(CaseQueue), async (p) => { const c = world.cases().find(x => p.endsWith(`/cases/${x.caseId}`)); return c ?? (p.includes('/stats') ? {} : world.cases()); });
    const result = async (caseId) => {
      await page.press(page.root.all(n => n.localName === 'tr' && words(n).includes(caseId))[0]);
      const box = page.root.all(n => words(n) === 'Resolution')[0].parentNode;
      return [words(box), [box, ...box.all(() => true)].map(n => n.getAttribute('class') ?? '').join(' ')];
    };
    const [text, look] = await result(`CASE-${id}`);
    expect(text).toContain('A person decided on the page of the return or the buyer check: Refused');
    expect(text).not.toContain('DECIDED_BY_PERSON');
    expect(look).not.toMatch(/green|red|orange|yellow/);
    const [other, green] = await result('CASE-FALSE');
    expect(other).toContain('FALSE_POSITIVE');
    expect(green).toMatch(/green/);
  });
  it.each([[767, 'Open the menu'], [768, 'Close the menu'], [1280, 'Close the menu']])('at %i px the menu says "%s", and a link closes it only on a phone', async (width, first) => {
    window.innerWidth = width;
    await show(React.createElement(Layout), () => ({}));
    const label = () => nameOf(page.button(/the menu$/));
    expect(label()).toBe(first);
    if (width < 768) await page.click('Open the menu');
    await page.press(page.root.all(n => n.localName === 'a' && words(n) === 'Buyer Trust')[0]);
    expect(label()).toBe(first);
    if (width < 768) await page.click('Open the menu');
    await page.press(page.root.all(n => n.localName === 'a' && words(n) === 'Dashboard')[0]);
    expect(label()).toBe(first);
  });
  it('the page has its address, and the live check links to it', () => {
    const read = (path) => readFileSync(new URL(`${UI}${path}`, import.meta.url), 'utf8');
    expect(read('App.jsx')).toContain('<Route path="/buyer-trust" element={<BuyerTrust />} />');
    expect(read('App.jsx')).toContain("import BuyerTrust from './pages/BuyerTrust'");
    expect(read('pages/BuyerTrustLive.jsx')).toContain('href={`/buyer-trust?check=${encodeURIComponent(result.entityId)}`}');
  });
});
