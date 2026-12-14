// Plan ATO-4 ruling 2: the model's input is the scorer's signal vector in features.json order (reserved features excluded),
// missing = -1. The scorer hands back the signals (never stored) and an onInputs capture hook (offline parity only).
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { FEATURE_DEFS, FEATURES_VERSION } from '../features.js';
import { MODEL_FEATURE_IDS, MODEL_MISSING, MODEL_VECTOR_VERSION, toModelVector } from '../model-vector.js';
import { scoreAuthEvent } from '../score-event.js';
import { normalizeAuthEvent } from '../event-schema.js';

const W = JSON.parse(readFileSync(new URL('../../../../services/ato/config/ato-weights-v4.json', import.meta.url), 'utf8'));

describe('model vector', () => {
  it('lists every non-reserved feature in file order (14 today; campaign_infra is reserved)', () => {
    expect(MODEL_FEATURE_IDS).toEqual(FEATURE_DEFS.filter(d => d.status !== 'reserved').map(d => d.id));
    expect(MODEL_FEATURE_IDS).toHaveLength(14);
    expect(MODEL_FEATURE_IDS).not.toContain('campaign_infra');
    expect(Object.isFrozen(MODEL_FEATURE_IDS)).toBe(true);
    expect(MODEL_VECTOR_VERSION).toBe(FEATURES_VERSION);
    expect(MODEL_MISSING).toBe(-1);
  });
  it('maps null, undefined and non-finite signals to -1 and keeps zeros', () => {
    const signal = Object.fromEntries(MODEL_FEATURE_IDS.map((id, i) => [id, i === 0 ? 0 : i === 1 ? null : i === 2 ? Number.NaN : i === 3 ? undefined : 0.5]));
    const v = toModelVector(signal);
    expect(v.slice(0, 5)).toEqual([0, -1, -1, -1, 0.5]);
    expect(v).toHaveLength(14);
    expect(toModelVector(null)).toEqual(Array(14).fill(-1));
  });
});

describe('scoreAuthEvent hands back signals and inputs (never stored)', () => {
  const history = {
    device: async () => null, session: async () => null, previousSession: async () => null, ipReputation: async () => ({ networkType: 'vpn', abuseScore: 70 }),
    identity: async () => ({ mfa: { enabled: true, method: 'sms' } }), loginHours: async () => [], countChanges: async () => 0, externalSignals: async () => 0, countEvents: async () => 0
  };
  const event = { eventId: 'E1', type: 'LOGIN_SUCCESS', deviceId: 'D1', sessionId: 'S1', ip: '198.51.100.7', geo: null, ts: '2026-12-01T10:00:00.000Z' };
  it('returns signal equal to the features the score was computed from; onInputs gets the gathered inputs once', async () => {
    const seen = [];
    const inputs = [];
    const s = await scoreAuthEvent({ event, accountId: 'A1', history, weights: W, onFeatures: (f) => seen.push(f), onInputs: (i) => inputs.push(i) });
    expect(s.signal).toBe(seen[0].signal);
    expect(s.signal.network_risk).toBe(0.5);
    expect(inputs).toHaveLength(1);
    expect(inputs[0].ipRep).toEqual({ networkType: 'vpn', abuseScore: 70 });
    expect(inputs[0].identity).toEqual({ mfa: { enabled: true, method: 'sms' } });
  });
});

describe('normalizeAuthEvent returns the fingerprint beside the event (ruling 13)', () => {
  it('fingerprint is returned but never part of the stored event', () => {
    const n = normalizeAuthEvent({ schemaVersion: 1, eventId: 'E1', type: 'LOGIN_SUCCESS', accountId: 'A1', simulated: true, runId: 'R1', ts: '2026-12-01T10:00:00.000Z', deviceFingerprint: 'fp:abc' });
    expect(n.ok).toBe(true);
    expect(n.fingerprint).toBe('fp:abc');
    expect(JSON.stringify(n.event)).not.toContain('fp:abc');
    expect(normalizeAuthEvent({ schemaVersion: 1, eventId: 'E2', type: 'LOGIN_SUCCESS', accountId: 'A1', simulated: true, runId: 'R1', ts: '2026-12-01T10:00:00.000Z' }).fingerprint).toBeNull();
  });
});
