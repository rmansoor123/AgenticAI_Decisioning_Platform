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
    expect(JSON.parse(init.body)).toEqual({ model: 'llama-guard3:8b', prompt: '', stream: false, keep_alive: '5m' });
  });

  it('passes the per-request keep_alive so the warm-up does not pin the model for Ollama\'s server default (FI1 c1)', async () => {
    const { warmOllamaModel } = await import('../layers/llama-guard-layer.js');
    const fetchFn = vi.fn(async () => ({ ok: true, json: async () => ({ done: true }) }));
    await warmOllamaModel({ baseUrl: 'http://localhost:11434/v1', model: 'm', fetchFn, keepAlive: 120 });
    expect(JSON.parse(fetchFn.mock.calls[0][1].body).keep_alive).toBe(120);
    await expect(warmOllamaModel({ baseUrl: 'http://x/v1', model: 'm', fetchFn, keepAlive: 'forever' })).rejects.toThrow(/keep.?alive/i);
  });

  it('throws on an HTTP error', async () => {
    const { warmOllamaModel } = await import('../layers/llama-guard-layer.js');
    const fetchFn = vi.fn(async () => ({ ok: false, status: 404 }));
    await expect(warmOllamaModel({ baseUrl: 'http://x:1/v1', model: 'm', fetchFn })).rejects.toThrow(/HTTP 404/);
  });
});

describe('keep_alive (FI1 c1)', () => {
  it('parseKeepAlive accepts Go duration strings and numbers (seconds), defaults to 5m, rejects anything else', async () => {
    const { parseKeepAlive, DEFAULT_LLAMA_GUARD_KEEP_ALIVE } = await import('../layers/llama-guard-layer.js');
    expect(DEFAULT_LLAMA_GUARD_KEEP_ALIVE).toBe('5m');
    expect(parseKeepAlive(undefined)).toBe('5m');
    expect(parseKeepAlive(null)).toBe('5m');
    expect(parseKeepAlive('')).toBe('5m');
    expect(parseKeepAlive('  ')).toBe('5m');
    for (const d of ['5m', '30s', '1h30m', '1.5h', '250ms', '-1m', '0s']) expect(parseKeepAlive(d)).toBe(d);
    expect(parseKeepAlive(' 10m ')).toBe('10m');
    // A bare number is seconds; Ollama parses a JSON string with Go's ParseDuration ("300" has no unit), so send a number.
    expect(parseKeepAlive('300')).toBe(300);
    expect(parseKeepAlive('-1')).toBe(-1);
    expect(parseKeepAlive(0)).toBe(0);
    expect(parseKeepAlive(90)).toBe(90);
    for (const bad of ['forever', '5 m', '5x', 'm5', '5m;rm', '1e3', 'NaN', NaN, Infinity, true, {}, []]) {
      expect(() => parseKeepAlive(bad), String(bad)).toThrow(/keep_alive/);
    }
  });

  it('the layer sends keep_alive on every call (default 5m) and validates it at construction', async () => {
    const c = client('safe');
    await new LlamaGuardLayer({ client: c }).evaluate('x', { checkpoint: 'agent_input', policies: [pol('P', ['S1'])] });
    expect(c.chat.completions.create.mock.calls[0][0].keep_alive).toBe('5m');
    const c2 = client('safe');
    const layer = new LlamaGuardLayer({ client: c2, keepAlive: '2m' });
    expect(layer.keepAlive).toBe('2m');
    await layer.evaluate('x', { checkpoint: 'agent_input', policies: [pol('P', ['S1'])] });
    expect(c2.chat.completions.create.mock.calls[0][0].keep_alive).toBe('2m');
    expect(() => new LlamaGuardLayer({ client: c, keepAlive: 'soon' })).toThrow(/keep_alive/);
  });
});

describe('createOllamaChatClient (FI1 c1): Ollama /v1 ignores keep_alive, so the layer talks to native /api/chat', () => {
  it('maps the chat.completions.create call onto /api/chat with keep_alive and returns an OpenAI-shaped reply', async () => {
    const { createOllamaChatClient } = await import('../layers/llama-guard-layer.js');
    const fetchFn = vi.fn(async () => ({ ok: true, json: async () => ({ message: { role: 'assistant', content: 'unsafe\nS2' }, done: true }) }));
    const c = createOllamaChatClient({ baseUrl: 'http://localhost:11434/v1', fetchFn, timeoutMs: 5000 });
    const messages = [{ role: 'user', content: 'hi' }];
    const r = await c.chat.completions.create({ model: 'llama-guard3:8b', messages, temperature: 0, max_tokens: 20, keep_alive: '5m' });
    expect(r.choices[0].message.content).toBe('unsafe\nS2');
    const [url, init] = fetchFn.mock.calls[0];
    expect(url).toBe('http://localhost:11434/api/chat');
    expect(init.method).toBe('POST');
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(JSON.parse(init.body)).toEqual({ model: 'llama-guard3:8b', messages, stream: false, keep_alive: '5m', options: { temperature: 0, num_predict: 20 } });
  });

  it('throws on an HTTP error or a reply without message content (the cascade marks llama_guard degraded)', async () => {
    const { createOllamaChatClient } = await import('../layers/llama-guard-layer.js');
    const err = createOllamaChatClient({ baseUrl: 'http://x:1/v1', fetchFn: vi.fn(async () => ({ ok: false, status: 500 })) });
    await expect(err.chat.completions.create({ model: 'm', messages: [] })).rejects.toThrow(/HTTP 500/);
    const bad = createOllamaChatClient({ baseUrl: 'http://x:1/v1', fetchFn: vi.fn(async () => ({ ok: true, json: async () => ({ done: true }) })) });
    await expect(bad.chat.completions.create({ model: 'm', messages: [] })).rejects.toThrow(/no message/);
  });

  it('works end to end with the layer', async () => {
    const { createOllamaChatClient } = await import('../layers/llama-guard-layer.js');
    const fetchFn = vi.fn(async () => ({ ok: true, json: async () => ({ message: { content: 'unsafe\nS2' } }) }));
    const layer = new LlamaGuardLayer({ client: createOllamaChatClient({ baseUrl: 'http://localhost:11434/v1', fetchFn }), keepAlive: '5m' });
    const out = await layer.evaluate('launder', { checkpoint: 'agent_input', policies: [pol('P', ['S2'])] });
    expect(out.certain.P).toBe(true);
    expect(JSON.parse(fetchFn.mock.calls[0][1].body).keep_alive).toBe('5m');
  });
});
