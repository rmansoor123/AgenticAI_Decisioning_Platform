import { describe, it, expect, vi } from 'vitest';
import { ModelScorer, lookupBackend, tritonBackend, scoreFromProbability, modelBandFor, createTritonModelScorer } from '../model/model-scorer.js';
import { loadModelMeta, STAGING_DIR } from '../model/model-meta.js';
import { MODEL_FEATURE_IDS } from '../../../agents/core/payment-risk/model-vector.js';

const meta = loadModelMeta(STAGING_DIR);
const signal = Object.fromEntries(MODEL_FEATURE_IDS.map((id, i) => [id, i % 3 === 0 ? null : 0.25]));

describe('ModelScorer', () => {
  it('scores with Node rounding parity and bands from meta', async () => {
    expect(scoreFromProbability(0.12345)).toBe(Math.floor(Math.fround(0.12345) * 100 + 0.5));
    expect(modelBandFor(meta.bands.highFrom, meta.bands)).toBe('high');
    expect(modelBandFor(meta.bands.greyFrom - 1, meta.bands)).toBe('low');
    const s = new ModelScorer({ meta, backend: lookupBackend(new Map([['CHK-1', 0.97]])) });
    const r = await s.score({ signal, checkoutId: 'CHK-1' });
    expect(r).toMatchObject({ version: 'pay-risk-v1', value: 97, status: 'ok', reason: null });
    expect(Object.keys(r).sort()).toEqual(['band', 'ms', 'reason', 'status', 'value', 'version']);
  });
  it('the vector sent is the core model vector (missing = -1)', async () => {
    const predict = vi.fn(async () => ({ ok: true, probs: [0.5] }));
    await new ModelScorer({ meta, backend: { kind: 'x', predict } }).score({ signal, checkoutId: 'CHK-2' });
    expect(predict.mock.calls[0][0][0][0]).toBe(-1);
    expect(predict.mock.calls[0][0][0]).toHaveLength(MODEL_FEATURE_IDS.length);
  });
  it('fails open with a code only: timeout, backend failure, bad output, a throw', async () => {
    const slow = new ModelScorer({ meta, timeoutMs: 5, backend: { kind: 'x', predict: () => new Promise(r => setTimeout(() => r({ ok: true, probs: [0.9] }), 200)) } });
    expect(await slow.score({ signal, checkoutId: 'C' })).toMatchObject({ status: 'unavailable', reason: 'timeout', value: null, band: null });
    const down = new ModelScorer({ meta, backend: { kind: 'x', predict: async () => ({ ok: false, reason: 'breaker_open' }) } });
    expect(await down.score({ signal })).toMatchObject({ reason: 'breaker_open' });
    const weird = new ModelScorer({ meta, backend: { kind: 'x', predict: async () => ({ ok: false, reason: 'secret 10.0.0.1 leaked' }) } });
    expect(await weird.score({ signal })).toMatchObject({ reason: 'backend_error' });
    const nan = new ModelScorer({ meta, backend: { kind: 'x', predict: async () => ({ ok: true, probs: [Number.NaN] }) } });
    expect(await nan.score({ signal })).toMatchObject({ reason: 'bad_output' });
    const boom = new ModelScorer({ meta, backend: { kind: 'x', predict: async () => { throw Object.assign(new Error('BYR-SECRET'), { code: 'ECONNRESET' }); } } });
    const r = await boom.score({ signal });
    expect(r.status).toBe('unavailable');
    expect(JSON.stringify(r)).not.toMatch(/BYR-/);
    expect(boom.status().unavailable).toBe(1);
  });
  it('drift is insufficient below 200 samples, then reports PSI per feature and for the score; window bounded', async () => {
    const s = new ModelScorer({ meta, windowSize: 250, backend: lookupBackend(new Map(Array.from({ length: 300 }, (_, i) => [`C${i}`, (i % 100) / 100]))) });
    expect(s.drift().status).toBe('insufficient');
    for (let i = 0; i < 300; i++) await s.score({ signal, checkoutId: `C${i}` });
    const d = s.drift();
    expect(d.status).toBe('ok');
    expect(d.samples).toBe(250);
    expect(d.features.map(f => f.id)).toEqual(MODEL_FEATURE_IDS);
    expect(['ok', 'warn', 'alert']).toContain(d.score.level);
  });
  it('the Triton scorer posts the meta tensor names to TRITON_URL with the clamped timeout', async () => {
    const fetchImpl = vi.fn(async (url, init) => ({ ok: true, status: 200, json: async () => ({ outputs: [{ name: 'probabilities', data: [0.2, 0.8] }] }), body: null }));
    const s = createTritonModelScorer({ env: { TRITON_URL: 'http://localhost:8010', PAYMENTS_MODEL_TIMEOUT_MS: '9999' }, meta, fetchImpl });
    expect(s.timeoutMs).toBe(200);
    const r = await s.score({ signal, checkoutId: 'CHK-3' });
    expect(r).toMatchObject({ status: 'ok', value: 80 });
    expect(fetchImpl.mock.calls[0][0]).toBe('http://localhost:8010/v2/models/pay-risk-v1/infer');
    expect(JSON.parse(fetchImpl.mock.calls[0][1].body).inputs[0].name).toBe('features');
    expect(() => createTritonModelScorer({ env: {}, meta, fetchImpl })).toThrow(/triton_url_missing/);
    expect(tritonBackend({ infer: async () => ({ ok: true, probs: [0.1] }), status: () => ({ state: 'CLOSED' }) }).kind).toBe('triton');
  });
});
