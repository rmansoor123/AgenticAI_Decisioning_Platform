// seller verification Task 1: both adapters hold the same contract, and an answer becomes a check result only through checkResult.
import { describe, it, expect } from 'vitest';
import { answered, failed, pending, toCheckResult } from '../contract.js';
import { contractTests } from './helpers/contract-tests.js';
import { plaidForContract } from './helpers/plaid-harness.js';
import { stripeForContract } from './helpers/stripe-harness.js';

contractTests(stripeForContract);
contractTests(plaidForContract);

const AT = '2026-12-26T12:00:00.000Z';
describe('answers', () => {
  it('refuses what a check result would refuse', () => {
    expect(() => answered('bank', { outcome: 'confirmed', reason: 'verified', facts: {}, live: true })).toThrow('check_result_invalid');
    expect(() => answered('identity', { outcome: 'unknown', reason: 'weak_match', live: true })).toThrow('check_result_invalid');
    expect(() => answered('identity', { outcome: 'confirmed', reason: 'verified', facts: { name: 'Ann Invented' }, live: true })).toThrow('check_result_invalid');
  });
  it('anything but live: true is a test answer', () => {
    for (const live of [false, undefined, null, 'true']) expect(answered('identity', { outcome: 'confirmed', reason: 'verified', live })).toMatchObject({ outcome: 'unknown', reason: 'simulated_source', live: false });
  });
  it('a changed answer cannot confirm by the back door', () => {
    const forged = { ...answered('identity', { outcome: 'confirmed', reason: 'verified', live: true }), live: false };
    expect(toCheckResult(forged, { check: 'identity', source: 'stripe-identity', checkedAt: AT })).toMatchObject({ outcome: 'unknown', reason: 'simulated_source', simulated: true });
  });
  it('pending and failed', () => {
    expect(toCheckResult(pending({ live: true }), { check: 'identity', source: 'stripe-identity', checkedAt: AT })).toBeNull();
    expect(failed('timeout', { live: true })).toMatchObject({ state: 'failed', code: 'timeout', retry: true, cleanup: null });
    expect(failed('Ann Invented', { live: true }).code).toBe('failed');
  });
});
