import { describe, it, expect, vi } from 'vitest';
import { buildLayers } from '../bootstrap.js';
import { keepAliveWarning } from '../layers/llama-guard-layer.js';

const okVector = { health: async () => ({ status: 'ok' }) };
const downVector = { health: async () => { throw new Error('ECONNREFUSED'); } };
const budget = { canSpend: async () => true, record: async () => {} };
const costTracker = { recordCost: () => ({ costUsd: 0 }) };
const makeOpenAI = vi.fn((opts) => ({ opts }));
const moderation = () => ({ name: 'moderation', expensive: false, supports: () => true, evaluate: async () => ({}) });
const labWithModel = { health: async () => ({ classifier: { modelId: 'SCLF-1' }, probes: { modelId: 'SPRB-1', earlyExit: { fingerprint: 'fp7' } } }), nliClassify: async () => ({}), nliClassifyBatch: async () => [] };
const labNoModel = { health: async () => ({ classifier: null }) };
const labDown = { health: async () => { throw new Error('ECONNREFUSED'); } };

describe('buildLayers', () => {
  it('installs every layer in cascade order when everything is available', async () => {
    const { layers, layerStatus } = await buildLayers({
      env: { OPENAI_API_KEY: 'sk-test', SAFETY_LLAMA_GUARD_MODEL: 'llama-guard3:8b', OLLAMA_BASE_URL: 'http://localhost:11434/v1' },
      vectorClient: okVector, budget, costTracker, makeOpenAI, probeOllama: async () => true, moderationFactory: moderation, safetyLabClient: labWithModel
    });
    expect(layers.map(l => l.name)).toEqual(['rules', 'classifier', 'moderation', 'similarity', 'whitebox', 'llama_guard', 'llm_judge', 'grounding']);
    expect(layerStatus.every(s => s.installed && !s.reason)).toBe(true);
    expect(makeOpenAI).not.toHaveBeenCalledWith(expect.objectContaining({ baseURL: 'http://localhost:11434/v1' }));
    expect(layers.find(l => l.name === 'llama_guard').keepAlive).toBe('5m');
  });

  it('Llama Guard uses the native Ollama chat client with SAFETY_LLAMA_GUARD_KEEP_ALIVE (FI1 c1)', async () => {
    const makeOllamaChat = vi.fn((opts) => ({ ollama: opts }));
    const { layers } = await buildLayers({
      env: { SAFETY_LLAMA_GUARD_KEEP_ALIVE: '2m', OLLAMA_BASE_URL: 'http://localhost:11434/v1' },
      vectorClient: okVector, budget, costTracker, makeOpenAI, makeOllamaChat, probeOllama: async () => true, moderationFactory: () => null
    });
    const lg = layers.find(l => l.name === 'llama_guard');
    expect(makeOllamaChat).toHaveBeenCalledWith({ baseUrl: 'http://localhost:11434/v1', timeoutMs: 5000 });
    expect(lg.client).toEqual({ ollama: { baseUrl: 'http://localhost:11434/v1', timeoutMs: 5000 } });
    expect(lg.keepAlive).toBe('2m');
  });

  it('an invalid SAFETY_LLAMA_GUARD_KEEP_ALIVE keeps the layer on the 5m default with a warning (FI1 c1)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { layers } = await buildLayers({
      env: { SAFETY_LLAMA_GUARD_KEEP_ALIVE: 'forever' }, vectorClient: okVector, budget, costTracker, makeOpenAI,
      makeOllamaChat: () => ({}), probeOllama: async () => true, moderationFactory: () => null
    });
    expect(layers.find(l => l.name === 'llama_guard').keepAlive).toBe('5m');
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/SAFETY_LLAMA_GUARD_KEEP_ALIVE.*5m/));
    warn.mockRestore();
  });

  it('skips Llama Guard with a pull hint when the model is missing', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { layers, layerStatus } = await buildLayers({
      env: { OPENAI_API_KEY: 'sk-test' }, vectorClient: okVector, budget, costTracker, makeOpenAI, probeOllama: async () => false, moderationFactory: moderation
    });
    expect(layers.map(l => l.name)).not.toContain('llama_guard');
    expect(layerStatus.find(s => s.name === 'llama_guard')).toMatchObject({ installed: false });
    expect(layerStatus.find(s => s.name === 'llama_guard').reason).toContain('ollama pull llama-guard3:8b');
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('keeps similarity installed behind its breaker when the vector service is down at startup', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { layers, layerStatus } = await buildLayers({
      env: { OPENAI_API_KEY: 'sk-test' }, vectorClient: downVector, budget, costTracker, makeOpenAI, probeOllama: async () => true, moderationFactory: moderation
    });
    expect(layers.map(l => l.name)).toContain('similarity');
    expect(layerStatus.find(s => s.name === 'similarity').reason).toContain('unreachable');
    warn.mockRestore();
  });

  it('skips the judge and grounding without an OpenAI key', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { layers } = await buildLayers({
      env: {}, vectorClient: okVector, budget, costTracker, makeOpenAI, probeOllama: async () => true, moderationFactory: () => null
    });
    expect(layers.map(l => l.name)).toEqual(['rules', 'similarity', 'llama_guard']);
    warn.mockRestore();
  });
});

