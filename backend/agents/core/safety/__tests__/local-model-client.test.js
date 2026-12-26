// The client of the local Ollama model: address check, waiting line, native request, and answers that are refused.
import { describe, it, expect, vi } from 'vitest';
import {
  LocalLine, LocalModelError, createLocalModelClient, isHostedModelName, isLocalAddress, localModelName, matchesSchema
} from '../../local-model-client.js';
import { getCostTracker, modelPricing } from '../../cost-tracker.js';

const reply = (content, extra = {}) => ({ ok: true, status: 200, json: async () => ({ message: { content }, done: true, done_reason: 'stop', prompt_eval_count: 12, eval_count: 5, ...extra }) });
const client = (fetchFn, opts = {}) => createLocalModelClient({ baseUrl: 'http://localhost:11434/v1', model: 'qwen2.5:7b', fetchFn, line: new LocalLine(), ...opts });
const ask = (c, params = {}, opts) => c.chat.completions.create({ model: 'gpt-4o-mini', temperature: 0, max_tokens: 50, messages: [{ role: 'user', content: 'hi' }], ...params }, opts);
const SCHEMA = { type: 'json_schema', json_schema: { name: 'x', schema: { type: 'object', required: ['verdict', 'score'], properties: { verdict: { type: 'string', enum: ['a', 'b'] }, score: { type: 'number' } } } } };
const codeOf = (p) => p.then(() => null, (e) => e.code);

describe('names and addresses', () => {
  it('tells hosted model names from local ones, gpt-oss being a local model', () => {
    for (const n of ['gpt-4o-mini', 'gpt-4o', 'o3', 'o1-mini', 'chatgpt-4o-latest', 'ft:gpt-4o-mini:org::id', 'claude-haiku-4-5-20251001', 'omni-moderation-latest']) expect(isHostedModelName(n), n).toBe(true);
    for (const n of ['qwen2.5:7b', 'gpt-oss:20b', 'llama-guard3:8b', 'mistral:7b', 'openhermes:7b', '', null]) expect(isHostedModelName(n), String(n)).toBe(false);
  });
  it('accepts this machine and private networks only', () => {
    for (const u of ['http://localhost:11434/v1', 'http://127.0.0.1:11434', 'http://[::1]:11434/v1', 'http://ollama:11434/v1', 'http://192.168.1.4:11434', 'http://10.0.0.2', 'http://172.20.1.1', 'http://host.docker.internal:11434/v1']) expect(isLocalAddress(u), u).toBe(true);
    for (const u of ['https://api.openai.com/v1', 'https://ollama.com/v1', 'http://172.40.1.1', 'http://8.8.8.8', 'http://127.0.0.1.evil.example', 'not a url', '', 'http://134744072/']) expect(isLocalAddress(u), u).toBe(false);
  });
  it('picks the local model from the settings and never a hosted name', () => {
    expect(localModelName({})).toBe('qwen2.5:7b');
    expect(localModelName({ LLM_PROVIDER: 'ollama', LLM_MODEL: 'llama3:8b' })).toBe('llama3:8b');
    expect(localModelName({ LLM_PROVIDER: 'openai', LLM_MODEL: 'gpt-4o-mini' })).toBe('qwen2.5:7b');
    expect(localModelName({ LLM_LOCAL_MODEL: 'mistral:7b', LLM_MODEL: 'gpt-4o-mini' })).toBe('mistral:7b');
    expect(localModelName({ LLM_LOCAL_MODEL: 'gpt-4o' })).toBe('qwen2.5:7b');
  });
});

