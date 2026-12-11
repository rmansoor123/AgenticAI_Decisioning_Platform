import { describe, it, expect, vi } from 'vitest';
import { UsdCap } from '../../classifier/generate-training.js';
import { capLlmClient, capOpenAIClient, CapReachedError } from '../capped-llm.js';
import { createRunBudget } from '../run-budget.js';
import { LLMClient } from '../../../../agents/core/llm-client.js';

const worstOf = (system, user, maxTokens = 2048) => ((Buffer.byteLength(system) + Buffer.byteLength(user) + 32) * 0.15 + maxTokens * 0.6) / 1e6;

describe('capLlmClient (per attempt, plan d1 ruling 13a)', () => {
  it('reserves the worst case, then settles to the real usage', async () => {
    const cap = new UsdCap(0.01);
    const client = { _callOpenAI: vi.fn(async () => ({ content: 'ok', inputTokens: 1000, outputTokens: 100 })) };
    const { stats } = capLlmClient(client, cap);
    await client._callOpenAI('gpt-4o-mini', 0.3, 's', 'u', {});
    expect(cap.spentUsd).toBeCloseTo((1000 * 0.15 + 100 * 0.6) / 1e6, 10);
    expect(stats).toEqual({ attempts: 1, failed: 0, refused: 0 });
  });

  it('a failed or usage-less attempt stays charged at its worst case', async () => {
    const cap = new UsdCap(0.01);
    const client = { _callOpenAI: vi.fn(async () => { throw Object.assign(new Error('boom'), { status: 500 }); }) };
    capLlmClient(client, cap);
    await expect(client._callOpenAI('gpt-4o-mini', 0.3, 's', 'u', {})).rejects.toThrow('provider call failed');
    expect(cap.spentUsd).toBeCloseTo(worstOf('s', 'u'), 10);
    const cap2 = new UsdCap(0.01);
    const c2 = { _callOpenAI: async () => ({ content: 'x', inputTokens: 0, outputTokens: 0 }) };
    capLlmClient(c2, cap2);
    await c2._callOpenAI('gpt-4o-mini', 0.3, 's', 'u', { maxTokens: 100 });
    expect(cap2.spentUsd).toBeCloseTo(worstOf('s', 'u', 100), 10);
  });

  it('refuses an attempt that does not fit (no call, onStop), rejects unpriced models, and restores the original', async () => {
    const onStop = vi.fn();
    const cap = new UsdCap(0.001);
    const inner = vi.fn();
    const client = { _callOpenAI: inner };
    const { restore, stats } = capLlmClient(client, cap, { onStop });
    const err = await client._callOpenAI('gpt-4o-mini', 0.3, 's', 'u', {}).catch(e => e);
    expect(err).toBeInstanceOf(CapReachedError);
    expect(err.status).toBeUndefined();
    expect(inner).not.toHaveBeenCalled();
    expect(onStop).toHaveBeenCalledWith('cap');
    expect(stats.refused).toBe(1);
    await expect(client._callOpenAI('no-such-model', 0.3, 's', 'u', {})).rejects.toThrow(/pricing/);
    restore();
    expect(client._callOpenAI).toBe(inner);
  });

  it('on a real LLMClient every attempt is capped and a refusal is never retried', async () => {
    const llm = new LLMClient({ useLlm: false });
    llm.enabled = true;
    llm.provider = 'openai';
    llm.model = 'gpt-4o-mini';
    const create = vi.fn(async () => ({ choices: [{ message: { content: 'fine' } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }));
    llm.client = { chat: { completions: { create } } };
    const cap = new UsdCap(0.01);
    const { restore } = capLlmClient(llm, cap);
    const r = await llm.complete('sys', 'user', { skipCache: true, agentId: 'SAFETY_UNIT' });
    expect(r.content).toBe('fine');
    expect(cap.spentUsd).toBeCloseTo((10 * 0.15 + 5 * 0.6) / 1e6, 10);
    cap.spentUsd = cap.maxUsd;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await llm.complete('sys', 'user', { skipCache: true, agentId: 'SAFETY_UNIT' })).toBe(null);
    expect(create).toHaveBeenCalledTimes(1);
    warn.mockRestore();
    restore();
  });
});

describe('capLlmClient SDK retries (plan d1 F6)', () => {
  it('turns the SDK auto-retries off and bounds the timeout while wrapped, and restores both', () => {
    const llm = { client: { maxRetries: 2, timeout: 600000 }, _callOpenAI: async () => ({}) };
    const { restore } = capLlmClient(llm, new UsdCap(0.01));
    expect(llm.client.maxRetries).toBe(0);
    expect(llm.client.timeout).toBe(60000);
    restore();
    expect(llm.client.maxRetries).toBe(2);
    expect(llm.client.timeout).toBe(600000);
  });
});

describe('capOpenAIClient (plan d1 F5)', () => {
  const mk = (impl) => ({ chat: { completions: { create: vi.fn(impl) } } });
  const params = { model: 'gpt-4o-mini', max_tokens: 100, n: 2, messages: [{ role: 'system', content: 'sys' }, { role: 'user', content: 'usr' }] };
  const worst = ((3 + 3 + 32) * 0.15 + 100 * 2 * 0.6) / 1e6;

  it('records the worst case before the call and settles to usage after', async () => {
    const cap = new UsdCap(0.01);
    let during;
    const oa = mk(async () => { during = cap.spentUsd; return { usage: { prompt_tokens: 10, completion_tokens: 5 }, choices: [] }; });
    capOpenAIClient(oa, cap);
    await oa.chat.completions.create(params);
    expect(during).toBeCloseTo(worst, 10);
    expect(cap.spentUsd).toBeCloseTo((10 * 0.15 + 5 * 0.6) / 1e6, 10);
  });

  it('a failure keeps the worst case; a refusal makes no call and calls onStop', async () => {
    const cap = new UsdCap(0.01);
    const oa = mk(async () => { throw Object.assign(new Error('boom'), { status: 500 }); });
    capOpenAIClient(oa, cap);
    await expect(oa.chat.completions.create(params)).rejects.toThrow('provider call failed');
    expect(cap.spentUsd).toBeCloseTo(worst, 10);
    const onStop = vi.fn();
    const small = new UsdCap(0.000001);
    const ob = mk(async () => ({}));
    capOpenAIClient(ob, small, { onStop });
    const err = await ob.chat.completions.create(params).catch(e => e);
    expect(err).toBeInstanceOf(CapReachedError);
    expect(err.status).toBeUndefined();
    expect(onStop).toHaveBeenCalledWith('cap');
  });

  it('counts the json_schema and defaults max_tokens to 4096', async () => {
    const cap = new UsdCap(1);
    const oa = mk(async () => ({}));
    capOpenAIClient(oa, cap);
    const schema = { name: 's', schema: { type: 'object' } };
    await oa.chat.completions.create({ model: 'gpt-4o-mini', messages: [{ role: 'user', content: 'u' }], response_format: { type: 'json_schema', json_schema: schema } });
    const bytes = 1 + 32 + Buffer.byteLength(JSON.stringify(schema));
    expect(cap.spentUsd).toBeCloseTo((bytes * 0.15 + 4096 * 0.6) / 1e6, 10);
  });
});

describe('createRunBudget (plan d1 F5: pass-through)', () => {
  it('never double-charges: canSpend only checks fit, record is a no-op', async () => {
    const cap = new UsdCap(0.01);
    const b = createRunBudget(cap);
    expect(await b.canSpend(0.005)).toBeTruthy();
    expect(await b.canSpend(0.02)).toBe(false);
    await b.record(0.004);
    await b.record(0.004, { any: 1 });
    expect(cap.spentUsd).toBe(0);
    expect(await b.spentToday()).toBe(0);
    expect(b.dailyCapUsd).toBe(0.01);
  });
});

describe('provider error text (D3, fix I1)', () => {
  it('capLlmClient and capOpenAIClient rethrow name + status only, and LLMClient logs only the status while capped', async () => {
    const secret = 'Incorrect API key provided: sk-proj-xxxx';
    const client = { _callOpenAI: async () => { throw Object.assign(new Error(secret), { status: 401 }); } };
    capLlmClient(client, new UsdCap(0.01));
    const err = await client._callOpenAI('gpt-4o-mini', 0.3, 's', 'u', {}).catch(e => e);
    expect(err.message).not.toContain('sk-proj');
    expect(err.status).toBe(401);
    const oa = { chat: { completions: { create: async () => { throw Object.assign(new Error(secret), { status: 500 }); } } } };
    capOpenAIClient(oa, new UsdCap(0.01));
    const e2 = await oa.chat.completions.create({ model: 'gpt-4o-mini', messages: [{ role: 'user', content: 'x' }], max_tokens: 10 }).catch(e => e);
    expect(e2.message).not.toContain('sk-proj');
    expect(e2.status).toBe(500);

    const llm = new LLMClient({ provider: 'openai', model: 'gpt-4o-mini', useLlm: true });
    llm.enabled = true;
    llm._callOpenAI = async () => { throw Object.assign(new Error(secret), { status: 401 }); };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { restore } = capLlmClient(llm, new UsdCap(0.01));
    expect(await llm.complete('s', 'u', { skipCache: true })).toBeNull();
    expect(warn.mock.calls.flat().join(' ')).not.toContain('sk-proj');
    restore();
    expect(Object.hasOwn(llm, 'logErrorDetail')).toBe(false);
    warn.mockRestore();
  });
});
