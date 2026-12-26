// LLMClient and LLMGateway in the running platform when OpenAI has no credit: the answer, and the names in cache, costs and logs.
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { LLMClient } from '../../llm-client.js';
import { LLMGateway } from '../../llm-gateway.js';
import { getLLMCache } from '../../llm-cache.js';
import { enableLocalFallback, resetLocalFallback, platformAnswersLocally } from '../../llm-fallback.js';

const noCredit = () => Object.assign(new Error('sk-SECRET no credit'), { status: 429, code: 'insufficient_quota' });
const remoteOk = (content = 'remote answer') => ({ choices: [{ message: { content }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5 } });
const localOk = { ok: true, status: 200, json: async () => ({ message: { content: 'local answer' }, done: true, done_reason: 'stop', prompt_eval_count: 7, eval_count: 3 }) };

const psOk = { ok: true, status: 200, json: async () => ({ models: [{ name: 'qwen2.5:7b', context_length: 32768 }] }) };
let now;
let fetchFn;
let costTracker;
let warn;
const enable = () => enableLocalFallback({ env: {}, clock: () => now, fetchFn: (url, init) => (String(url).endsWith('/api/ps') ? psOk : fetchFn(url, init)), log: () => {} });
function client(create, extra = {}) {
  const c = new LLMClient({ provider: 'openai', model: 'gpt-4o-mini', agentId: 'A', useLlm: false });
  return Object.assign(c, { enabled: true, client: { chat: { completions: { create } } }, costTracker, promptTracking: false }, extra);
}
beforeEach(() => {
  now = 5_000_000;
  fetchFn = vi.fn(async () => localOk);
  costTracker = { recordCost: vi.fn() };
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => { resetLocalFallback(); vi.restoreAllMocks(); });

describe('LLMClient', () => {
  it('answers locally, records the local model at its own name and keeps the caches apart', async () => {
    enable();
    const create = vi.fn(async () => { throw noCredit(); });
    const c = client(create);
    const prompt = `p-${Math.random()}`;
    expect(await c.complete('s', prompt)).toMatchObject({ content: 'local answer', model: 'qwen2.5:7b' });
    expect(costTracker.recordCost).toHaveBeenCalledWith('A', 'qwen2.5:7b', 7, 3, expect.any(Number));
    expect(getLLMCache().get('gpt-4o-mini', 0.3, 's', prompt)).toBeFalsy();
    expect(getLLMCache().get('qwen2.5:7b', 0.3, 's', prompt).content).toBe('local answer');
    expect((await c.complete('s', prompt)).content).toBe('local answer');   // from the cache
    expect(create).toHaveBeenCalledTimes(1);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(c.getStats().answeringModel).toBe('qwen2.5:7b');
  });

  it('maps a model name passed by a caller', async () => {
    enable();
    await client(async () => { throw noCredit(); }).complete('s', 'u', { model: 'gpt-4o', skipCache: true });
    expect(JSON.parse(fetchFn.mock.calls[0][1].body).model).toBe('qwen2.5:7b');
  });

  it('provider ollama: uses the shared line and maps a hosted name', async () => {
    const p = enable();
    const create = vi.fn();
    const c = client(create, { provider: 'ollama', model: 'qwen2.5:7b' });
    await c.complete('s', 'u', { model: 'gpt-4o-mini', skipCache: true });
    expect(create).not.toHaveBeenCalled();
    expect(costTracker.recordCost.mock.calls[0][1]).toBe('qwen2.5:7b');
    expect(c.expectedPricing()).toEqual({ input: 0, output: 0 });
    expect(p.local.line.stats().running).toBe(0);
    expect(platformAnswersLocally({ LLM_PROVIDER: 'ollama' })).toBe(true);
    expect(platformAnswersLocally({ LLM_PROVIDER: 'openai' })).toBe(false);
  });

  it('both gone: null at once, one line without text of the provider', async () => {
    fetchFn = vi.fn(async () => { throw new TypeError('fetch failed'); });
    enable();
    const create = vi.fn(async () => { throw noCredit(); });
    expect(await client(create).complete('s', 'PROMPT', { skipCache: true })).toBeNull();
    expect(create).toHaveBeenCalledTimes(1);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    const text = JSON.stringify(warn.mock.calls);
    expect(text).toContain('local_unreachable');
    expect(text).not.toMatch(/SECRET|PROMPT/);
  });

  it('without the fallback (scripts), and for a client that opted out: no local answer, no waiting', async () => {
    const create = vi.fn(async () => { throw noCredit(); });
    expect(await client(create).complete('s', 'u', { skipCache: true })).toBeNull();
    expect(create).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(warn.mock.calls)).toContain('OpenAI has no credit');
    enable();
    expect(await client(create, { localFallback: false }).complete('s', 'u', { skipCache: true })).toBeNull();
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('a real rate limit is waited for as before', async () => {
    vi.useFakeTimers();
    try {
      enable();
      let i = 0;
      const create = vi.fn(async () => { if (i++ === 0) throw Object.assign(new Error('x'), { status: 429, code: 'rate_limit_exceeded' }); return remoteOk(); });
      const p = client(create).complete('s', 'u', { skipCache: true });
      await vi.advanceTimersByTimeAsync(15000);
      expect((await p).content).toBe('remote answer');
      expect(fetchFn).not.toHaveBeenCalled();
      expect(costTracker.recordCost.mock.calls[0][1]).toBe('gpt-4o-mini');
    } finally { vi.useRealTimers(); }
  });
});

describe('LLMGateway', () => {
  const respond = (status, body) => ({ ok: status === 200, status, text: async () => JSON.stringify(body), json: async () => body });
  beforeEach(() => vi.stubEnv('OPENAI_API_KEY', 'sk-test'));
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

  it('names the local model and ollama when it stood in', async () => {
    enable();
    vi.stubGlobal('fetch', vi.fn(async () => respond(429, { error: { code: 'credit_balance_exhausted', type: 'insufficient_quota' } })));
    const g = new LLMGateway();
    const r = await g.complete({ model: 'gpt-4o-mini', messages: [{ role: 'user', content: 'x' }] });
    expect(r).toMatchObject({ content: 'local answer', provider: 'ollama', model: 'qwen2.5:7b', tokens: 10 });
    expect(g.stats.byModel).toEqual({ 'qwen2.5:7b': 1 });
    expect(g.stats.byProvider).toEqual({ ollama: 1 });
  });
  it('a rate limit, and a script without credit, still throw', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => respond(429, { error: { code: 'insufficient_quota' } })));
    await expect(new LLMGateway().complete({ model: 'gpt-4o-mini', messages: [] })).rejects.toMatchObject({ status: 429 });
    enable();
    vi.stubGlobal('fetch', vi.fn(async () => respond(429, { error: { code: 'rate_limit_exceeded' } })));
    await expect(new LLMGateway().complete({ model: 'gpt-4o-mini', messages: [] })).rejects.toMatchObject({ status: 429 });
    expect(fetchFn).not.toHaveBeenCalled();
  });
});
