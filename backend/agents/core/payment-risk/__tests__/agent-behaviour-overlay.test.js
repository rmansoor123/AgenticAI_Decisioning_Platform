// plan K3 Task 4 (ruling S2): the two behaviour numbers in the agent-trust overlay are small, raise-only and optional; without
// them everything is as in K2, versions included.
import { describe, it, expect } from 'vitest';
import { applyAgentOverlay, normalizeAgentTrust, AGENT_FEATURES, AGENT_WEIGHTS, AGENT_FEATURES_V2, AGENT_WEIGHTS_V1, UNAVAILABLE_TRUST } from '../agent-trust.js';
import { bandFor } from '../scorer.js';
import { BAND_RANK } from '../bands.js';
import { createRng } from '../../../../services/ato/simulator/rng.js';

const B = { greyFrom: 30, highFrom: 60, criticalFrom: 85 };
const score = (value = 10, over = {}) => ({ value, band: bandFor(value, B), floors: [], factors: [], weightsVersion: 'w', featuresVersion: 'pay-features-v1', bands: { ...B }, inputsUnavailable: [], ...over });
const trust = (over = {}) => ({ version: 'kya-verify-v1', result: 'verified', mandateCheck: 'in_scope', headroom: 0.6, operatorStanding: 'active', hijackLevel: 0, codes: ['reservation_ok'], ...over });
const NEW = ['kya_behaviour_risk', 'kya_operator_reputation'];
const WORST = { behaviourRisk: 1, operatorReputation: 1 };

describe('the files', () => {
  it('v2 is v1 plus two features; v1 weights are v0 plus theirs, at most 15 points, no new floor', () => {
    expect(AGENT_FEATURES_V2.version).toBe('pay-agent-features-v2');
    expect(AGENT_FEATURES_V2.features.slice(0, 5)).toEqual(AGENT_FEATURES.features);
    expect(AGENT_FEATURES_V2.features.slice(5).map(f => f.id)).toEqual(NEW);
    expect(AGENT_WEIGHTS_V1).toMatchObject({ version: 'agent-weights-v1', featuresVersion: 'pay-agent-features-v2', floors: AGENT_WEIGHTS.floors, behaviour: { maxPoints: 15 } });
    expect(AGENT_WEIGHTS_V1.weights).toEqual(AGENT_WEIGHTS.weights);
    expect(Object.keys(AGENT_WEIGHTS_V1.behaviour.weights)).toEqual(NEW);
    expect(Object.values(AGENT_WEIGHTS_V1.behaviour.weights).reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(15);
  });
});

describe('normalizeAgentTrust', () => {
  it('takes numbers from 0 to 1; anything else is absent and the rest is as in K2', () => {
    const k2 = JSON.stringify(normalizeAgentTrust(trust()));
    expect(normalizeAgentTrust(trust({ behaviourRisk: 0, operatorReputation: 0.25 }))).toEqual({ ...trust(), behaviourRisk: 0, operatorReputation: 0.25 });
    expect(normalizeAgentTrust(trust({ behaviourRisk: 1 }))).toEqual({ ...trust(), behaviourRisk: 1 });
    for (const bad of [undefined, null, '0.5', NaN, Infinity, -0.01, 1.01, {}, [1], true]) expect(JSON.stringify(normalizeAgentTrust(trust({ behaviourRisk: bad, operatorReputation: bad }))), String(bad)).toBe(k2);
  });
});

describe('applyAgentOverlay', () => {
  it('without a number: score, block and versions of K2', () => {
    for (const t of [trust(), UNAVAILABLE_TRUST]) expect(applyAgentOverlay(score(), t).agentTrust).toEqual({ ...t, featuresVersion: 'pay-agent-features-v1', weightsVersion: 'agent-weights-v0', baseValue: 10, baseBand: 'low' });
  });
  it('with numbers: two explained factors, the numbers and the new versions in the block', () => {
    const out = applyAgentOverlay(score(10), trust({ behaviourRisk: 0.5, operatorReputation: 0.4 }));
    expect(out).toMatchObject({ value: 17, band: 'low', floors: [] });
    expect(out.factors).toEqual([
      { feature: 'kya_behaviour_risk', family: 'kya', raw: 0.5, signal: 0.5, weight: 10, points: 5 }, { feature: 'kya_operator_reputation', family: 'kya', raw: 0.4, signal: 0.4, weight: 5, points: 2 }
    ]);
    expect(out.agentTrust).toEqual({ ...trust(), behaviourRisk: 0.5, operatorReputation: 0.4, featuresVersion: 'pay-agent-features-v2', weightsVersion: 'agent-weights-v1', baseValue: 10, baseBand: 'low' });
    expect(applyAgentOverlay(score(10), trust({ behaviourRisk: 0 }))).toMatchObject({ value: 10, factors: [], agentTrust: { weightsVersion: 'agent-weights-v1' } });
  });
  it.each([
    // base value, trust, value and band with the worst numbers
    [14, {}, 29, 'low'], [15, {}, 29, 'low'], [29, {}, 29, 'low'],
    [30, {}, 45, 'grey'], [59, {}, 74, 'high'], [80, {}, 84, 'high'], [84, {}, 84, 'high'], [85, {}, 85, 'critical'], [100, {}, 100, 'critical'],
    [19, { hijackLevel: 1 }, 29, 'low'],                       // K2 gives 29, still low
    [20, { hijackLevel: 1 }, 45, 'grey'],                      // K2 gives 30, grey without them
    [5, { hijackLevel: 2 }, 40, 'grey']                        // grey by a floor of K2
  ])('base %i with %o at the edges of the bands: %i, %s', (value, over, expected, band) => {
    const k2 = applyAgentOverlay(score(value), trust(over));
    const out = applyAgentOverlay(score(value), trust({ ...over, ...WORST }));
    expect(out).toMatchObject({ value: expected, band });
    expect(k2.band === 'low').toBe(out.band === 'low');
  });
  it('random: raise-only, at most 15 points over K2, never out of low, never into critical, input untouched', () => {
    const rng = createRng('2150:agent-behaviour'); const r = () => rng.next(); const pick = (l) => l[Math.floor(r() * l.length)];
    let raised = 0;
    for (let i = 0; i < 1000; i++) {
      const base = Object.freeze(score(Math.floor(r() * 101)));
      const t = trust({ result: pick(['verified', 'verified', 'unverified']), headroom: pick([null, 0, r()]), operatorStanding: pick(['active', 'restricted']), hijackLevel: pick([0, 0, 1, 2]) });
      const k2 = applyAgentOverlay(base, t);
      const out = applyAgentOverlay(base, Object.freeze({ ...t, behaviourRisk: r(), operatorReputation: r() }));
      const text = JSON.stringify({ base, t });
      expect(out.value, text).toBeGreaterThanOrEqual(k2.value);
      expect(out.value - k2.value, text).toBeLessThanOrEqual(15);
      expect(BAND_RANK[out.band], text).toBeGreaterThanOrEqual(BAND_RANK[k2.band]);
      if (k2.band === 'low') expect(out.band, text).toBe('low');
      expect(out.band === 'critical', text).toBe(k2.band === 'critical');
      expect(out.factors.slice(0, k2.factors.length), text).toEqual(k2.factors);
      if (out.value > k2.value) raised++;
    }
    expect(raised).toBeGreaterThan(300);
  });
});
