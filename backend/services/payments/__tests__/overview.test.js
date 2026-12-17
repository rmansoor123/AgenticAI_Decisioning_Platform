// Ruling 17: open aggregates are counts only; unknown vocabulary is dropped, never echoed.
import { describe, it, expect } from 'vitest';
import { summarizeScores, summarizeCheckouts, summarizeActions, checkoutCarrier, MIXED_CARRIER } from '../overview.js';

describe('overview aggregates', () => {
  it('scores: bands (four), histogram, bounds, versions, runs, latency', () => {
    const s = summarizeScores([
      { value: 5, band: 'low', weightsVersion: 'pay-weights-v0', runId: 'R1', computedMs: 1, bands: { greyFrom: 30, highFrom: 60, criticalFrom: 85 }, inputsUnavailable: [] },
      { value: 95, band: 'critical', weightsVersion: 'pay-weights-v0', runId: 'R1', computedMs: 3, bands: { greyFrom: 30, highFrom: 60, criticalFrom: 85 }, inputsUnavailable: ['ato_linkage'] },
      { value: 50, band: 'weird', weightsVersion: 'v <script>', runId: 'R2', computedMs: 2 }
    ], { truncated: false });
    expect(s.bands).toEqual({ low: 1, grey: 0, high: 0, critical: 1 });
    expect(s.histogram[0].count + s.histogram[9].count).toBe(2);
    expect(s.weightsVersions).toEqual({ 'pay-weights-v0': 2 });
    expect(s).toMatchObject({ scored: 3, runs: 2, inputsUnavailable: 1, bandBounds: { greyFrom: 30, highFrom: 60, criticalFrom: 85 }, truncated: false });
    expect(s.latencyMs.samples).toBe(3);
  });
  it('checkouts: issuer, 3-D Secure, liability shift, resale, cross-border, amount; ids never appear', () => {
    const c = summarizeCheckouts([
      { checkoutId: 'CHK-A', buyerId: 'BYR-ABCD', ts: 't', amount: 10.5, resaleClass: 'high', billingHash: 'adr_a', shippingHash: 'adr_b', billingCountry: 'US', shippingCountry: 'DE', issuer: { decision: 'approved', threeDS: 'frictionless', liabilityShift: true } },
      { checkoutId: 'CHK-B', buyerId: 'BYR-EFGH', ts: 't', amount: 4.5, resaleClass: 'digital', billingHash: 'adr_a', shippingHash: 'adr_a', billingCountry: 'US', shippingCountry: 'US', issuer: null }
    ], { truncated: true });
    expect(c).toMatchObject({ checkouts: 2, issuer: { approved: 1, declined: 0, not_authorized: 0, pending: 1 }, liabilityShift: { shifted: 1, notShifted: 0 }, crossBorder: 1, amountUsd: 15, truncated: true });
    expect(c.threeDS.frictionless).toBe(1);
    expect(c.resaleClass).toMatchObject({ high: 1, digital: 1 });
    expect(JSON.stringify(c)).not.toMatch(/CHK-|BYR-|adr_/);
  });
});

describe('summarizeActions: amount at risk by carrier (final fix M1, M2)', () => {
  const act = (checkoutId, policyId, carrier, amountAtRisk = 10) => ({ checkoutId, policyId, outcome: 'would_have', basis: 'deterministic', amountAtRisk, liability: { carrier } });
  it('checkoutCarrier: pending if any row is pending, else the shared settled carrier, else mixed; null without a known carrier', () => {
    expect(checkoutCarrier(['merchant', 'pending'])).toBe('pending');
    expect(checkoutCarrier(['pending', 'merchant'])).toBe('pending');   // order-independent
    expect(checkoutCarrier(['issuer', 'issuer'])).toBe('issuer');
    expect(checkoutCarrier(['merchant', 'issuer'])).toBe(MIXED_CARRIER);
    expect(checkoutCarrier(['weird', 'none'])).toBe('none');
    expect(checkoutCarrier([undefined])).toBeNull();
  });
  it('splits the amount once per checkout by its one carrier; the total is the sum of the carriers', () => {
    const rows = [
      act('CHK-A', 'TS-PAY-3DS', 'merchant', 100), act('CHK-A', 'TS-PAY-VELOCITY-HOLD', 'merchant', 100),
      act('CHK-B', 'TS-PAY-3DS', 'issuer', 20.5),
      act('CHK-C', 'TS-PAY-REVIEW', 'none', 7),
      act('CHK-D', 'TS-PAY-VELOCITY-HOLD', 'merchant', 3), act('CHK-D', 'TS-PAY-3DS', 'pending', 3),   // one row still pending
      act('CHK-E', 'TS-PAY-3DS', 'merchant', 1.25), act('CHK-E', 'TS-PAY-VELOCITY-HOLD', 'issuer', 1.25)   // settled rows disagree
    ];
    const forward = summarizeActions(rows, []);
    expect(forward.amountAtRiskByCarrierUsd).toEqual({ issuer: 20.5, merchant: 100, none: 7, pending: 3, mixed: 1.25 });
    expect(forward.amountAtRiskUsd).toBe(131.75);
    expect(forward.checkouts).toBe(5);
    // deterministic: the row order never changes a checkout's carrier
    expect(summarizeActions([...rows].reverse(), []).amountAtRiskByCarrierUsd).toEqual(forward.amountAtRiskByCarrierUsd);
    const sum = Object.values(forward.amountAtRiskByCarrierUsd).reduce((a, b) => a + Math.round(b * 100), 0) / 100;
    expect(sum).toBe(forward.amountAtRiskUsd);
  });
});
