// seller plan S3 Task 1: which findings about a seller there are, and what is none.
import { describe, it, expect } from 'vitest';
import { CHECKS, SIMULATOR_SOURCE, checkResult, reasonsOf, unknownResult } from '../../checks/result.js';
import { unanswered } from '../../links/assess.js';
import { FINDINGS, findingsOf } from '../findings.js';

const AT = '2026-12-26T12:00:00.000Z';
const FACTS = { bank: { ownershipMatch: true }, sanctions: { listLoaded: true, personScreened: true }, business: { statusKnown: true } };
const result = (check, outcome, reason = reasonsOf(check, outcome)[0]) => (outcome === 'unknown' ? unknownResult(check, reason)
  : checkResult({ check, outcome, reason, basis: reason === 'malformed' ? 'format' : 'provider', source: SIMULATOR_SOURCE, simulated: true, checkedAt: AT, facts: outcome === 'confirmed' ? FACTS[check] ?? {} : {} }));
const link = (sellerId, strength, kinds, blocked = false) => ({ sellerId, strength, kinds, reasons: [], blocked, simulated: false, current: true });
const links = (over = {}) => ({ status: 'done', links: [], crowds: [], blocked: null, ...over });
const duplicates = (...sellers) => ({ status: 'done', count: sellers.length, weakCount: 0, more: false, sellers });
const of = (over = {}) => findingsOf({ checks: [], links: links(), duplicates: duplicates(), ...over });
const codes = (over) => of(over).map(f => f.code);

describe('findingsOf', () => {
  it('nothing known: nothing found', () => { expect(of()).toEqual([]); });
  it('every contradiction with its reason and every confirmation is a finding of its check', () => {
    for (const check of CHECKS) {
      expect(of({ checks: [result(check, 'confirmed')] })).toEqual([{ code: `${check}_confirmed`, group: check }]);
      for (const reason of reasonsOf(check, 'contradicted')) expect(of({ checks: [result(check, 'contradicted', reason)] })).toEqual([{ code: `${check}_${reason}`, group: check }]);
    }
  });
  it('an unknown check is none, whatever the reason', () => {
    for (const check of CHECKS) for (const reason of reasonsOf(check, 'unknown')) expect(of({ checks: [result(check, 'unknown', reason)] })).toEqual([]);
  });
  it('of several results for one check the worse counts: contradicted, unknown, confirmed', () => {
    const [yes, open, no, other] = [result('identity', 'confirmed'), result('identity', 'unknown'), result('identity', 'contradicted', 'mismatch'), result('identity', 'contradicted', 'malformed')];
    expect(codes({ checks: [yes, no, open] })).toEqual(['identity_mismatch']);
    expect(codes({ checks: [yes, open] })).toEqual([]);
    expect(codes({ checks: [no, other, no] })).toEqual(['identity_malformed', 'identity_mismatch']);
  });
  it('a blocked seller, as the link assessment says it', () => {
    for (const blocked of ['linked_to_blocked', 'near_blocked']) expect(of({ links: links({ blocked }) })).toEqual([{ code: blocked, group: 'links' }]);
  });
  it('strong links to two sellers or more; one alone is none', () => {
    expect(codes({ links: links({ links: [link('A', 'strong', ['bankAccount'])] }) })).toEqual([]);
    expect(codes({ links: links({ links: [link('A', 'strong', ['bankAccount']), link('B', 'possible', ['address', 'ip'])] }) })).toEqual([]);
    expect(codes({ links: links({ links: [link('A', 'strong', ['bankAccount']), link('B', 'strong', ['taxId'])] }) })).toEqual(['strong_links_several']);
    expect(codes({ links: links({ links: [link('A', 'strong', ['taxId'])] }), duplicates: duplicates({ sellerId: 'A', kinds: ['taxId'], weak: false }) })).toEqual([]);
    expect(codes({ links: links({ links: [link('A', 'strong', ['bankAccount'])] }), duplicates: duplicates({ sellerId: 'B', kinds: ['taxId'], weak: false }) })).toEqual(['strong_links_several']);
  });
  it('shared contact details from links and from duplicates are one finding', () => {
    const shared = [{ code: 'shared_contact', group: 'links' }];
    expect(of({ links: links({ links: [link('A', 'possible', ['email'])] }) })).toEqual(shared);
    expect(of({ duplicates: duplicates({ sellerId: 'A', kinds: ['phone'], weak: false }) })).toEqual(shared);
    expect(of({ links: links({ links: [link('A', 'possible', ['email'])] }), duplicates: duplicates({ sellerId: 'A', kinds: ['email'], weak: false }) })).toEqual(shared);
    expect(codes({ duplicates: duplicates({ sellerId: 'A', kinds: ['businessName'], weak: true }) })).toEqual([]);
  });
  it('a crowd counts for a number or a contact detail, not for an address, a provider or a name', () => {
    const crowd = (kind) => codes({ links: links({ crowds: [{ kind, count: 40, reason: null }] }) });
    for (const kind of ['bankAccount', 'taxId', 'email', 'phone']) expect(crowd(kind)).toEqual(['crowd']);
    for (const kind of ['address', 'ip', 'website', 'businessName']) expect(crowd(kind)).toEqual([]);
  });
  it('sorted, without repeats, the same in any order', () => {
    const checks = [result('ip', 'confirmed'), result('bank', 'contradicted', 'mismatch'), result('ip', 'confirmed'), result('address', 'confirmed')];
    const found = of({ checks, links: links({ blocked: 'near_blocked' }) });
    expect(found.map(f => f.code)).toEqual(['address_confirmed', 'bank_mismatch', 'ip_confirmed', 'near_blocked']);
    expect(of({ checks: [...checks].reverse(), links: links({ blocked: 'near_blocked' }) })).toEqual(found);
  });
  it('reads a stored copy as well', () => {
    const input = { checks: [result('bank', 'confirmed')], links: links({ blocked: 'near_blocked' }), duplicates: duplicates() };
    expect(findingsOf(JSON.parse(JSON.stringify(input)))).toEqual(findingsOf(input));
  });
});

