import { describe, it, expect } from 'vitest';
import { DEFAULT_BANDS, bandsFromThresholds, bandFor, scoreFeatures, validateWeights } from '../scorer.js';
import { FEATURE_DEFS } from '../features.js';

const W = {
  version: 'test-weights', featuresVersion: 'ato-features-v1',
  weights: { device_new: 20, device_untrusted: 15, travel_kmh: 25, network_risk: 15, ip_abuse: 10, login_hour_deviation: 8, fail_velocity_account: 15, fail_velocity_ip: 15, fail_velocity_device: 10, mfa_method: 5, recent_sensitive_changes: 12, action_sensitivity: 10, session_mismatch: 25, external_restriction_7d: 8, campaign_infra: 0 },
  critical: [{ feature: 'travel_kmh', rawGte: 1000 }, { feature: 'session_mismatch', rawEq: 'device' }]
};
const blank = () => Object.fromEntries(Object.keys(W.weights).map(k => [k, null]));

describe('bands', () => {
  it('derive from ThresholdManager values with the agent fallbacks (31/66)', () => {
    expect(DEFAULT_BANDS).toEqual({ greyFrom: 31, highFrom: 66 });
    expect(bandsFromThresholds({ AUTO_APPROVE_MAX_RISK: 30, AUTO_REJECT_MIN_RISK: 80 })).toEqual({ greyFrom: 31, highFrom: 80 });
    expect(bandsFromThresholds({})).toEqual({ greyFrom: 31, highFrom: 66 });
    expect(bandsFromThresholds({ AUTO_APPROVE_MAX_RISK: null, AUTO_REJECT_MIN_RISK: '70' })).toEqual({ greyFrom: 31, highFrom: 66 });
    expect(bandsFromThresholds({ AUTO_APPROVE_MAX_RISK: 70, AUTO_REJECT_MIN_RISK: 60 })).toEqual({ greyFrom: 31, highFrom: 66 });   // inverted -> fallback
    expect(bandsFromThresholds(undefined)).toEqual({ greyFrom: 31, highFrom: 66 });
  });
  it('band edges', () => {
    const b = DEFAULT_BANDS;
    expect([30, 31, 65, 66].map(s => bandFor(s, false, b))).toEqual(['low', 'grey', 'grey', 'high']);
    expect(bandFor(5, true, b)).toBe('high');
  });
});

describe('scoreFeatures', () => {
  it('weighted sum, rounded, with factors sorted by points', () => {
    const signal = { ...blank(), device_new: 1, network_risk: 0.7, ip_abuse: 0.5, fail_velocity_account: 0 };
    const raw = { ...blank(), device_new: 1, network_risk: 'hosting', ip_abuse: 70, fail_velocity_account: { m15: 0, h1: 0, h24: 0 } };
    const s = scoreFeatures({ raw, signal }, W, DEFAULT_BANDS);
    expect(s.value).toBe(36);   // 20 + 10.5 + 5 = 35.5 -> 36
    expect(s.band).toBe('grey');
    expect(s.critical).toEqual([]);
    expect(s.factors.map(f => [f.feature, f.points])).toEqual([['device_new', 20], ['network_risk', 10.5], ['ip_abuse', 5]]);
  });
  it('a critical factor forces high; the sum is capped at 100', () => {
    const s = scoreFeatures({ raw: { ...blank(), travel_kmh: 1374.3 }, signal: { ...blank(), travel_kmh: 1 } }, W, DEFAULT_BANDS);
    expect(s).toMatchObject({ value: 25, band: 'high', critical: ['travel_kmh'] });
    const all = Object.fromEntries(Object.keys(W.weights).map(k => [k, 1]));
    expect(scoreFeatures({ raw: all, signal: all }, W).value).toBe(100);
  });
  it('the worked LOGIN_SUCCESS example scores 71 (high via impossible travel)', () => {
    const signal = { ...blank(), device_new: 1, device_untrusted: 0, travel_kmh: 1, network_risk: 0.7, ip_abuse: 0.5, login_hour_deviation: 1, fail_velocity_account: 0, fail_velocity_ip: 0, fail_velocity_device: 0, mfa_method: 0.4, recent_sensitive_changes: 0, action_sensitivity: 0, external_restriction_7d: 0 };
    const s = scoreFeatures({ raw: { ...blank(), travel_kmh: 1374.3 }, signal }, W, DEFAULT_BANDS);
    expect(s.value).toBe(71);   // 20 + 25 + 10.5 + 5 + 8 + 2 = 70.5 -> 71
    expect(s.band).toBe('high');
  });
  it('validateWeights rejects unknown features, negative weights, a version mismatch and missing features', () => {
    expect(validateWeights(W, FEATURE_DEFS)).toBe(W);
    expect(() => validateWeights({ ...W, weights: { ...W.weights, nope: 1 } }, FEATURE_DEFS)).toThrow(/unknown feature/);
    expect(() => validateWeights({ ...W, weights: { ...W.weights, ip_abuse: -1 } }, FEATURE_DEFS)).toThrow(/weight/);
    expect(() => validateWeights({ ...W, featuresVersion: 'v0' }, FEATURE_DEFS)).toThrow(/featuresVersion/);
    // ato-features-v2 keeps every feature id, signal range and transform of v1 (only travel_kmh is null more often), so
    // weights built for v1 stay valid (features.json weightsCompatibleWith)
    expect(validateWeights({ ...W, featuresVersion: 'ato-features-v1' }, FEATURE_DEFS).featuresVersion).toBe('ato-features-v1');
    expect(validateWeights({ ...W, featuresVersion: 'ato-features-v2' }, FEATURE_DEFS).featuresVersion).toBe('ato-features-v2');
    const { device_new, ...missing } = W.weights;
    expect(() => validateWeights({ ...W, weights: missing }, FEATURE_DEFS)).toThrow(/missing weight/);
    expect(() => validateWeights({ ...W, critical: [{ feature: 'nope', rawGte: 1 }] }, FEATURE_DEFS)).toThrow(/critical/);
  });
  it('rounds half up and never returns a non-finite score', () => {
    const w = { ...W, weights: { ...W.weights, ip_abuse: 5 }, critical: [] };
    const s = scoreFeatures({ raw: { ...blank(), ip_abuse: 90 }, signal: { ...blank(), ip_abuse: 0.5 } }, w);   // 2.5 -> 3
    expect(s.value).toBe(3);
    const w2 = { ...W, weights: { ...W.weights, ip_abuse: 141 }, critical: [] };
    expect(scoreFeatures({ raw: { ...blank(), ip_abuse: 90 }, signal: { ...blank(), ip_abuse: 0.5 } }, w2).value).toBe(71);   // 70.5 -> 71
    const nan = scoreFeatures({ raw: { ...blank(), travel_kmh: NaN, device_new: 1 }, signal: { ...blank(), travel_kmh: NaN, device_new: 1 } }, W);
    expect(nan.value).toBe(20);
    expect(Number.isInteger(nan.value)).toBe(true);
    expect(nan.band).toBe('low');
    expect(nan.factors.map(f => f.feature)).toEqual(['device_new']);
  });
});