describe('buildLayers — safety-lab (b3)', () => {
  const base = { env: { OPENAI_API_KEY: 'sk-test' }, vectorClient: okVector, budget, costTracker, makeOpenAI, probeOllama: async () => true, moderationFactory: moderation };

  it('keeps the classifier installed behind its breaker when the lab is down, with a start hint', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { layers, layerStatus } = await buildLayers({ ...base, safetyLabClient: labDown });
    expect(layers.map(l => l.name)).toContain('classifier');
    expect(layerStatus.find(s => s.name === 'classifier').reason).toContain('python -m safety_lab');
    warn.mockRestore();
  });

  it('says how to train when the lab has no active classifier', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { layerStatus } = await buildLayers({ ...base, safetyLabClient: labNoModel });
    expect(layerStatus.find(s => s.name === 'classifier')).toMatchObject({ installed: true });
    expect(layerStatus.find(s => s.name === 'classifier').reason).toContain('safety:classifier:train');
    warn.mockRestore();
  });

  it('passes an NLI client to the claim verifier, and none without a lab client', async () => {
    const nli = { classify: vi.fn() };
    const withLab = await buildLayers({ ...base, safetyLabClient: labWithModel, nliFactory: vi.fn(() => nli) });
    expect(withLab.layers.find(l => l.name === 'grounding').verifier.nli).toBe(nli);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const without = await buildLayers(base);
    expect(without.layers.map(l => l.name)).not.toContain('classifier');
    expect(without.layers.find(l => l.name === 'grounding').verifier.nli).toBe(null);
    warn.mockRestore();
  });

  it('seeds the classifier cache tag from /health classifier.modelId; empty when the lab is down at boot (P8, minor 2)', async () => {
    const lab = { health: async () => ({ classifier: { modelId: 'SCLF-1', version: '3' } }) };
    const up = await buildLayers({ ...base, safetyLabClient: lab });
    expect(up.layers.find(l => l.name === 'classifier').cacheTag()).toBe('SCLF-1');
    const withAllowlist = { health: async () => ({ classifier: { modelId: 'SCLF-1', version: '3', earlyExit: { fingerprint: 'abc' } } }) };
    expect((await buildLayers({ ...base, safetyLabClient: withAllowlist })).layers.find(l => l.name === 'classifier').cacheTag()).toBe('SCLF-1+ee:abc');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const down = await buildLayers({ ...base, safetyLabClient: labDown });
    expect(down.layers.find(l => l.name === 'classifier').cacheTag()).toBe(null);
    warn.mockRestore();
  });

  it('with no trained model: one startup warning, the layer is a no-op and verdicts are not degraded (P3)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { SafetyLabError } = await import('../layers/safety-lab-client.js');
    const lab = { ...labNoModel, classify: async () => { throw new SafetyLabError('no model', { code: 'no_model' }); } };
    const { layers, layerStatus } = await buildLayers({ ...base, safetyLabClient: lab });
    expect(layerStatus.find(s => s.name === 'classifier').reason).not.toContain('as degraded');
    const classifierWarnings = () => warn.mock.calls.filter(c => String(c[0]).includes('classifier')).length;
    expect(classifierWarnings()).toBe(1);
    const out = await layers.find(l => l.name === 'classifier').evaluate('hello', { policies: [{ policyId: 'P', thresholds: { flag: 0.5 } }] });
    expect(out.scores).toEqual({});
    expect(classifierWarnings()).toBe(1);   // the startup warning covers the first requests
    warn.mockRestore();
  });

  it('boot never fails because the lab is down, when health() rejects with a timeout error', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const health = vi.fn(async () => { throw Object.assign(new Error('safety-lab /health timed out'), { code: 'timeout' }); });
    await expect(buildLayers({ ...base, safetyLabClient: { health } })).resolves.toBeTruthy();
    expect(health).toHaveBeenCalledWith(expect.objectContaining({ timeoutMs: expect.any(Number) }));
    warn.mockRestore();
  });
});

