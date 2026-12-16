// Task 2 (rulings 10, 11): versioned weights, bands, raise-only floors.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { validateWeights, bandFor, scoreFeatures, valueAndBand } from '../scorer.js';
import { FEATURE_IDS } from '../features.js';

const V0 = JSON.parse(readFileSync(new URL('../weights/pay-weights-v0.json', import.meta.url), 'utf8'));
const zero = () => Object.fromEntries(FEATURE_IDS.map(id => [id, null]));

describe('weights', () => {
  it('v0 validates and names every feature', () => {
    expect(validateWeights(V0).version).toBe('pay-weights-v0');
    expect(Object.keys(V0.weights).sort()).toEqual([...FEATURE_IDS].sort());
  });
  it('rejects unknown or missing features, negative weights, unordered bands, bad floors and another features version', () => {
    const w = () => structuredClone(V0);
    const bad = [
      (x) => { x.weights.pan = 1; }, (x) => { delete x.weights.card_type; }, (x) => { x.weights.card_type = -1; },
      (x) => { x.bands = { greyFrom: 60, highFrom: 30, criticalFrom: 85 }; }, (x) => { x.bands.criticalFrom = 101; },
      (x) => { x.floors = [{ feature: 'card_type', rawGte: 1, band: 'low' }]; }, (x) => { x.floors = [{ feature: 'nope', rawGte: 1, band: 'high' }]; },
      (x) => { x.featuresVersion = 'pay-features-v0'; }, (x) => { x.version = ''; }
    ];
    for (const mutate of bad) { const x = w(); mutate(x); expect(() => validateWeights(x)).toThrow(); }
  });
});

describe('scoreFeatures', () => {
  const W = { version: 't', featuresVersion: 'pay-features-v1', bands: { greyFrom: 30, highFrom: 60, criticalFrom: 85 }, weights: Object.fromEntries(FEATURE_IDS.map(id => [id, 10])), floors: [{ feature: 'device_cards_h24', rawGte: 6, band: 'high' }] };
  it('bands by thresholds', () => {
    expect([0, 29, 30, 59, 60, 84, 85, 100].map(v => bandFor(v, W.bands))).toEqual(['low', 'low', 'grey', 'grey', 'high', 'high', 'critical', 'critical']);
  });
  it('sums weight x signal, rounds half up, caps at 100 and keeps the top 8 factors sorted', () => {
    const signal = zero(); const raw = zero();
    for (const id of FEATURE_IDS) { signal[id] = 1; raw[id] = 1; }
    const s = scoreFeatures({ raw, signal }, W);
    expect(s.value).toBe(100);
    expect(s.factors).toHaveLength(8);
    const one = zero(); one.card_type = 0.25;
    expect(scoreFeatures({ raw: zero(), signal: one }, W).value).toBe(3);    // 2.5 -> 3 (half up)
  });
  it('a floor raises the band and never lowers it', () => {
    const raw = zero(); raw.device_cards_h24 = 6;
    const low = scoreFeatures({ raw, signal: zero() }, W);
    expect(low).toMatchObject({ value: 0, band: 'high', floors: ['floor:device_cards_h24:high'] });
    const signal = zero(); for (const id of FEATURE_IDS) signal[id] = 1;
    expect(scoreFeatures({ raw, signal }, W).band).toBe('critical');
  });
});

describe('valueAndBand (pure; imported by calibration)', () => {
  const W = { version: 't', featuresVersion: 'pay-features-v1', bands: { greyFrom: 30, highFrom: 60, criticalFrom: 85 }, weights: Object.fromEntries(FEATURE_IDS.map(id => [id, 10])), floors: [{ feature: 'device_cards_h24', rawGte: 6, band: 'high' }] };
  it('pins its output on a fixed input and does not mutate its arguments', () => {
    const raw = zero(); const signal = zero();
    signal.device_cards_h24 = 1; raw.device_cards_h24 = 7;
    signal.card_type = 0.25; raw.card_type = 'debit';
    signal.network_risk = 0.5; raw.network_risk = 'vpn';
    const before = JSON.stringify({ raw, signal, W });
    const out = valueAndBand({ raw, signal }, W);
    expect(out).toEqual({
      value: 18, band: 'high', floors: ['floor:device_cards_h24:high'],
      factors: [
        { feature: 'device_cards_h24', raw: 7, signal: 1, weight: 10, points: 10 },
        { feature: 'network_risk', raw: 'vpn', signal: 0.5, weight: 10, points: 5 },
        { feature: 'card_type', raw: 'debit', signal: 0.25, weight: 10, points: 2.5 }
      ]
    });
    expect(JSON.stringify({ raw, signal, W })).toBe(before);
    expect(scoreFeatures({ raw, signal }, W)).toEqual(out);
  });
});
