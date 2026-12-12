import { describe, it, expect } from 'vitest';
import { ATO_WEIGHTS, createAtoScorer } from '../scoring.js';

describe('ATO scoring wiring', () => {
  it('loads and validates the versioned weights', () => {
    expect(ATO_WEIGHTS.version).toBe('ato-weights-v1');
    expect(ATO_WEIGHTS.featuresVersion).toBe('ato-features-v1');
    expect(ATO_WEIGHTS.weights.campaign_infra).toBe(0);
  });
  it('bands come from the ThresholdManager values, falling back to 31/66', () => {
    expect(createAtoScorer({ getThresholds: () => ({ AUTO_APPROVE_MAX_RISK: 30, AUTO_REJECT_MIN_RISK: 80, ESCALATE_MIN_RISK: 60 }) }).bands()).toEqual({ greyFrom: 31, highFrom: 80 });
    expect(createAtoScorer({ getThresholds: () => { throw new Error('db down'); } }).bands()).toEqual({ greyFrom: 31, highFrom: 66 });
  });
});
