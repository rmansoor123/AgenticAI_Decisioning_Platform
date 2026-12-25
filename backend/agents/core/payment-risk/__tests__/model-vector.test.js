import { describe, it, expect } from 'vitest';
import { MODEL_FEATURE_IDS, MODEL_MISSING, MODEL_VECTOR_VERSION, toModelVector } from '../model-vector.js';
import { FEATURE_DEFS, FEATURES_VERSION, computeFeatures } from '../features.js';

describe('payments model vector (plan P4 ruling 3)', () => {
  it('every non-reserved feature in features.json order; version follows the features file', () => {
    expect(MODEL_FEATURE_IDS).toEqual(FEATURE_DEFS.filter(d => d.status !== 'reserved').map(d => d.id));
    expect(MODEL_FEATURE_IDS).toHaveLength(19);
    expect(MODEL_VECTOR_VERSION).toBe(FEATURES_VERSION);
  });
  it('a missing / non-finite signal is -1; every real signal is within [0, 1] so -1 is out of range', () => {
    const v = toModelVector({ card_velocity_h1: 0.5, card_devices_d7: null, device_cards_h24: Number.NaN });
    expect(v[0]).toBe(0.5);
    expect(v[1]).toBe(MODEL_MISSING);
    expect(v[2]).toBe(MODEL_MISSING);
    expect(v).toHaveLength(19);
    for (const d of FEATURE_DEFS) {
      if (d.transform.kind === 'lookup') for (const x of Object.values(d.transform.map)) expect(x >= 0 && x <= 1).toBe(true);
    }
    const { signal } = computeFeatures({ ts: '2026-12-10T12:00:00.000Z', amount: 1 }, {});
    for (const x of toModelVector(signal)) expect(x === MODEL_MISSING || (x >= 0 && x <= 1)).toBe(true);
  });
});
