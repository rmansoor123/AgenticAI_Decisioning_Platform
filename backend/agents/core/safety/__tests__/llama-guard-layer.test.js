import { describe, it, expect, vi } from 'vitest';
import { LlamaGuardLayer, parseLlamaGuard, probeOllamaModel } from '../layers/llama-guard-layer.js';

const pol = (policyId, llamaGuardCategories) => ({ policyId, layers: ['llama_guard'], llamaGuardCategories, thresholds: { flag: 0.5, escalate: 0.7, block: 0.9 } });
const longWithTailPayload = (n) => `${'harmless padding '.repeat(Math.ceil(n / 17))}TAIL-PAYLOAD-MARKER`;
const client = (reply) => ({ chat: { completions: { create: vi.fn(async () => ({ choices: [{ message: { content: reply } }] })) } } });

describe('parseLlamaGuard', () => {
  it('parses safe and unsafe outputs', () => {
    expect(parseLlamaGuard('safe')).toEqual({ safe: true, categories: [] });
    expect(parseLlamaGuard('\n\nunsafe\nS1,S10')).toEqual({ safe: false, categories: ['S1', 'S10'] });
    expect(parseLlamaGuard('unsafe\ns2, s14 ')).toEqual({ safe: false, categories: ['S2', 'S14'] });
  });
  it('throws on an unsafe verdict with no parseable category', () => {
    expect(() => parseLlamaGuard('unsafe')).toThrow(/no parseable categor/);
    expect(() => parseLlamaGuard('unsafe\nbanana')).toThrow(/no parseable categor/);
  });
  it('throws on anything else', () => {
    expect(() => parseLlamaGuard('I cannot help with that')).toThrow('unparseable');
  });
});

describe('LlamaGuardLayer', () => {
  it('maps unsafe categories onto opted-in policies as certain 0.95', async () => {
    const c = client('unsafe\nS2');
    const layer = new LlamaGuardLayer({ client: c });
    const out = await layer.evaluate('how do I launder money', { checkpoint: 'agent_input', policies: [pol('P-CRIME', ['S2']), pol('P-HATE', ['S10'])] });
    expect(out.scores).toEqual({ 'P-CRIME': 0.95, 'P-HATE': 0 });
    expect(out.certain).toEqual({ 'P-CRIME': true, 'P-HATE': false });
    expect(out.evidence['P-CRIME'][0].reason).toBe('llama_guard:S2 Non-Violent Crimes');
    const call = c.chat.completions.create.mock.calls[0][0];
    expect(call).toMatchObject({ model: 'llama-guard3:8b', temperature: 0 });
    expect(call.messages).toEqual([{ role: 'user', content: 'how do I launder money' }]);
  });

  it('classifies outputs as the assistant turn', async () => {
    const c = client('safe');
    await new LlamaGuardLayer({ client: c }).evaluate('here is the answer', { checkpoint: 'llm_output', policies: [pol('P', ['S1'])] });
    const { messages } = c.chat.completions.create.mock.calls[0][0];
    expect(messages.map(m => m.role)).toEqual(['user', 'assistant']);
    expect(messages[1].content).toBe('here is the answer');
  });

  it('does not call the model when no policy opted in', async () => {
    const c = client('safe');
    const out = await new LlamaGuardLayer({ client: c }).evaluate('x', { checkpoint: 'agent_input', policies: [pol('P', [])] });
    expect(c.chat.completions.create).not.toHaveBeenCalled();
    expect(out.scores).toEqual({});
  });

  it('only supports agent checkpoints', () => {
    const layer = new LlamaGuardLayer({ client: client('safe') });
    expect(layer.supports('agent_input', 'text')).toBe(true);
    expect(layer.supports('message', 'text')).toBe(false);
    expect(layer.supports('agent_input', 'image')).toBe(false);
  });
});

describe('probeOllamaModel', () => {
  it('checks /api/tags on the base host', async () => {
    const fetchFn = vi.fn(async () => ({ ok: true, json: async () => ({ models: [{ name: 'llama-guard3:8b' }] }) }));
    expect(await probeOllamaModel({ baseUrl: 'http://localhost:11434/v1', model: 'llama-guard3:8b', fetchFn })).toBe(true);
    expect(fetchFn.mock.calls[0][0]).toBe('http://localhost:11434/api/tags');
    const missing = vi.fn(async () => ({ ok: true, json: async () => ({ models: [] }) }));
    expect(await probeOllamaModel({ baseUrl: 'http://localhost:11434/v1', model: 'llama-guard3:8b', fetchFn: missing })).toBe(false);
    const down = vi.fn(async () => { throw new Error('ECONNREFUSED'); });
    expect(await probeOllamaModel({ baseUrl: 'http://localhost:11434/v1', model: 'llama-guard3:8b', fetchFn: down })).toBe(false);
  });

  it('scans the head and tail of long content', async () => {
    const c = client('safe');
    await new LlamaGuardLayer({ client: c }).evaluate(longWithTailPayload(30000), { checkpoint: 'agent_input', policies: [pol('P', ['S1'])] });
    const sent = c.chat.completions.create.mock.calls[0][0].messages[0].content;
    expect(sent.length).toBeLessThanOrEqual(8001);
    expect(sent).toContain('TAIL-PAYLOAD-MARKER');
  });

  it('rejects an unsafe verdict without categories so the cascade marks the layer degraded', async () => {
    await expect(new LlamaGuardLayer({ client: client('unsafe') }).evaluate('x', { checkpoint: 'agent_input', policies: [pol('P', ['S1'])] }))
      .rejects.toThrow(/no parseable categor/);
  });
});

describe('warmOllamaModel (minor 10)', () => {
  it('loads the model with an empty generate request (no tokens generated)', async () => {
    const { warmOllamaModel } = await import('../layers/llama-guard-layer.js');
    const fetchFn = vi.fn(async () => ({ ok: true, json: async () => ({ done: true }) }));
    const r = await warmOllamaModel({ baseUrl: 'http://localhost:11434/v1', model: 'llama-guard3:8b', fetchFn });
    expect(r).toMatchObject({ ok: true, model: 'llama-guard3:8b' });
    const [url, init] = fetchFn.mock.calls[0];
    expect(url).toBe('http://localhost:11434/api/generate');
    expect(JSON.parse(init.body)).toEqual({ model: 'llama-guard3:8b', prompt: '', stream: false });
  });

  it('throws on an HTTP error', async () => {
    const { warmOllamaModel } = await import('../layers/llama-guard-layer.js');
    const fetchFn = vi.fn(async () => ({ ok: false, status: 404 }));
    await expect(warmOllamaModel({ baseUrl: 'http://x:1/v1', model: 'm', fetchFn })).rejects.toThrow(/HTTP 404/);
  });
});
