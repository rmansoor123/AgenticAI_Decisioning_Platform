// Plan P4 ruling 4, layer 1 (Node side): every committed fixture case recomputes EXACTLY from its exported event and inputs;
// a features.js change makes the fixture stale and this test fails until the fixture is regenerated.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { computeFeatures, FEATURES_VERSION } from '../../../agents/core/payment-risk/features.js';
import { toModelVector, MODEL_FEATURE_IDS } from '../../../agents/core/payment-risk/model-vector.js';
import { FIXTURE_PATH, buildParityCases, EDGE_CASES, exportEvent, exportInputs } from '../parity-fixture.js';
import { PATTERNS } from '../../../services/payments/simulator/plan.js';

const fixture = JSON.parse(readFileSync(FIXTURE_PATH, 'utf8'));

describe('Node <-> Python feature parity fixture', () => {
  it('is current: version, feature ids, size and coverage', () => {
    expect(fixture.featuresVersion).toBe(FEATURES_VERSION);
    expect(fixture.featureIds).toEqual(MODEL_FEATURE_IDS);
    expect(fixture.cases.length).toBeGreaterThanOrEqual(120);
    const kinds = new Set(fixture.cases.map(c => c.kind));
    for (const p of PATTERNS) expect(kinds.has(`pattern:${p}`), p).toBe(true);
    expect(kinds.has('benign')).toBe(true);
    expect(fixture.cases.filter(c => c.kind.startsWith('edge:')).length).toBe(EDGE_CASES.length);
    // every feature is null somewhere and > 0 somewhere (non-vacuous coverage of each branch)
    // account_history_d90 is a count that is never null (features.js:80); every other feature is missing somewhere
    const NEVER_NULL = new Set(['account_history_d90']);
    for (const [j, id] of MODEL_FEATURE_IDS.entries()) {
      if (!NEVER_NULL.has(id)) expect(fixture.cases.some(c => c.vector[j] === -1), `${id} missing somewhere`).toBe(true);
      expect(fixture.cases.some(c => c.vector[j] > 0), `${id} positive somewhere`).toBe(true);
    }
  });
  it('A3: the fan-out edge case puts each velocity count strictly inside its ramp (a wrong ramp end changes it)', () => {
    const c = fixture.cases.find(x => x.id === 'edge-velocity_fanout_mid_ramp');
    expect(c).toBeTruthy();
    for (const id of ['device_cards_h24', 'ip_cards_h1', 'bin_small_m15', 'small_device_h1', 'card_devices_d7']) {
      expect(c.signal[id] > 0 && c.signal[id] < 1, id).toBe(true);
    }
    expect(fixture.cases.some(x => x.signal.device_cards_h24 > 0 && x.signal.device_cards_h24 < 1)).toBe(true);
  });
  it('every case recomputes exactly from its exported event and inputs', () => {
    expect(fixture.cases.length).toBeGreaterThan(0);
    for (const c of fixture.cases) {
      const { signal } = computeFeatures(c.event, c.inputs);
      expect(signal, c.id).toEqual(c.signal);
      expect(toModelVector(signal), c.id).toEqual(c.vector);
    }
  });
  it('the export views drop everything the features do not read (no token, last 4, merchant, raw ip, label)', () => {
    const e = exportEvent({ checkoutId: 'CHK-1', ts: '2026-12-10T12:00:00.000Z', accountId: 'BYR-AAAA', merchantId: 'SLR-1', card: { token: 'ctok_x', fingerprint: 'cfp_x', bin: '990001', last4: '1234' }, deviceKey: 'dvk_x', ipKey: 'ipk_x', amount: 5, pattern: 'card_testing' });
    expect(JSON.stringify(e)).not.toMatch(/ctok_|1234|SLR-|card_testing/);
    const i = exportInputs({ byCard: [{ ts: '2026-12-10T11:00:00.000Z', checkoutId: 'CHK-0', accountId: 'BYR-AAAA', cardFingerprint: 'cfp_x', deviceKey: 'dvk_x', ipKey: 'ipk_x', bin: '990001', shippingHash: null, amount: 1, issuer: null, last4: '1234' }], linkage: { linked: true }, truncated: [], unavailable: [] });
    expect(JSON.stringify(i)).not.toMatch(/1234/);
    expect(i.linkage).toEqual({ linked: true });
  });
  it('regenerating on the parity seed reproduces the committed replay cases (deterministic capture)', async () => {
    const again = await buildParityCases({ seed: fixture.seed, perPattern: fixture.perPattern, benign: fixture.benign });
    expect(again.length).toBeGreaterThan(0);
    expect(again.map(c => [c.id, c.vector])).toEqual(fixture.cases.filter(c => !c.kind.startsWith('edge:')).map(c => [c.id, c.vector]));
  }, 120000);
});
