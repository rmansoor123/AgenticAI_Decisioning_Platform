// Plan ATO-4 rulings 10, 12: the scorer fails open with a code, bands with meta.bands, keeps a bounded window for drift
// (vectors and scores only: no ids), and the committed meta.json is valid for this features.json.
import { describe, it, expect, vi } from 'vitest';
import { MODEL_FEATURE_IDS } from '../../../agents/core/account-security/model-vector.js';
import { FEATURES_VERSION } from '../../../agents/core/account-security/features.js';
import { loadModelMeta, validateModelMeta } from '../model/model-meta.js';
import { ModelScorer, scoreFromProbability, modelBandFor, lookupBackend, tritonBackend } from '../model/model-scorer.js';

const meta = loadModelMeta();
const signal = Object.fromEntries(MODEL_FEATURE_IDS.map(id => [id, 0.5]));

describe('meta.json (committed by Task 4)', () => {
  it('is valid for this features.json and frozen', () => {
    expect(meta.featuresVersion).toBe(FEATURES_VERSION);
    expect(meta.featureIds).toEqual([...MODEL_FEATURE_IDS]);
    expect(meta.input).toEqual({ name: 'features', datatype: 'FP32', dims: [-1, 14] });
    expect(Object.isFrozen(meta.bands)).toBe(true);
    expect(meta.sha256).toMatch(/^[0-9a-f]{64}$/);
  });
  it('validateModelMeta rejects drifted features and broken bands', () => {
    expect(() => validateModelMeta({ ...meta, featuresVersion: 'ato-features-v0' })).toThrow(/features_version/);
    expect(() => validateModelMeta({ ...meta, featureIds: [...meta.featureIds].reverse() })).toThrow(/feature_ids/);
    expect(() => validateModelMeta({ ...meta, bands: { greyFrom: 80, highFrom: 40 } })).toThrow(/bands/);
    expect(() => validateModelMeta({ ...meta, reference: { ...meta.reference, score: { expected: [1] } } })).toThrow(/reference/);
  });
});

describe('ModelScorer', () => {
  it('scores half up and bands with meta.bands', async () => {
    expect([0.004, 0.005, 0.994, 0.995].map(scoreFromProbability)).toEqual([0, 0, 99, 100]);   // float32 parity: fround(0.005) < 0.005
    expect(modelBandFor(meta.bands.highFrom, meta.bands)).toBe('high');
    const s = new ModelScorer({ meta, backend: lookupBackend(new Map([['E1', 0.995]])) });
    expect(await s.score({ signal, eventId: 'E1' })).toMatchObject({ version: 'ato-risk-v1', value: 100, band: 'high', status: 'ok', reason: null });
  });
  it('fails open: backend failure, timeout, missing probability, a throwing backend -> unavailable with a code', async () => {
    const failing = new ModelScorer({ meta, backend: { kind: 'triton', predict: async () => ({ ok: false, reason: 'http_503' }) } });
    expect(await failing.score({ signal })).toMatchObject({ status: 'unavailable', reason: 'http_503', value: null, band: null });
    const hung = new ModelScorer({ meta, timeoutMs: 20, backend: { kind: 'triton', predict: () => new Promise(() => {}) } });
    expect(await hung.score({ signal })).toMatchObject({ status: 'unavailable', reason: 'timeout' });
    const missing = new ModelScorer({ meta, backend: lookupBackend(new Map()) });
    expect(await missing.score({ signal, eventId: 'NOPE' })).toMatchObject({ status: 'unavailable', reason: 'not_scored' });
    const odd = new ModelScorer({ meta, backend: { kind: 'triton', predict: async () => ({ ok: false, reason: 'secret 10.0.0.1 leaked' }) } });
    expect(await odd.score({ signal })).toMatchObject({ status: 'unavailable', reason: 'backend_error' });
    const throwing = new ModelScorer({ meta, backend: { kind: 'triton', predict: async () => { throw new Error('boom with secret text'); } } });
    const r = await throwing.score({ signal });
    expect(r).toMatchObject({ status: 'unavailable', reason: 'error' });
    expect(JSON.stringify(r)).not.toContain('secret');
  });
  it('tritonBackend passes the vector through the client; the window keeps vectors and scores only, bounded', async () => {
    const client = { infer: vi.fn(async (vs) => ({ ok: true, probs: vs.map(() => 0.3) })), ready: async () => true, status: () => ({ state: 'CLOSED' }) };
    const s = new ModelScorer({ meta, backend: tritonBackend(client), windowSize: 3 });
    for (let i = 0; i < 5; i++) await s.score({ signal, eventId: `E${i}` });
    expect(client.infer.mock.calls[0][0]).toEqual([MODEL_FEATURE_IDS.map(() => 0.5)]);
    expect(s.status()).toMatchObject({ version: 'ato-risk-v1', backend: 'triton', scored: 5, unavailable: 0, windowSamples: 3, breaker: 'CLOSED' });
    expect(JSON.stringify(s.drift())).not.toMatch(/E\d/);
    expect(s.drift().status).toBe('insufficient');
  });
});