describe('warmLlamaGuard (minor 10)', () => {
  it('starts the warm-up without waiting for it and logs a failure instead of throwing', async () => {
    const { warmLlamaGuard } = await import('../bootstrap.js');
    let finish;
    const warmFn = vi.fn(() => new Promise((_, reject) => { finish = reject; }));
    const log = vi.fn();
    const layers = [{ name: 'rules' }, { name: 'llama_guard', model: 'llama-guard3:8b' }];
    const p = warmLlamaGuard({ layers, env: { OLLAMA_BASE_URL: 'http://localhost:11434/v1' }, warmFn, log });
    expect(warmFn).toHaveBeenCalledWith({ baseUrl: 'http://localhost:11434/v1', model: 'llama-guard3:8b', keepAlive: '5m' });
    expect(p).toBeInstanceOf(Promise);            // the caller does not await it
    finish(new Error('Ollama down'));
    await expect(p).resolves.toBe(false);
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/Llama Guard warm-up failed.*Ollama down/));
  });

  it('does nothing when Llama Guard is not installed; reports success when the model loads', async () => {
    const { warmLlamaGuard } = await import('../bootstrap.js');
    const warmFn = vi.fn(async () => ({ ok: true }));
    expect(await warmLlamaGuard({ layers: [{ name: 'rules' }], env: {}, warmFn, log: vi.fn() })).toBe(null);
    expect(warmFn).not.toHaveBeenCalled();
    expect(await warmLlamaGuard({ layers: [{ name: 'llama_guard', model: 'm' }], env: {}, warmFn, log: vi.fn() })).toBe(true);
  });

  it('the warm-up passes the layer keep_alive so b3 warm-up no longer pins Llama Guard for 30m (FI1 c1)', async () => {
    const { warmLlamaGuard } = await import('../bootstrap.js');
    const warmFn = vi.fn(async () => ({ ok: true }));
    await warmLlamaGuard({ layers: [{ name: 'llama_guard', model: 'm', keepAlive: 90 }], env: {}, warmFn, log: vi.fn() });
    expect(warmFn).toHaveBeenCalledWith({ baseUrl: 'http://localhost:11434/v1', model: 'm', keepAlive: 90 });
  });
});

describe('buildLayers — semantic entropy (c1)', () => {
  const base = { vectorClient: okVector, budget, costTracker, makeOpenAI, probeOllama: async () => true, moderationFactory: moderation };

  it('is off by default and on with SAFETY_SEMANTIC_ENTROPY_SAMPLES, sharing the lab NLI client', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const off = await buildLayers({ ...base, env: { OPENAI_API_KEY: 'sk-test' }, safetyLabClient: labWithModel });
    expect(off.entropy).toBe(null);
    const nli = { classifyBatch: vi.fn() };
    const on = await buildLayers({ ...base, env: { OPENAI_API_KEY: 'sk-test', SAFETY_SEMANTIC_ENTROPY_SAMPLES: '5' }, safetyLabClient: labWithModel, nliFactory: () => nli });
    expect(on.entropy).toMatchObject({ samples: 5, threshold: 0.5, nli });
    expect(on.layers.map(l => l.name)).not.toContain('semantic_entropy');
    const noKey = await buildLayers({ ...base, env: { SAFETY_SEMANTIC_ENTROPY_SAMPLES: '5' } });
    expect(noKey.entropy).toBe(null);
    log.mockRestore();
  });
});

