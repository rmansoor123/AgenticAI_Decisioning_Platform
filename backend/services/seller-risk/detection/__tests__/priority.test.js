// seller plan S3 Task 1: from findings and points to a priority. The points here are invented; the measured ones are in points-v1.json.
import { describe, it, expect } from 'vitest';
import { CHECKS } from '../../checks/result.js';
import { FINDINGS } from '../findings.js';
import { VERSION, compareForReview, priorityOf } from '../priority.js';

const POINTS = { points: { ...Object.fromEntries(Object.entries(FINDINGS).map(([c, f]) => [c, f.side === 'for' ? -2 : 3])), bank_mismatch: 12, identity_malformed: 1, identity_mismatch: 9, linked_to_blocked: 15, shared_contact: 0 }, limits: { high: 10, low: -4 } };
const f = (code) => ({ code, group: FINDINGS[code].group });
const unread = (group) => ({ code: 'unread', group });
const of = (...codes) => priorityOf(codes.map(c => (typeof c === 'string' ? f(c) : c)), POINTS);

describe('priorityOf', () => {
  it('adds the points and says what they rest on', () => {
    expect(of('bank_mismatch', 'email_confirmed')).toEqual({
      version: VERSION, priority: 'high', sum: 10, items: [{ code: 'bank_mismatch', points: 12 }, { code: 'email_confirmed', points: -2 }], basedOn: { answered: 2, of: CHECKS.length }, notes: [],
    });
    expect(VERSION).toBe('seller-priority-v1');
  });
  it('the limits belong to high and to low', () => {
    expect(of('bank_mismatch', 'email_confirmed').priority).toBe('high');
    expect(of('bank_mismatch', 'email_confirmed', 'ip_confirmed')).toMatchObject({ sum: 8, priority: 'normal' });
    expect(of('email_confirmed', 'ip_confirmed')).toMatchObject({ sum: -4, priority: 'low' });
  });
  it('of one group only the stronger one counts', () => {
    expect(of('identity_malformed', 'identity_mismatch', 'ip_confirmed')).toMatchObject({ sum: 7, items: [{ code: 'identity_mismatch', points: 9 }, { code: 'ip_confirmed', points: -2 }], basedOn: { answered: 2 } });
    expect(of('linked_to_blocked', 'shared_contact', 'strong_links_several', 'crowd')).toMatchObject({ sum: 15, items: [{ code: 'linked_to_blocked' }] });
  });
  it('a finding without weight is still told', () => { expect(of('shared_contact', 'ip_confirmed', 'email_confirmed').items).toContainEqual({ code: 'shared_contact', points: 0 }); });
  it('fewer than two answers and no link: normal, never low or high, and said', () => {
    for (const codes of [[], ['email_confirmed'], ['bank_mismatch']]) expect(of(...codes)).toMatchObject({ priority: 'normal', notes: ['too_little_known'] });
    expect(of('linked_to_blocked')).toMatchObject({ priority: 'high', notes: [], basedOn: { answered: 0 } });
    // a link without weight, one answer: enough is known to say normal, not to say low
    expect(priorityOf([f('shared_contact'), f('email_confirmed')], { ...POINTS, limits: { high: 10, low: -2 } })).toMatchObject({ sum: -2, priority: 'normal', notes: [] });
  });
  it('a sanctions list match is high by a rule of its own, whatever the sum and however little is known', () => {
    const low = of('sanctions_list_match', 'email_confirmed', 'ip_confirmed', 'bank_confirmed', 'address_confirmed');
    expect(low).toMatchObject({ priority: 'high', sum: -5, notes: ['sanctions_match_first'] });
    expect(low.items).toContainEqual({ code: 'sanctions_list_match', points: 3 });
    expect(of('sanctions_list_match')).toMatchObject({ priority: 'high', basedOn: { answered: 1 }, notes: ['sanctions_match_first'] });
    expect(of('sanctions_list_match', unread('links')).notes).toEqual(['sanctions_match_first', 'unread_links']);
    expect(priorityOf([f('sanctions_list_match')], { ...POINTS, points: { ...POINTS.points, sanctions_list_match: 0 } }).priority).toBe('high');
    for (const other of [['sanctions_confirmed', 'ip_confirmed'], ['fraud_lists_list_match', 'ip_confirmed'], [unread('sanctions'), 'ip_confirmed', 'email_confirmed']]) expect(of(...other).notes).not.toContain('sanctions_match_first');
  });
  it('no answer and only a link finding without weight: too little known as well, and the priority stays as it was', () => {
    expect(of('shared_contact')).toMatchObject({ priority: 'normal', sum: 0, notes: ['too_little_known'], items: [{ code: 'shared_contact', points: 0 }] });
    expect(of('shared_contact', 'email_confirmed').notes).toEqual([]);
    expect(of('crowd').notes).toEqual([]);   // 3 points
    // the note alone is new: with a limit that a sum of 0 reaches, the priority is the one of before
    expect(priorityOf([f('shared_contact')], { ...POINTS, limits: { high: 0, low: null } })).toMatchObject({ priority: 'high', notes: ['too_little_known'] });
  });
  it('what could not be read gives no points and is said', () => {
    expect(of(unread('links'), unread('ip'), 'bank_mismatch', 'email_confirmed')).toMatchObject({ sum: 10, basedOn: { answered: 2 }, notes: ['unread_ip', 'unread_links'] });
    expect(of(unread('links'))).toMatchObject({ priority: 'normal', notes: ['too_little_known', 'unread_links'] });
    // what was not read could speak against the seller
    expect(of(unread('links'), 'email_confirmed', 'ip_confirmed').priority).toBe('low');
  });
  it('without a low limit nobody is low', () => { expect(priorityOf([f('email_confirmed'), f('ip_confirmed')], { ...POINTS, limits: { high: 10, low: null } }).priority).toBe('normal'); });
  it('the order of the findings changes nothing, and the answer is frozen', () => {
    const codes = ['bank_mismatch', 'ip_confirmed', 'shared_contact', 'crowd'];
    expect(of(...codes)).toEqual(of(...codes.reverse()));
    expect(Object.isFrozen(of(...codes))).toBe(true);
  });
  it('refuses points and findings that are none', () => {
    const bad = [null, {}, { ...POINTS, limits: { high: 1.5, low: null } }, { ...POINTS, limits: { high: -4, low: -4 } }, { ...POINTS, points: { ...POINTS.points, bank_mismatch: undefined } },
      { ...POINTS, points: { ...POINTS.points, bank_mismatch: -1 } }, { ...POINTS, points: { ...POINTS.points, ip_confirmed: 1 } }, { ...POINTS, points: { ...POINTS.points, crowd: 21 } }, { ...POINTS, points: { ...POINTS.points, more: 1 } }];
    for (const p of bad) expect(() => priorityOf([], p)).toThrow('points_invalid');
    for (const list of [null, [{ code: 'SECRET', group: 'x' }], [{ code: 'crowd', group: 'bank' }]]) expect(() => priorityOf(list, POINTS)).toThrow(/^findings_invalid$/);
  });
});

describe('the order of the queue', () => {
  it('priority, then points; the same is a tie', () => {
    const q = (priority, sum) => ({ priority, sum });
    const list = [q('low', -9), q('normal', 0), q('high', 12), q('normal', 5), q('high', 30), q('low', -5)];
    expect(list.sort(compareForReview).map(x => x.sum)).toEqual([30, 12, 5, 0, -5, -9]);
    expect(compareForReview(q('normal', 5), q('normal', 5))).toBe(0);
  });
});
