// seller plan S3 Task 2: points and limits from counted sellers. All sellers here are made by hand.
import { describe, it, expect } from 'vitest';
import { FINDINGS } from '../../../../services/seller-risk/detection/findings.js';
import { assertPoints, priorityOf } from '../../../../services/seller-risk/detection/priority.js';
import { HAND_POINTS } from '../hand-points.js';
import { MIN_SEEN, estimate, limitsOf, pointsOf } from '../estimate.js';

const f = (code) => ({ code, group: FINDINGS[code].group });
const many = (n, cls, ...codes) => Array.from({ length: n }, () => ({ truth: { class: cls, kind: 'x' }, findings: { simulatedProvider: codes.map(f) } }));
const links = (n, cls, ...codes) => Array.from({ length: n }, () => ({ truth: { class: cls }, findings: codes.map(f) }));

describe('the points', () => {
  it('ten points for ten times as likely among fraudsters, smoothed', () => {
    const sellers = [...many(50, 'fraud', 'bank_mismatch'), ...many(50, 'fraud'), ...many(50, 'honest', 'bank_mismatch'), ...many(950, 'honest')];
    const { points, estimates } = pointsOf({ sellers, linkSellers: [] });
    // (50.5 / 101) / (50.5 / 1001) = 9.9
    expect(points.bank_mismatch).toBe(10);
    expect(estimates.bank_mismatch).toEqual({ points: 10, source: 'measured', seenOn: 'sellers', fraud: { count: 50, of: 100 }, honest: { count: 50, of: 1000 }, isOneClassOnly: false, likelihoodRatio: 9.91, heldAt: null });
  });
  it('held at 20, and at 0 on the wrong side', () => {
    const sellers = [...many(99, 'fraud', 'bank_mismatch', 'ip_confirmed'), ...many(1, 'fraud', 'credit_not_verified'), ...many(100, 'honest', 'credit_not_verified'), ...many(1, 'honest', 'bank_mismatch', 'ip_confirmed'), ...many(900, 'honest')];
    const { points, estimates } = pointsOf({ sellers, linkSellers: [] });
    expect([points.bank_mismatch, points.ip_confirmed, points.credit_not_verified]).toEqual([20, 0, 0]);
    expect([estimates.bank_mismatch.heldAt, estimates.ip_confirmed.heldAt, estimates.credit_not_verified.heldAt]).toEqual(['limit', 'side', 'side']);
  });
  it('seen fewer than 20 times: the hand-set value, and marked', () => {
    const at = (n) => pointsOf({ sellers: [...many(n, 'fraud', 'bank_mismatch'), ...many(1, 'honest', 'bank_mismatch'), ...many(100, 'honest')], linkSellers: [] }).estimates.bank_mismatch;
    expect(MIN_SEEN).toBe(20);
    expect(at(18)).toMatchObject({ source: 'hand_set', points: HAND_POINTS.bank_mismatch, isOneClassOnly: false });
    expect(at(19).source).toBe('measured');
  });
  it('seen in one class only: the hand-set value, however often, and marked', () => {
    const { estimates } = pointsOf({ sellers: [...many(100, 'fraud', 'business_register_inactive'), ...many(100, 'honest', 'bank_not_verified')], linkSellers: [] });
    for (const code of ['business_register_inactive', 'bank_not_verified']) expect(estimates[code]).toMatchObject({ source: 'hand_set', points: HAND_POINTS[code], isOneClassOnly: true, likelihoodRatio: null });
    expect(estimates.crowd).toMatchObject({ source: 'hand_set', isOneClassOnly: false });
  });
  it('findings about links are counted among the sellers of the plan for links, the others never', () => {
    const sellers = [...many(100, 'fraud', 'linked_to_blocked'), ...many(100, 'honest')];
    const linkSellers = [...links(30, 'fraud', 'linked_to_blocked'), ...links(70, 'fraud'), ...links(10, 'honest', 'linked_to_blocked'), ...links(90, 'honest')];
    expect(pointsOf({ sellers, linkSellers }).estimates.linked_to_blocked).toMatchObject({ points: 5, seenOn: 'linkSellers', fraud: { count: 30, of: 100 }, honest: { count: 10, of: 100 } });
  });
  it('the hand-set points are points for every finding', () => { assertPoints({ points: HAND_POINTS, limits: { high: 1, low: null } }); });
});

