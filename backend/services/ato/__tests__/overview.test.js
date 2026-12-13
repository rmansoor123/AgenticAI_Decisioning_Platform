import { describe, it, expect } from 'vitest';
import { summarizeEvents } from '../overview.js';

const ev = (i, value, band, over = {}) => ({ eventId: `E${i}`, type: 'LOGIN_SUCCESS', sellerId: 'SLR-X', ip: '198.19.0.1', runId: over.runId || 'R1', score: value === null ? null : { value, band, weightsVersion: 'ato-weights-v1', computedMs: i }, ...over });

describe('summarizeEvents (open aggregates only)', () => {
  it('counts by type, band, histogram bucket, weights version and run, with latency percentiles', () => {
    const s = summarizeEvents([ev(1, 0, 'low'), ev(2, 10, 'low'), ev(3, 45, 'grey'), ev(4, 100, 'high'), ev(5, null, null, { type: 'MFA_CHALLENGE_ISSUED', runId: 'R2' })], { truncated: true });
    expect(s).toMatchObject({ events: 5, scored: 4, truncated: true, runs: 2, bands: { low: 2, grey: 1, high: 1 }, byType: { LOGIN_SUCCESS: 4, MFA_CHALLENGE_ISSUED: 1 }, weightsVersions: { 'ato-weights-v1': 4 } });
    expect(s.histogram).toHaveLength(10);
    expect(s.histogram.map(b => b.count)).toEqual([1, 1, 0, 0, 1, 0, 0, 0, 0, 1]);
    expect(s.histogram[9]).toMatchObject({ from: 90, to: 100 });
    expect(s.latencyMs).toEqual({ p50: 2, p95: 4, samples: 4 });
    expect(JSON.stringify(s)).not.toMatch(/SLR-X|198\.19|E1/);
  });
  it('an empty window yields zero counts and null percentiles', () => {
    const s = summarizeEvents([]);
    expect(s).toMatchObject({ events: 0, scored: 0, runs: 0, truncated: false, bands: { low: 0, grey: 0, high: 0 }, byType: {}, latencyMs: { p50: null, p95: null, samples: 0 } });
    expect(s.histogram.every(b => b.count === 0)).toBe(true);
  });
  it('reports the band bounds the scores recorded (the most common; numbers only), null without scores', () => {
    const b = (greyFrom, highFrom) => ({ greyFrom, highFrom });
    const withBands = (i, value, band, bands) => ({ ...ev(i, value, band), score: { value, band, weightsVersion: 'ato-weights-v1', computedMs: 1, bands } });
    const s = summarizeEvents([withBands(1, 10, 'low', b(31, 80)), withBands(2, 75, 'grey', b(31, 80)), withBands(3, 70, 'high', b(31, 66)), ev(4, 20, 'low')]);
    expect(s.bandBounds).toEqual({ greyFrom: 31, highFrom: 80 });
    expect(summarizeEvents([ev(1, 10, 'low')]).bandBounds).toBeNull();
    expect(summarizeEvents([]).bandBounds).toBeNull();
    // anything but finite numbers is ignored (never passed through to the open route)
    expect(summarizeEvents([withBands(1, 10, 'low', { greyFrom: '31<x>', highFrom: 80 }), withBands(2, 10, 'low', { greyFrom: 31, highFrom: 80, note: 'x' })]).bandBounds).toEqual({ greyFrom: 31, highFrom: 80 });
  });
});
