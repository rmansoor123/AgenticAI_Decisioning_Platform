// Plan ATO-4 ruling 3: the committed parity fixture (also read by the Python pytest) is faithful to the production scoring
// path, deterministic, and not vacuous. A features.js change makes this fail until the fixture is regenerated
// (node backend/evaluation/ato/parity-fixture.js --write), after which the Python test must match it too.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { computeFeatures, FEATURES_VERSION, SCORED_TYPES } from '../../../agents/core/account-security/features.js';
import { MODEL_FEATURE_IDS, toModelVector } from '../../../agents/core/account-security/model-vector.js';
import { buildParityFixture, PARITY_FIXTURE_URL, EDGE_CASES, tokenizeCase } from '../parity-fixture.js';
import { PARITY_SEED, TRAINING_SPLITS, BENCHMARK_SEEDS, BOOST_SEEDS, CALIBRATION_SEEDS_USED } from '../seeds.js';

const fixture = JSON.parse(readFileSync(PARITY_FIXTURE_URL, 'utf8'));

describe('feature parity fixture', () => {
  it('matches this features.json version and the model feature order', () => {
    expect(fixture.featuresVersion).toBe(FEATURES_VERSION);
    expect(fixture.modelFeatureIds).toEqual([...MODEL_FEATURE_IDS]);
    expect(fixture.missing).toBe(-1);
  });
  it('missing is -1 because no feature value can be negative', () => {
    for (const c of fixture.cases) for (const id of MODEL_FEATURE_IDS) {
      const v = c.signal[id];
      if (typeof v === 'number') expect(v, `${c.name} ${id}`).toBeGreaterThanOrEqual(0);
    }
    for (const c of fixture.cases) for (const v of c.vector) expect(v === -1 || (v >= 0 && v <= 1), c.name).toBe(true);
  });
  it('every case recomputes exactly (signals and vector) from its tokenised event and inputs', () => {
    for (const c of fixture.cases) {
      const { signal } = computeFeatures(c.event, c.inputs);
      expect(signal, c.name).toEqual(c.signal);
      expect(toModelVector(signal), c.name).toEqual(c.vector);
    }
  });
  it('is not vacuous: >= 120 replay cases + the edge cases, every scored type, every feature non-null and null somewhere', () => {
    const replay = fixture.cases.filter(c => c.name.startsWith('replay:'));
    expect(replay.length).toBeGreaterThanOrEqual(120);
    expect(fixture.cases.filter(c => c.name.startsWith('edge:'))).toHaveLength(EDGE_CASES.length);
    expect(new Set(replay.map(c => c.event.type))).toEqual(SCORED_TYPES);
    for (const id of MODEL_FEATURE_IDS) {
      expect(fixture.cases.some(c => typeof c.signal[id] === 'number' && c.signal[id] > 0), id).toBe(true);
      if (id !== 'action_sensitivity') expect(fixture.cases.some(c => c.signal[id] === null), id).toBe(true);   // action_sensitivity is never null by construction
    }
  });
  it('carries no simulator id, IP or fingerprint (tokenised placeholders only)', () => {
    const s = JSON.stringify(fixture);
    expect(s).not.toMatch(/SLR-|SES-|AEV-|fp:|\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b|btok_|@example\.test/);
    const t = tokenizeCase({ event: { type: 'X', ip: '10.0.0.1', deviceId: 'abc', sessionId: 'SES-1' }, inputs: { session: { ip: '10.0.0.1', deviceId: 'zzz' } } });
    expect(t.event.ip).toBe(t.inputs.session.ip);          // equality kept
    expect(t.event.deviceId).not.toBe(t.inputs.session.deviceId);
  });
  it('is deterministic: rebuilding gives the committed file', async () => {
    expect(JSON.parse(JSON.stringify(await buildParityFixture()))).toEqual(fixture);
  }, 60000);
  it('seed sets are pairwise disjoint and disjoint from the calibration seeds already used', () => {
    const sets = [[PARITY_SEED], ...Object.values(TRAINING_SPLITS).map(s => s.seeds), BENCHMARK_SEEDS, BOOST_SEEDS, CALIBRATION_SEEDS_USED];
    const union = new Set(sets.flat());
    expect(union.size).toBe(sets.reduce((n, s) => n + new Set(s).size, 0));
    expect(Object.isFrozen(CALIBRATION_SEEDS_USED)).toBe(true);
  });
});