describe('the limits', () => {
  const points = { ...HAND_POINTS, bank_mismatch: 8, ip_anonymous_network: 4, ip_confirmed: -1, email_confirmed: -1 };
  // the sums are 7 (bank) and 3 (network)
  const seedOf = (seed, high, honest = 100) => [...many(20, 'fraud', 'bank_mismatch', 'email_confirmed'), ...many(high, 'honest', 'bank_mismatch', 'email_confirmed'), ...many(honest - high, 'honest', 'ip_anonymous_network', 'email_confirmed')].map(s => ({ ...s, seed }));
  const limits = (sellers, leftOut = [{ sellers, points }]) => limitsOf({ sellers, points, leftOut });
  it('high: the lowest sum at which the upper end of the interval, too, is at most 15 % of honest sellers', () => {
    expect(limits([1, 2, 3].flatMap(s => seedOf(s, 15))).high).toBe(4);
    expect(limits([1, 2, 3].flatMap(s => seedOf(s, 16))).high).toBe(8);
    // 10 % together, but one seed in three has 20: some draws hold more than 15
    expect(limits([...seedOf(1, 5), ...seedOf(2, 5), ...seedOf(3, 20)]).high).toBe(8);
  });
  it('high: the interval is that of the seeds scored with the points of the others', () => {
    const sellers = [1, 2, 3].flatMap(s => seedOf(s, 15));
    const heavier = { ...points, ip_anonymous_network: 6 };
    expect(limits(sellers, [{ sellers, points: heavier }]).high).toBe(6);
    expect(limits(sellers, [{ sellers, points: { ...points, bank_mismatch: 2 } }]).high).toBe(4);
  });
  it('sanctions matches are high at any limit and count; too many of them leave no limit', () => {
    const named = (n) => [1, 2].flatMap(seed => [...seedOf(seed, 5, 100 - n), ...many(n, 'honest', 'sanctions_list_match', 'ip_confirmed').map(s => ({ ...s, seed }))]);
    expect(limits(named(10)).high).toBe(4);   // 5 by their sum and 10 by the rule, at any limit
    expect(() => limits(named(16))).toThrow('no_limit_holds');
  });
  it('low: the highest sum that holds at most 10 % of fraudsters, or none', () => {
    const honest = many(100, 'honest', 'ip_confirmed', 'email_confirmed').map(s => ({ ...s, seed: 1 }));
    const fraud = (n) => [...many(n, 'fraud', 'ip_confirmed', 'email_confirmed'), ...many(100 - n, 'fraud', 'bank_mismatch', 'email_confirmed')].map(s => ({ ...s, seed: 1 }));
    const { low } = limits([...honest, ...fraud(10)]);
    expect(priorityOf([f('ip_confirmed'), f('email_confirmed')], { points, limits: { high: 9, low } }).priority).toBe('low');
    expect(limits([...honest, ...fraud(11)]).low).toBe(null);
  });
  it('estimate leaves each seed out in turn, and gives points and limits fit for priorityOf', () => {
    const sellers = [1, 2, 3].flatMap(s => seedOf(s, 5));
    const e = estimate({ sellers, linkSellers: [] });
    expect(() => assertPoints(e)).not.toThrow();
    expect(e.honestHighLeftOut.ci95[1]).toBeLessThanOrEqual(0.15);
    expect(e.honestHighLeftOut.of).toBe(300);
    expect(() => estimate({ sellers: seedOf(1, 5), linkSellers: [] })).toThrow('too_few_seeds');
    expect(() => estimate({ sellers: sellers.filter(s => s.truth.class === 'honest'), linkSellers: [] })).toThrow('nothing_to_estimate');
  });
});
