// Plan ATO-4 rulings 9-10: the Triton client fails OPEN with a code (never a message or a body), within a strict timeout,
// and its breaker stops calling a failing server; it never throws.
import { describe, it, expect, vi } from 'vitest';
import { createInferenceClient } from '../inference-client.js';

const okBody = (probs) => ({ outputs: [{ name: 'probabilities', datatype: 'FP32', shape: [probs.length, 2], data: probs.flatMap(p => [1 - p, p]) }] });
const res = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
const make = (fetchImpl, over = {}) => createInferenceClient({ baseUrl: 'http://localhost:8010', model: 'ato-risk-v1', fetchImpl, ...over });
const v = (n = 1) => Array.from({ length: n }, () => Array(14).fill(0.5));

describe('createInferenceClient', () => {
  it('posts a KServe v2 FP32 tensor and returns the positive-class probabilities', async () => {
    const fetchImpl = vi.fn(async () => res(200, okBody([0.2, 0.9])));
    const r = await make(fetchImpl).infer(v(2));
    expect(r).toEqual({ ok: true, probs: [0.2, 0.9] });
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe('http://localhost:8010/v2/models/ato-risk-v1/infer');
    const body = JSON.parse(init.body);
    expect(body.inputs).toEqual([{ name: 'features', shape: [2, 14], datatype: 'FP32', data: Array(28).fill(0.5) }]);
    expect(body.outputs).toEqual([{ name: 'probabilities' }]);
    expect(init.redirect).toBe('error');
  });
  it('fails open with codes: http status, bad output, network, timeout, bad input', async () => {
    expect(await make(async () => res(503, { error: 'model x is not ready: secret path /models' })).infer(v())).toEqual({ ok: false, reason: 'http_503' });
    expect(await make(async () => res(200, { outputs: [] })).infer(v())).toEqual({ ok: false, reason: 'bad_output' });
    expect(await make(async () => res(200, okBody([1.7]))).infer(v())).toEqual({ ok: false, reason: 'bad_output' });
    expect(await make(async () => { throw new Error('ECONNREFUSED 127.0.0.1:8010'); }).infer(v())).toEqual({ ok: false, reason: 'network' });
    const hang = (_u, init) => new Promise((_r, rej) => init.signal.addEventListener('abort', () => rej(Object.assign(new Error('aborted'), { name: 'AbortError' }))));
    const t0 = Date.now();
    expect(await make(hang, { timeoutMs: 30 }).infer(v())).toEqual({ ok: false, reason: 'timeout' });
    expect(Date.now() - t0).toBeLessThan(500);
    expect(await make(vi.fn()).infer([[0.1, Number.NaN]])).toEqual({ ok: false, reason: 'bad_input' });
    expect(await make(vi.fn()).infer([])).toEqual({ ok: false, reason: 'bad_input' });
  });
  it('opens the breaker after 5 failures in the window, refuses without calling, half-opens after the cooldown', async () => {
    let t = 1000;
    const fetchImpl = vi.fn(async () => res(500, {}));
    const c = make(fetchImpl, { now: () => t });
    for (let i = 0; i < 5; i++) await c.infer(v());
    expect(c.status()).toMatchObject({ state: 'OPEN', breakerOpens: 1, failed: 5, lastFailureCode: 'http_500' });
    expect(await c.infer(v())).toEqual({ ok: false, reason: 'breaker_open' });
    expect(fetchImpl).toHaveBeenCalledTimes(5);
    t += 30001;
    fetchImpl.mockImplementationOnce(async () => res(200, okBody([0.4])));
    expect(await c.infer(v())).toEqual({ ok: true, probs: [0.4] });
    expect(c.status().state).toBe('CLOSED');
  });
  it('a failed half-open probe re-opens at once', async () => {
    let t = 0;
    const c = make(async () => res(500, {}), { now: () => t });
    for (let i = 0; i < 5; i++) await c.infer(v());
    t += 30001;
    await c.infer(v());
    expect(c.status()).toMatchObject({ state: 'OPEN', breakerOpens: 2 });
  });
  it('rejects a non-http base URL or a bad model name at construction', () => {
    expect(() => createInferenceClient({ baseUrl: 'file:///etc', model: 'm', fetchImpl: vi.fn() })).toThrow(/baseUrl/);
    expect(() => createInferenceClient({ baseUrl: 'http://x', model: '../m', fetchImpl: vi.fn() })).toThrow(/model/);
  });
  it('ready() is a bounded boolean', async () => {
    expect(await make(async () => res(200, {})).ready()).toBe(true);
    expect(await make(async () => res(400, {})).ready()).toBe(false);
    expect(await make(async () => { throw new Error('x'); }).ready()).toBe(false);
  });
});
