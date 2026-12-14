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

describe('createInferenceClient hardening', () => {
  const abortable = (init) => new Promise((_r, rej) => init.signal.addEventListener('abort', () => rej(Object.assign(new Error('aborted'), { name: 'AbortError' }))));
  it('an abort during the body read is a timeout', async () => {
    const f = async (_u, init) => ({ ok: true, status: 200, json: () => abortable(init) });
    expect(await make(f, { timeoutMs: 20 }).infer(v())).toEqual({ ok: false, reason: 'timeout' });
  });
  it('positiveIndex 0 and batch order are honoured', async () => {
    const body = { outputs: [{ name: 'probabilities', data: [0.1, 0.9, 0.3, 0.7, 0.5, 0.5] }] };
    expect(await make(async () => res(200, body), { positiveIndex: 0 }).infer(v(3))).toEqual({ ok: true, probs: [0.1, 0.3, 0.5] });
    expect(await make(async () => res(200, body)).infer(v(3))).toEqual({ ok: true, probs: [0.9, 0.7, 0.5] });
  });
  it('failures older than windowMs do not count toward the breaker', async () => {
    let t = 0;
    const c = make(async () => res(500, {}), { now: () => t });
    for (let i = 0; i < 4; i++) { await c.infer(v()); t += 20000; }
    expect(c.status().state).toBe('CLOSED');   // only 3 of the 4 are inside 60 s when the 5th lands
    await c.infer(v());
    expect(c.status().state).toBe('CLOSED');
  });
  it('half-open admits one probe; a second caller is refused; probing clears after a failed probe', async () => {
    let t = 0;
    let release;
    const gate = new Promise(r => { release = r; });
    let n = 0;
    const f = vi.fn(async () => { n++; if (n === 6) { await gate; return res(500, {}); } return res(500, {}); });
    const c = make(f, { now: () => t });
    for (let i = 0; i < 5; i++) await c.infer(v());
    t += 30001;
    const probe = c.infer(v());
    expect(await c.infer(v())).toEqual({ ok: false, reason: 'breaker_open' });
    expect(f).toHaveBeenCalledTimes(6);
    release();
    expect(await probe).toEqual({ ok: false, reason: 'http_500' });
    expect(c.status()).toMatchObject({ state: 'OPEN', breakerOpens: 2 });
    t += 30001;
    await c.infer(v());   // a new probe is allowed: probing was cleared
    expect(f).toHaveBeenCalledTimes(7);
  });
  it('a stale call finishing during half-open cannot close or re-open the breaker', async () => {
    let t = 0;
    let finishStale;
    let n = 0;
    const f = vi.fn(async (_u, init) => {
      n++;
      if (n === 1) return new Promise(r => { finishStale = () => r(res(200, okBody([0.5]))); });   // stale, slow
      if (n <= 6) return res(500, {});
      return abortable(init);   // the half-open probe hangs until its own timeout
    });
    const c = make(f, { now: () => t, timeoutMs: 40 });
    const stale = c.infer(v());
    for (let i = 0; i < 5; i++) await c.infer(v());
    expect(c.status().state).toBe('OPEN');
    t += 30001;
    const probe = c.infer(v());   // half-open
    finishStale();
    expect(await stale).toEqual({ ok: true, probs: [0.5] });
    expect(c.status().state).toBe('HALF_OPEN');   // the stale success did not close it
    expect(await probe).toEqual({ ok: false, reason: 'timeout' });
    expect(c.status()).toMatchObject({ state: 'OPEN', breakerOpens: 2 });
  });
  it('cancels unread bodies on non-ok responses and in ready()', async () => {
    const cancel = vi.fn(async () => {});
    await make(async () => ({ ok: false, status: 503, body: { cancel } })).infer(v());
    await make(async () => ({ ok: true, status: 200, body: { cancel } })).ready();
    expect(cancel).toHaveBeenCalledTimes(2);
  });
});
