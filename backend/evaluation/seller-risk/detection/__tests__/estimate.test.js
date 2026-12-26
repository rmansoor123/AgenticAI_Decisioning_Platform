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
    const sellers = [...many(100, 'fraud', 'bank_mismatch', 'ip_confirmed'), ...many(100, 'honest', 'credit_not_verified'), ...many(900, 'honest')];
    const { points, estimates } = pointsOf({ sellers, linkSellers: [] });
    expect([points.bank_mismatch, points.ip_confirmed, points.credit_not_verified]).toEqual([20, 0, 0]);
    expect([estimates.bank_mismatch.heldAt, estimates.ip_confirmed.heldAt, estimates.credit_not_verified.heldAt]).toEqual(['limit', 'side', 'side']);
    expect([estimates.bank_mismatch, estimates.crowd].map(e => e.isOneClassOnly)).toEqual([true, false]);
  });
  it('seen fewer than 20 times: the hand-set value, and marked', () => {
    const at = (n) => pointsOf({ sellers: [...many(n, 'fraud', 'bank_mismatch'), ...many(100, 'honest')], linkSellers: [] }).estimates.bank_mismatch;
    expect(MIN_SEEN).toBe(20);
    expect(at(19)).toMatchObject({ source: 'hand_set', points: HAND_POINTS.bank_mismatch });
    expect(at(20).source).toBe('measured');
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
  it('high: the lowest sum that holds at most 15 % of honest sellers', () => {
    const at = (n) => limitsOf([...many(20, 'fraud', 'bank_mismatch', 'email_confirmed'), ...many(n, 'honest', 'bank_mismatch', 'email_confirmed'), ...many(100 - n, 'honest', 'ip_anonymous_network', 'email_confirmed')], points).high;
    expect(at(15)).toBe(4);   // the sums are 7 and 3: from 4 on only the 15 are held
    expect(at(16)).toBe(8);
  });
  it('low: the highest sum that holds at most 10 % of fraudsters, or none', () => {
    const honest = many(100, 'honest', 'ip_confirmed', 'email_confirmed');
    const fraud = (n) => [...many(n, 'fraud', 'ip_confirmed', 'email_confirmed'), ...many(100 - n, 'fraud', 'bank_mismatch', 'email_confirmed')];
    const low = limitsOf([...honest, ...fraud(10)], points).low;
    expect(priorityOf([f('ip_confirmed'), f('email_confirmed')], { points, limits: { high: 9, low } }).priority).toBe('low');
    expect(limitsOf([...honest, ...fraud(11)], points).low).toBe(null);
  });
  it('estimate gives both, fit for priorityOf', () => {
    const e = estimate({ sellers: [...many(40, 'fraud', 'bank_mismatch', 'email_confirmed'), ...many(160, 'honest', 'ip_confirmed', 'email_confirmed')], linkSellers: [] });
    expect(() => assertPoints(e)).not.toThrow();
    expect(() => estimate({ sellers: many(5, 'honest'), linkSellers: [] })).toThrow('nothing_to_estimate');
  });
});