describe('a local call', () => {
  it('maps the hosted name, asks the native endpoint with a fixed context, and carries its real name', async () => {
    const fetchFn = vi.fn(async () => reply('hello'));
    const r = await ask(client(fetchFn, { contextTokens: 16384 }));
    const [url, init] = fetchFn.mock.calls[0];
    expect(url).toBe('http://localhost:11434/api/chat');
    expect(init.redirect).toBe('error');
    expect(JSON.parse(init.body)).toMatchObject({ model: 'qwen2.5:7b', stream: false, truncate: false, options: { temperature: 0, num_predict: 50, num_ctx: 16384 } });
    expect(r).toMatchObject({ model: 'qwen2.5:7b', localModel: 'qwen2.5:7b', usage: { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 }, choices: [{ message: { content: 'hello' }, finish_reason: 'stop' }] });
  });
  it('keeps a local name given by the caller', async () => {
    expect((await ask(client(async () => reply('x')), { model: 'llama3:8b' })).model).toBe('llama3:8b');
  });
  it('costs nothing, while the published price list stays without the local model', async () => {
    await ask(client(async () => reply('x')));
    expect(getCostTracker().recordCost('T', 'qwen2.5:7b', 1e6, 1e6).costUsd).toBe(0);
    expect(modelPricing('qwen2.5:7b')).toBeNull();
  });
  it('passes the schema on and accepts a fitting answer', async () => {
    const fetchFn = vi.fn(async () => reply('{"verdict":"a","score":0.4}'));
    await ask(client(fetchFn), { response_format: SCHEMA });
    expect(JSON.parse(fetchFn.mock.calls[0][1].body).format).toEqual(SCHEMA.json_schema.schema);
  });
  it.each([
    ['not JSON', 'safe', {}, 'local_malformed'],
    ['a wrong type', '{"verdict":"a","score":"low"}', {}, 'local_malformed'],
    ['a missing field', '{"verdict":"a"}', {}, 'local_malformed'],
    ['a value outside the enum', '{"verdict":"fine","score":0}', {}, 'local_malformed'],
    ['cut off, though it parses', '{"verdict":"a","score":0}', { done_reason: 'length' }, 'local_cut_off'],
    ['a full context', '{"verdict":"a","score":0}', { prompt_eval_count: 16380, eval_count: 10 }, 'local_cut_off'],
    ['empty', '  ', {}, 'local_empty']
  ])('refuses an answer that is %s', async (_n, content, extra, code) => {
    expect(await codeOf(ask(client(async () => reply(content, extra)), { response_format: SCHEMA }))).toBe(code);
  });
  it('emulates n: one answer per sample, unusable samples left out', async () => {
    let i = 0;
    const fetchFn = vi.fn(async () => reply(i++ === 1 ? 'nonsense' : '{"verdict":"a","score":1}'));
    const r = await ask(client(fetchFn), { n: 3, response_format: SCHEMA });
    expect(fetchFn).toHaveBeenCalledTimes(3);
    expect(r.choices).toHaveLength(2);
    expect(r.usage.completion_tokens).toBe(10);
  });
  it('refuses pictures and prompts that do not fit, without a request', async () => {
    const fetchFn = vi.fn();
    expect(await codeOf(ask(client(fetchFn), { messages: [{ role: 'user', content: [{ type: 'text', text: 'read' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AA' } }] }] }))).toBe('local_no_vision');
    expect(await codeOf(ask(client(fetchFn, { contextTokens: 2048 }), { messages: [{ role: 'user', content: 'x'.repeat(9000) }] }))).toBe('local_too_long');
    expect(fetchFn).not.toHaveBeenCalled();
  });
  it('never sends anything to an address that is not local', async () => {
    const fetchFn = vi.fn();
    const c = client(fetchFn, { baseUrl: 'https://api.example.com/v1' });
    expect(c.usable).toBe(false);
    expect(await codeOf(ask(c))).toBe('local_address_refused');
    expect(fetchFn).not.toHaveBeenCalled();
  });
  it('turns failures into short codes without text of prompt or server, and without a status that would be retried', async () => {
    const cases = [
      [async () => { throw new TypeError('fetch failed SECRET'); }, 'local_unreachable'],
      [async () => { throw Object.assign(new Error('SECRET'), { name: 'TimeoutError' }); }, 'local_timeout'],
      [async () => ({ ok: false, status: 404, json: async () => ({ error: 'SECRET' }) }), 'local_model_missing'],
      [async () => ({ ok: false, status: 500, json: async () => ({ error: 'SECRET' }) }), 'local_http_500']
    ];
    for (const [f, code] of cases) {
      const err = await ask(client(f)).catch(e => e);
      expect(err).toBeInstanceOf(LocalModelError);
      expect(err).toMatchObject({ code, reason: code, local: true });
      expect(err.status).toBeUndefined();
      expect(err.message).not.toContain('SECRET');
    }
  });
});

describe('matchesSchema', () => {
  it('checks unions, arrays and integers', () => {
    expect(matchesSchema(null, { type: ['string', 'null'] })).toBe(true);
    expect(matchesSchema([1, 2], { type: 'array', items: { type: 'integer' } })).toBe(true);
    expect(matchesSchema([1.5], { type: 'array', items: { type: 'integer' } })).toBe(false);
    expect(matchesSchema([], { type: 'object' })).toBe(false);
  });
});

describe('LocalLine', () => {
  const gate = () => { let open; const p = new Promise(r => { open = r; }); return { p, open }; };
  it('runs at most two at once and lets safety calls go first', async () => {
    const line = new LocalLine({ concurrency: 2 });
    const order = [];
    const gates = [gate(), gate()];
    const first = gates.map((g, i) => line.run(async () => { order.push(`a${i}`); await g.p; }));
    const rest = [line.run(async () => order.push('agent')), line.run(async () => order.push('safety'), { priority: 'safety' })];
    await Promise.resolve();
    expect(order).toEqual(['a0', 'a1']);
    expect(line.stats()).toMatchObject({ running: 2, waiting: 2 });
    gates[0].open();
    await Promise.all([first[0], ...rest]);
    expect(order).toEqual(['a0', 'a1', 'safety', 'agent']);
    gates[1].open();
    await first[1];
    expect(line.stats()).toMatchObject({ running: 0, waiting: 0 });
  });
  it('refuses when full; a safety call takes the place of the last other call', async () => {
    const line = new LocalLine({ concurrency: 1, limit: 1 });
    const g = gate();
    const running = line.run(() => g.p);
    const waiting = line.run(async () => 'agent').catch(e => e.code);
    expect(await line.run(async () => 1).catch(e => e.code)).toBe('local_busy');
    const safety = line.run(async () => 'safety', { priority: 'safety' });
    expect(await waiting).toBe('local_busy');
    g.open();
    await running;
    expect(await safety).toBe('safety');
  });
  it('gives up waiting after the limit', async () => {
    vi.useFakeTimers();
    try {
      const line = new LocalLine({ concurrency: 1, maxWaitMs: 1000 });
      const g = gate();
      const running = line.run(() => g.p);
      const late = line.run(async () => 1).catch(e => e.code);
      await vi.advanceTimersByTimeAsync(1001);
      expect(await late).toBe('local_busy');
      g.open();
      await running;
    } finally { vi.useRealTimers(); }
  });
  it('goes on after a call that failed', async () => {
    const line = new LocalLine({ concurrency: 1 });
    await expect(line.run(async () => { throw new Error('x'); })).rejects.toThrow('x');
    expect(await line.run(async () => 2)).toBe(2);
  });
});