describe('buildLayers — whitebox (c1)', () => {
  const base = { env: { OPENAI_API_KEY: 'sk-test' }, vectorClient: okVector, budget, costTracker, makeOpenAI, probeOllama: async () => true, moderationFactory: moderation };

  it('installs whitebox between similarity and llama_guard with its cache tag seeded from /health probes', async () => {
    const { layers, layerStatus } = await buildLayers({ ...base, safetyLabClient: labWithModel });
    const names = layers.map(l => l.name);
    expect(names.indexOf('whitebox')).toBe(names.indexOf('similarity') + 1);
    expect(names.indexOf('llama_guard')).toBe(names.indexOf('whitebox') + 1);
    expect(layers.find(l => l.name === 'whitebox').cacheTag()).toBe('SPRB-1+ee:fp7');
    expect(layerStatus.find(s => s.name === 'whitebox')).toEqual({ name: 'whitebox', installed: true, reason: null });
  });

  it('says how to train when the lab has no active probe bundle, and stays installed when the lab is down', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const noBundle = await buildLayers({ ...base, safetyLabClient: labNoModel });
    expect(noBundle.layerStatus.find(s => s.name === 'whitebox').reason).toContain('safety:whitebox:train');
    const down = await buildLayers({ ...base, safetyLabClient: labDown });
    expect(down.layers.map(l => l.name)).toContain('whitebox');
    expect(down.layerStatus.find(s => s.name === 'whitebox').reason).toContain('python -m safety_lab');
    const none = await buildLayers({ ...base });
    expect(none.layers.map(l => l.name)).not.toContain('whitebox');
    expect(none.layerStatus.find(s => s.name === 'whitebox')).toMatchObject({ installed: false });
    warn.mockRestore();
  });

  it('calls the lab /health once at boot for both lab layers', async () => {
    const health = vi.fn(labWithModel.health);
    await buildLayers({ ...base, safetyLabClient: { ...labWithModel, health } });
    expect(health).toHaveBeenCalledTimes(1);
  });
});

describe('keep-alive boot warning (c1 residual minor)', () => {
  it('warns for 0 and negative keep_alive values only', () => {
    expect(keepAliveWarning('5m')).toBe(null);
    expect(keepAliveWarning(300)).toBe(null);
    expect(keepAliveWarning(0)).toMatch(/every check is cold/);
    expect(keepAliveWarning('0s')).toMatch(/every check is cold/);
    expect(keepAliveWarning('0h0m')).toMatch(/every check is cold/);
    expect(keepAliveWarning(-1)).toMatch(/pins Llama Guard/);
    expect(keepAliveWarning('-1m')).toMatch(/pins Llama Guard/);
  });

  it('buildLayers logs it for SAFETY_LLAMA_GUARD_KEEP_ALIVE=0 and keeps the operator value', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { layers } = await buildLayers({ env: { SAFETY_LLAMA_GUARD_KEEP_ALIVE: '0' }, vectorClient: okVector, budget, costTracker, makeOpenAI,
      makeOllamaChat: () => ({}), probeOllama: async () => true, moderationFactory: () => null });
    expect(layers.find(l => l.name === 'llama_guard').keepAlive).toBe(0);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/SAFETY_LLAMA_GUARD_KEEP_ALIVE.*every check is cold/));
    warn.mockRestore();
  });
});

describe('attention gate seed (c2b)', () => {
  it('seeds the whitebox cache tag with an allowed attention gate from /health', async () => {
    const health = { classifier: { modelId: 'SCLF-1' }, probes: { modelId: 'SPRB-1', earlyExit: { fingerprint: 'fp7' }, attentionScore: { allowed: true, fingerprint: 'af9' } } };
    const { layers } = await buildLayers({ env: {}, vectorClient: okVector, budget, costTracker, makeOpenAI, probeOllama: async () => false, moderationFactory: () => null,
      safetyLabClient: { ...labWithModel, health: async () => health } });
    expect(layers.find(l => l.name === 'whitebox').cacheTag()).toBe('SPRB-1+ee:fp7+att:af9');
  });
});
