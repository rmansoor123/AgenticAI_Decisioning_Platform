import { describe, it, expect, vi } from 'vitest';
import { getAllCircuitBreakerStates } from '../../circuit-breaker.js';
import { createSafetyLabClient, createNliClient, createPageScoreClient, PAGE_SCORE_TIMEOUT_MS, SafetyLabError, isNoModel } from '../layers/safety-lab-client.js';

const res = (status, body) => new Response(body === undefined ? 'not json' : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const fetchReturning = (...items) => {
  const f = vi.fn();
  for (const item of items) f.mockImplementationOnce(async () => { if (item instanceof Error) throw item; return item; });
  return f;
};
const breaker = (open = false) => ({ canExecute: vi.fn(() => !open), recordSuccess: vi.fn(), recordFailure: vi.fn() });

describe('createSafetyLabClient', () => {
  it('posts text and labels to /classify and returns the body', async () => {
    const fetchImpl = fetchReturning(res(200, { modelId: 'SCLF-1', modelVersion: 'v1', scores: { P: 0.3 }, unknownLabels: [] }));
    const lab = createSafetyLabClient({ baseUrl: 'http://lab:8300/', fetchImpl });
    const out = await lab.classify({ text: 'hi', labels: ['P'] });
    expect(out.scores).toEqual({ P: 0.3 });
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe('http://lab:8300/classify');
    expect(JSON.parse(init.body)).toEqual({ text: 'hi', labels: ['P'] });
  });

  it('maps lab errors to SafetyLabError codes', async () => {
    const lab = createSafetyLabClient({ baseUrl: 'http://lab', fetchImpl: fetchReturning(
      res(503, { detail: { error: 'no_model' } }),
      res(503, { detail: { error: 'admission_refused', requiredBytes: 9, availableBytes: 1 } }),
      new TypeError('fetch failed'),
      res(500)
    ) });
    await expect(lab.classify({ text: 'a' })).rejects.toMatchObject({ name: 'SafetyLabError', code: 'no_model', status: 503 });
    await expect(lab.classify({ text: 'a' })).rejects.toMatchObject({ code: 'admission_refused', detail: { requiredBytes: 9 } });
    await expect(lab.classify({ text: 'a' })).rejects.toMatchObject({ code: 'unreachable' });
    await expect(lab.classify({ text: 'a' })).rejects.toMatchObject({ code: 'http_500' });
  });

  it('maps timeouts, invalid_input, model_unavailable and non-object FastAPI detail', async () => {
    const timeout = Object.assign(new Error('aborted'), { name: 'TimeoutError' });
    const lab = createSafetyLabClient({ baseUrl: 'http://lab', fetchImpl: fetchReturning(
      timeout,
      res(422, { detail: { error: 'invalid_input', message: 'too long' } }),
      res(503, { detail: { error: 'model_unavailable' } }),
      res(422, { detail: [{ loc: ['body', 'text'], msg: 'field required' }] })
    ) });
    await expect(lab.nliClassify({ premise: 'p', hypothesis: 'h' })).rejects.toMatchObject({ code: 'timeout' });
    await expect(lab.nliClassify({ premise: 'p', hypothesis: 'h' })).rejects.toMatchObject({ code: 'invalid_input', status: 422 });
    await expect(lab.nliClassify({ premise: 'p', hypothesis: 'h' })).rejects.toMatchObject({ code: 'model_unavailable' });
    await expect(lab.nliClassify({ premise: 'p', hypothesis: 'h' })).rejects.toMatchObject({ code: 'http_422' });
  });

  it('isNoModel distinguishes the deliberate no_model condition from outages', () => {
    expect(isNoModel(new SafetyLabError('x', { code: 'no_model', status: 503 }))).toBe(true);
    expect(isNoModel(new SafetyLabError('x', { code: 'admission_refused' }))).toBe(false);
    expect(isNoModel(new SafetyLabError('x', { code: 'unreachable' }))).toBe(false);
    expect(isNoModel(new Error('x'))).toBe(false);
    expect(isNoModel(null)).toBe(false);
  });

  it('sends the admin token only on reload, and unwraps NLI batch results', async () => {
    const fetchImpl = fetchReturning(res(200, { classifier: { modelId: 'SCLF-2' } }), res(200, { results: [{ label: 'supported', confidence: 0.9 }] }));
    const lab = createSafetyLabClient({ baseUrl: 'http://lab', fetchImpl, adminToken: 'tok' });
    await lab.reloadClassifier();
    expect(fetchImpl.mock.calls[0][1].headers['X-Safety-Admin-Token']).toBe('tok');
    expect(await lab.nliClassifyBatch([{ premise: 'p', hypothesis: 'h' }])).toEqual([{ label: 'supported', confidence: 0.9 }]);
    expect(fetchImpl.mock.calls[1][0]).toBe('http://lab/nli/classify/batch');
    expect(fetchImpl.mock.calls[1][1].headers['X-Safety-Admin-Token']).toBeUndefined();
  });
});

describe('2xx body failures never return null', () => {
  const badJson = () => new Response('<html>oops', { status: 200, headers: { 'content-type': 'application/json' } });
  const abortedBody = (name) => ({ ok: true, status: 200, json: async () => { throw Object.assign(new Error('aborted'), { name }); } });
  const calls = {
    classify: (lab) => lab.classify({ text: 'a' }),
    health: (lab) => lab.health(),
    reloadClassifier: (lab) => lab.reloadClassifier(),
    admissionCheck: (lab) => lab.admissionCheck(100),
    nliClassify: (lab) => lab.nliClassify({ premise: 'p', hypothesis: 'h' })
  };
  for (const [name, call] of Object.entries(calls)) {
    it(`${name}: unparseable 2xx body throws invalid_response`, async () => {
      const lab = createSafetyLabClient({ baseUrl: 'http://lab', fetchImpl: fetchReturning(badJson()) });
      await expect(call(lab)).rejects.toMatchObject({ name: 'SafetyLabError', code: 'invalid_response', status: 200 });
    });
    it(`${name}: body read aborted by the timeout throws timeout`, async () => {
      for (const n of ['TimeoutError', 'AbortError']) {
        const lab = createSafetyLabClient({ baseUrl: 'http://lab', fetchImpl: fetchReturning(abortedBody(n)) });
        await expect(call(lab)).rejects.toMatchObject({ code: 'timeout' });
      }
    });
  }

  it('passes an abort signal on every request and does not leak the base URL in unreachable messages', async () => {
    const fetchImpl = fetchReturning(res(200, {}), new TypeError('failed to fetch http://lab:8300/health'));
    const lab = createSafetyLabClient({ baseUrl: 'http://lab:8300', fetchImpl });
    await lab.health();
    expect(fetchImpl.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);
    const err = await lab.health().catch(e => e);
    expect(err.code).toBe('unreachable');
    expect(err.message).not.toContain('http://lab:8300');
  });

  it('timeout counts as a breaker failure', async () => {
    const b = breaker();
    const lab = { nliClassify: async () => { throw new SafetyLabError('t', { code: 'timeout' }); } };
    await expect(createNliClient({ labClient: lab, breaker: b }).classify({ premise: 'p', hypothesis: 'h' })).rejects.toMatchObject({ code: 'timeout' });
    expect(b.recordFailure).toHaveBeenCalledTimes(1);
  });
});

describe('createNliClient', () => {
  it('returns a validated result and records breaker success', async () => {
    const b = breaker();
    const nli = createNliClient({ labClient: { nliClassify: async () => ({ label: 'contradicted', confidence: 0.97 }) }, breaker: b });
    expect(await nli.classify({ premise: 'p', hypothesis: 'h' })).toEqual({ label: 'contradicted', confidence: 0.97 });
    expect(b.recordSuccess).toHaveBeenCalled();
  });

  it('fails fast while the breaker is open', async () => {
    const labClient = { nliClassify: vi.fn() };
    await expect(createNliClient({ labClient, breaker: breaker(true) }).classify({ premise: 'p', hypothesis: 'h' }))
      .rejects.toMatchObject({ code: 'circuit_open' });
    expect(labClient.nliClassify).not.toHaveBeenCalled();
  });

  it('counts lab failures against the breaker and rejects invalid results', async () => {
    const b = breaker();
    const down = createNliClient({ labClient: { nliClassify: async () => { throw new SafetyLabError('down', { code: 'unreachable' }); } }, breaker: b });
    await expect(down.classify({ premise: 'p', hypothesis: 'h' })).rejects.toMatchObject({ code: 'unreachable' });
    expect(b.recordFailure).toHaveBeenCalled();
    const odd = createNliClient({ labClient: { nliClassify: async () => ({ label: 'entailment', confidence: 0.9 }) }, breaker: breaker() });
    await expect(odd.classify({ premise: 'p', hypothesis: 'h' })).rejects.toMatchObject({ code: 'invalid_response' });
    const short = createNliClient({ labClient: { nliClassifyBatch: async () => [] }, breaker: breaker() });
    await expect(short.classifyBatch([{ premise: 'p', hypothesis: 'h' }])).rejects.toMatchObject({ code: 'invalid_response' });
  });

  it('counts admission_refused, model_unavailable, timeout and http errors as breaker failures', async () => {
    for (const code of ['admission_refused', 'model_unavailable', 'timeout', 'http_500']) {
      const b = breaker();
      const nli = createNliClient({ labClient: { nliClassify: async () => { throw new SafetyLabError('x', { code }); } }, breaker: b });
      await expect(nli.classify({ premise: 'p', hypothesis: 'h' })).rejects.toMatchObject({ code });
      expect(b.recordFailure).toHaveBeenCalledTimes(1);
    }
  });

  it('does not count caller errors (422 invalid_input) or no_model as breaker failures, but still rejects', async () => {
    for (const code of ['invalid_input', 'no_model']) {
      const b = breaker();
      const nli = createNliClient({ labClient: { nliClassify: async () => { throw new SafetyLabError('x', { code, status: code === 'invalid_input' ? 422 : 503 }); }, nliClassifyBatch: async () => { throw new SafetyLabError('x', { code }); } }, breaker: b });
      await expect(nli.classify({ premise: 'p', hypothesis: 'h' })).rejects.toMatchObject({ code });
      await expect(nli.classifyBatch([{ premise: 'p', hypothesis: 'h' }])).rejects.toMatchObject({ code });
      expect(b.recordFailure).not.toHaveBeenCalled();
    }
  });

  it('counts a non-SafetyLabError throw as a breaker failure', async () => {
    const b = breaker();
    const nli = createNliClient({ labClient: { nliClassify: async () => { throw new Error('boom'); } }, breaker: b });
    await expect(nli.classify({ premise: 'p', hypothesis: 'h' })).rejects.toThrow('boom');
    expect(b.recordFailure).toHaveBeenCalledTimes(1);
  });
});

describe('page scores (kya k5)', () => {
  const PAGES = [{ id: 'KPG-A', text: 'SECRET words' }];
  it('posts the pages and waits longer than the lab may work', async () => {
    const answer = { modelId: 'KPPG-1', headSha256: 'f', results: [] }; const fetchImpl = fetchReturning(res(200, answer), res(200, answer));
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    const lab = createSafetyLabClient({ baseUrl: 'http://lab', fetchImpl });
    expect(await lab.pageScore(PAGES)).toEqual(answer);
    await lab.pageScore(PAGES, { timeoutMs: 5 });
    expect(timeout.mock.calls.map(c => c[0])).toEqual([PAGE_SCORE_TIMEOUT_MS, 5]);
    expect(PAGE_SCORE_TIMEOUT_MS).toBe(210000);
    expect([fetchImpl.mock.calls[0][0], JSON.parse(fetchImpl.mock.calls[0][1].body)]).toEqual(['http://lab/kya/page-score', { pages: PAGES }]);
    timeout.mockRestore();
  });
  it('no model, a busy lab and a refused input never trip its breaker; every other failure counts', async () => {
    for (const [code, failures] of [['no_model', 0], ['page_score_busy', 0], ['invalid_input', 0], ['unreachable', 1], ['timeout', 1], ['admission_refused', 1], ['page_score_timeout', 1]]) {
      const b = breaker();
      const client = createPageScoreClient({ labClient: { pageScore: async () => { throw new SafetyLabError('x', { code }); } }, breaker: b });
      await expect(client.pageScore(PAGES)).rejects.toMatchObject({ code });
      expect([code, b.recordFailure.mock.calls.length]).toEqual([code, failures]);
    }
  });
  it('has a breaker of its own and asks nobody while it is open', async () => {
    const pageScore = vi.fn();
    await expect(createPageScoreClient({ labClient: { pageScore }, breaker: breaker(true) }).pageScore(PAGES)).rejects.toMatchObject({ code: 'circuit_open' });
    expect(pageScore).not.toHaveBeenCalled();
    await createPageScoreClient({ labClient: { pageScore } }).pageScore(PAGES);
    expect(getAllCircuitBreakerStates().map(s => s.name)).toContain('kya:page-score');
  });
});

describe('createSafetyLabClient — whitebox (c1)', () => {
  it('posts to /whitebox/score, and sends the admin token to /whitebox/inspect and /whitebox/reload', async () => {
    const fetchImpl = fetchReturning(res(200, { modelId: 'SPRB-1', scores: { injection: 0.4 } }), res(200, { tokens: [] }), res(200, { probes: { modelId: 'SPRB-1' } }));
    const lab = createSafetyLabClient({ baseUrl: 'http://lab', fetchImpl, adminToken: 'tok' });
    expect((await lab.whiteboxScore({ text: 't', labels: ['injection'] })).scores).toEqual({ injection: 0.4 });
    await lab.whiteboxInspect({ text: 't' });
    await lab.reloadWhitebox();
    const [u1, i1] = fetchImpl.mock.calls[0];
    expect(u1).toBe('http://lab/whitebox/score');
    expect(JSON.parse(i1.body)).toEqual({ text: 't', labels: ['injection'] });
    expect(i1.headers['X-Safety-Admin-Token']).toBeUndefined();
    expect(fetchImpl.mock.calls[1][0]).toBe('http://lab/whitebox/inspect');
    expect(fetchImpl.mock.calls[1][1].headers['X-Safety-Admin-Token']).toBe('tok');
    expect(fetchImpl.mock.calls[2][0]).toBe('http://lab/whitebox/reload');
  });

  it('surfaces large_model_busy as a SafetyLabError code', async () => {
    const lab = createSafetyLabClient({ baseUrl: 'http://lab', fetchImpl: fetchReturning(res(503, { detail: { error: 'large_model_busy', model: 'sentinel', loadedLarge: 'batch' } })) });
    await expect(lab.whiteboxScore({ text: 't' })).rejects.toMatchObject({ code: 'large_model_busy', detail: { loadedLarge: 'batch' } });
  });

  it('surfaces the lab 422 added_token_in_data refusal as invalid_input with its sub-code in detail', async () => {
    const lab = createSafetyLabClient({ baseUrl: 'http://lab', fetchImpl: fetchReturning(res(422, { detail: { error: 'invalid_input', message: 'added token', code: 'added_token_in_data' } })) });
    await expect(lab.whiteboxScore({ text: 't', labels: ['injection'] })).rejects.toMatchObject({ status: 422, code: 'invalid_input', detail: { code: 'added_token_in_data' } });
  });
});

describe('c2a lab client methods', () => {
  it('reloadSteering posts with the admin token', async () => {
    const fetchImpl = fetchReturning(res(200, { steering: { modelId: 'SSTV-1' } }));
    const lab = createSafetyLabClient({ baseUrl: 'http://lab', fetchImpl, adminToken: 'tok' });
    expect(await lab.reloadSteering()).toEqual({ steering: { modelId: 'SSTV-1' } });
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe('http://lab/steering/reload');
    expect(init.headers['X-Safety-Admin-Token']).toBe('tok');
  });

  it('nativeGenerate posts to /native/generate with the native timeout', async () => {
    const fetchImpl = fetchReturning(res(200, { content: 'x' }));
    const lab = createSafetyLabClient({ baseUrl: 'http://lab', fetchImpl, nativeTimeoutMs: 1234 });
    expect(await lab.nativeGenerate({ agentId: 'A', user: 'u' })).toEqual({ content: 'x' });
    expect(fetchImpl.mock.calls[0][0]).toBe('http://lab/native/generate');
    expect(JSON.parse(fetchImpl.mock.calls[0][1].body)).toEqual({ agentId: 'A', user: 'u' });
  });
});

describe('c2b SAE client methods', () => {
  it('reloadSae posts with the admin token; feature reads are GETs with an encoded query', async () => {
    const fetchImpl = fetchReturning(res(200, { sae: { modelId: 'SSAE-1' } }), res(200, { total: 1, features: [] }), res(200, { id: 5 }));
    const lab = createSafetyLabClient({ baseUrl: 'http://lab', fetchImpl, adminToken: 'tok' });
    await lab.reloadSae();
    expect(fetchImpl.mock.calls[0][0]).toBe('http://lab/sae/reload');
    expect(fetchImpl.mock.calls[0][1].headers['X-Safety-Admin-Token']).toBe('tok');
    await lab.saeFeatures({ q: 'pay me', offset: 10, limit: 20 });
    expect(fetchImpl.mock.calls[1][0]).toBe('http://lab/sae/features?q=pay+me&offset=10&limit=20');
    expect(fetchImpl.mock.calls[1][1].method).toBe('GET');
    expect(await lab.saeFeature(5)).toEqual({ id: 5 });
    expect(fetchImpl.mock.calls[2][0]).toBe('http://lab/sae/features/5');
  });
});
