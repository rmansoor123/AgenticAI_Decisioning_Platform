// Plan ATO-4 ruling 12: PSI over fixed bins (the Python trainer uses the same bin rules for the reference shares).
import { describe, it, expect } from 'vitest';
import { featureBin, scoreBin, shares, psi, driftReport, DRIFT_MIN_SAMPLES } from '../drift.js';

describe('drift', () => {
  it('bins exactly like ato_train.py (shared vectors)', () => {
    expect([-1, 0, 0.1, 0.25, 0.26, 0.5, 0.75, 0.76, 1].map(featureBin)).toEqual([0, 1, 2, 2, 3, 3, 4, 5, 5]);
    expect([0, 9, 10, 99, 100].map(scoreBin)).toEqual([0, 0, 1, 9, 9]);
    expect([NaN, undefined, Infinity].map(scoreBin)).toEqual([0, 0, 0]);
  });
  it('psi is 0 for identical shares and grows with the shift', () => {
    const e = [0.5, 0.5];
    expect(psi(e, e)).toBe(0);
    expect(psi(e, [0.6, 0.4])).toBeGreaterThan(0.01);
    expect(psi(e, [0.99, 0.01])).toBeGreaterThan(psi(e, [0.6, 0.4]));
    expect(Number.isFinite(psi([1, 0], [0, 1]))).toBe(true);   // epsilon floor
  });
  it('driftReport: insufficient below the minimum; otherwise per-feature and score PSI with levels', () => {
    const reference = { features: { a: { expected: shares([0.1, 0.1, 0.9, 0.9], featureBin, 6) } }, score: { expected: shares([5, 5, 95, 95], scoreBin, 10) } };
    expect(driftReport({ reference, featureIds: ['a'], vectors: [[0.1]], scores: [5] }).status).toBe('insufficient');
    const n = DRIFT_MIN_SAMPLES;
    const same = driftReport({ reference, featureIds: ['a'], vectors: Array.from({ length: n }, (_, i) => [i % 2 ? 0.1 : 0.9]), scores: Array.from({ length: n }, (_, i) => (i % 2 ? 5 : 95)) });
    expect(same).toMatchObject({ status: 'ok', samples: n, features: [{ id: 'a', level: 'ok' }], score: { level: 'ok' } });
    const shifted = driftReport({ reference, featureIds: ['a'], vectors: Array.from({ length: n }, () => [-1]), scores: Array.from({ length: n }, () => 55) });
    expect(shifted.features[0].level).toBe('alert');
    expect(shifted.score.level).toBe('alert');
  });
});
