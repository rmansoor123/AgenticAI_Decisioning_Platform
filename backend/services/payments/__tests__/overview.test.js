// Ruling 17: open aggregates are counts only; unknown vocabulary is dropped, never echoed.
import { describe, it, expect } from 'vitest';
import { summarizeScores, summarizeCheckouts } from '../overview.js';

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