describe('what cannot be read', () => {
  const unread = (group) => ({ code: 'unread', group });
  it('is listed, throws nothing, and does not hide the rest', () => {
    const good = result('bank', 'contradicted', 'mismatch');
    expect(of({ checks: [good, { check: 'ip', outcome: 'fine' }, { check: 'nothing' }, null] })).toEqual([{ code: 'bank_mismatch', group: 'bank' }, unread('checks'), unread('ip')]);
    for (const bad of [null, undefined, 'x', {}]) expect(of({ checks: bad })).toEqual([unread('checks')]);
    for (const bad of [undefined, null, 7, {}]) expect(of({ duplicates: bad })).toEqual([unread('duplicates')]);
    for (const input of [undefined, null, 'x', new Proxy({}, { get() { throw new Error('SECRET'); } })]) expect(findingsOf(input)).toEqual([unread('checks'), unread('duplicates'), unread('links')]);
  });
  it('an unreadable result never leaves a confirmation of the same check standing', () => {
    expect(of({ checks: [result('ip', 'confirmed'), { check: 'ip', outcome: 'fine' }] })).toEqual([unread('ip')]);
  });
  it('links that were not assessed, switched off or changed by hand', () => {
    const none = unanswered('off', 'hash_key_missing', { at: AT, seller: {} });
    for (const bad of [undefined, null, none, { status: 'done' }, links({ blocked: 'new_code' }), links({ links: [{ sellerId: 'A' }] }), links({ crowds: 'x' })]) expect(of({ links: bad })).toEqual([unread('links')]);
    expect(of({ links: none, duplicates: duplicates({ sellerId: 'A', kinds: ['email'], weak: false }) })).toEqual([{ code: 'shared_contact', group: 'links' }, unread('links')]);
  });
  it('links that broke off: what was found counts, and that it was not all', () => {
    expect(of({ links: links({ status: 'unavailable', links: [link('A', 'possible', ['email'])] }) })).toEqual([{ code: 'shared_contact', group: 'links' }, unread('links')]);
  });
});

describe('the list of findings', () => {
  it('has every contradiction and confirmation of the checks and five about links, each with a reason that holds for a real seller', () => {
    const expected = [...CHECKS.flatMap(c => [`${c}_confirmed`, ...reasonsOf(c, 'contradicted').map(r => `${c}_${r}`)]), 'linked_to_blocked', 'near_blocked', 'strong_links_several', 'shared_contact', 'crowd'];
    expect(Object.keys(FINDINGS).sort()).toEqual(expected.sort());
    for (const [code, { side, why }] of Object.entries(FINDINGS)) { expect([code, side]).toEqual([code, code.endsWith('_confirmed') ? 'for' : 'against']); expect(why.length).toBeGreaterThan(20); }
  });
  it('none about country, nationality, name, language or a claim', () => {
    expect(Object.keys(FINDINGS).join(' ')).not.toMatch(/country|nation|foreign|language|name|claim|kyc|not_supported|unknown/);
  });
  it('reads the three parts only: nothing else of a seller, and no label, can enter', () => {
    const asked = new Set();
    const input = new Proxy({ checks: [], links: links(), duplicates: duplicates(), truth: { class: 'fraud' }, country: 'NG' }, { get: (t, k) => { asked.add(k); return t[k]; }, ownKeys() { throw new Error('all read'); } });
    findingsOf(input);
    expect([...asked].sort()).toEqual(['checks', 'duplicates', 'links']);
    expect(of({ checks: [{ ...result('ip', 'confirmed') }] })).toEqual(of({ checks: [result('ip', 'confirmed')] }));
  });
});
