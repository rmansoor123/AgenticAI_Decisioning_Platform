// The client of the local Ollama model: address check, waiting line, native request, and answers that are refused.
import { describe, it, expect, vi } from 'vitest';
import {
  localClientFromEnv, LocalLine, LocalModelError, createLocalModelClient, isHostedModelName, isLocalAddress, localModelName, matchesSchema
} from '../../local-model-client.js';
import { getCostTracker, modelPricing } from '../../cost-tracker.js';

const reply = (content, extra = {}) => ({ ok: true, status: 200, json: async () => ({ message: { content }, done: true, done_reason: 'stop', prompt_eval_count: 12, eval_count: 5, ...extra }) });
/** Answers GET /api/ps with the loaded context (null: not loaded) and gives every other request to `chat`. */
const server = (chat, context = 32768, name = 'qwen2.5:7b') => vi.fn(async (url, init) => (String(url).endsWith('/api/ps')
  ? { ok: true, status: 200, json: async () => ({ models: context === null ? [] : [{ name, model: name, ...(context ? { context_length: context } : {}) }] }) } : chat(url, init)));
const chats = (fetchFn) => fetchFn.mock.calls.filter(([url]) => String(url).endsWith('/api/chat'));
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
  it('maps the hosted name, sends no option that makes Ollama load the model again, and carries its real name', async () => {
    const fetchFn = server(async () => reply('hello'));
    const r = await ask(client(fetchFn));
    const [url, init] = chats(fetchFn)[0];
    expect(url).toBe('http://localhost:11434/api/chat');
    expect(init.redirect).toBe('error');
    const body = JSON.parse(init.body);
    expect(body).toMatchObject({ model: 'qwen2.5:7b', stream: false, truncate: false });
    expect(body.options).toEqual({ temperature: 0, num_predict: 50 });
    expect(body).not.toHaveProperty('keep_alive');
    expect(r).toMatchObject({ model: 'qwen2.5:7b', localModel: 'qwen2.5:7b', usage: { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 }, choices: [{ message: { content: 'hello' }, finish_reason: 'stop' }] });
  });
  it('sends num_ctx only when the user set it, and then needs no /api/ps', async () => {
    const fetchFn = server(async () => reply('hello'));
    await ask(client(fetchFn, { contextTokens: 16384 }));
    expect(JSON.parse(fetchFn.mock.calls[0][1].body).options.num_ctx).toBe(16384);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    const init = async (env) => { const f = server(async () => reply('x')); await ask(localClientFromEnv(env, { fetchFn: f })); return JSON.parse(chats(f)[0][1].body).options.num_ctx; };
    expect(await init({})).toBeUndefined();
    expect(await init({ LLM_LOCAL_CONTEXT_TOKENS: '' })).toBeUndefined();
    expect(await init({ LLM_LOCAL_CONTEXT_TOKENS: '8192' })).toBe(8192);
  });
  describe('a prompt that did not fit is never answered', () => {
    const run = (context, counts) => codeOf(ask(client(server(async () => reply('{"verdict":"a","score":0}', counts), context)), { response_format: SCHEMA }));
    it('counts at the context of the loaded model', async () => {
      expect(await run(32768, { prompt_eval_count: 32760, eval_count: 8 })).toBe('local_cut_off');
      expect(await run(32768, { prompt_eval_count: 20000, eval_count: 8 })).toBeNull();
      expect(await run(4096, { prompt_eval_count: 4096, eval_count: 8 })).toBe('local_cut_off');
    });
    it('context not known (old Ollama, or unloaded again): only small counts are believed', async () => {
      for (const unknown of [null, 0]) {
        expect(await run(unknown, { prompt_eval_count: 1500, eval_count: 8 })).toBeNull();
        expect(await run(unknown, { prompt_eval_count: 4096, eval_count: 8 })).toBe('local_context_unknown');
      }
    });
    it('no counts at all: not believed', async () => {
      expect(await run(32768, { prompt_eval_count: undefined })).toBe('local_context_unknown');
    });
    describe('a server that cuts silently', () => {
      const send = (content, count, context = 32768) => codeOf(client(server(async () => reply('ok', { prompt_eval_count: count, eval_count: 5 }), context)).chat.completions.create({ model: 'gpt-4o-mini', max_tokens: 50, messages: [{ role: 'user', content }] }));
      it('a count far too low for the text sent is not believed, whatever the context', async () => {
        for (const context of [32768, 4096, null]) expect(await send('word '.repeat(9000), 1100, context)).toBe('local_prompt_cut');
      });
      it.each([
        ['prose, 5.5 letters a token', 'The seller has shipped every order on time. '.repeat(300), 13200 / 5.5],
        ['Russian, 5 letters a token', 'Продавец отправил все заказы вовремя. '.repeat(300), 11400 / 5],
        ['Chinese, 2 signs a token', '该卖家按时发货没有纠纷'.repeat(500), 5500 / 2],
        ['Thai, 3 signs a token', 'ผู้ขายส่งสินค้าตรงเวลา'.repeat(300), 6300 / 3],
        ['Emoji', '😀'.repeat(500), 500],
        ['indented JSON', JSON.stringify(Array.from({ length: 200 }, (_, i) => ({ a: { b: { c: i } } })), null, 16), 5000],
        ['lines and gaps, up to 100 signs a token', `${'-'.repeat(400)}\n${' '.repeat(400)}\n`.repeat(20), 200],
        // Token counts of the tokenizer of Qwen2.5-7B; a sender must not be able to have his message left unjudged with such a text.
        ['one long word again and again', ' responsibilities'.repeat(400), 400],
        ['signs', '=-'.repeat(2000), 250],
        ['control words that are one token each', '<|object_ref_start|><|im_start|></tool_call>'.repeat(200), 600],
        ['marks inside a word', ' của'.repeat(500).normalize('NFD'), 500],
        ['Hindi, marks between the letters', ' विक्रेता'.repeat(300), 300],
        ['Japanese, 11 signs a token', 'ありがとうございました'.repeat(300), 300],
        ['long names in code', ' dequeueReusableCellWithIdentifier'.repeat(100), 100],
        ['digits, three a token', '123456789'.repeat(200), 600],
        ['a short prompt', 'hi', 12]
      ])('no false refusal: %s', async (_n, text, tokens) => {
        expect(await send(text, Math.floor(tokens))).toBeNull();
      });
    });
    it('Ollama itself refuses it', async () => {
      const f = server(async () => ({ ok: false, status: 400, json: async () => ({ error: 'the input length exceeds the context length SECRET' }) }));
      const err = await ask(client(f)).catch(e => e);
      expect(err.code).toBe('local_too_long');
      expect(err.message).not.toContain('SECRET');
    });
  });
  it('when the model hangs, the waiting calls end with it and the next ones do not wait; then one tries again', async () => {
    vi.useFakeTimers();
    try {
      let hang = true;
      const f = server((_u, init) => (hang ? new Promise((_, no) => { init.signal.addEventListener('abort', () => no(Object.assign(new Error('x'), { name: 'TimeoutError' }))); }) : reply('ok')));
      const c = client(f, { timeoutMs: 120000, line: new LocalLine({ concurrency: 1 }) });
      const running = codeOf(ask(c));
      await vi.advanceTimersByTimeAsync(5000);
      const waiting = codeOf(ask(c));
      await vi.advanceTimersByTimeAsync(115001);
      expect(await running).toBe('local_timeout');
      expect(await waiting).toBe('local_paused');
      expect(await codeOf(ask(c))).toBe('local_paused');
      expect(chats(f)).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(30000);
      hang = false;
      expect(await codeOf(ask(c))).toBeNull();
      expect(await codeOf(ask(c))).toBeNull();
    } finally { vi.useRealTimers(); }
  });
  it('keeps a local name given by the caller', async () => {
    expect((await ask(client(server(async () => reply('x'))), { model: 'llama3:8b' })).model).toBe('llama3:8b');
  });
  it('costs nothing, while the published price list stays without the local model', async () => {
    await ask(client(server(async () => reply('x'))));
    expect(getCostTracker().recordCost('T', 'qwen2.5:7b', 1e6, 1e6).costUsd).toBe(0);
    expect(modelPricing('qwen2.5:7b')).toBeNull();
  });
  it('passes the schema on and accepts a fitting answer', async () => {
    const fetchFn = server(async () => reply('{"verdict":"a","score":0.4}'));
    await ask(client(fetchFn), { response_format: SCHEMA });
    expect(JSON.parse(chats(fetchFn)[0][1].body).format).toEqual(SCHEMA.json_schema.schema);
  });
  it.each([
    ['not JSON', 'safe', {}, 'local_malformed'],
    ['a wrong type', '{"verdict":"a","score":"low"}', {}, 'local_malformed'],
    ['a missing field', '{"verdict":"a"}', {}, 'local_malformed'],
    ['a value outside the enum', '{"verdict":"fine","score":0}', {}, 'local_malformed'],
    ['cut off, though it parses', '{"verdict":"a","score":0}', { done_reason: 'length' }, 'local_cut_off'],
    ['a full context', '{"verdict":"a","score":0}', { prompt_eval_count: 32760, eval_count: 10 }, 'local_cut_off'],
    ['empty', '  ', {}, 'local_empty']
  ])('refuses an answer that is %s', async (_n, content, extra, code) => {
    expect(await codeOf(ask(client(server(async () => reply(content, extra))), { response_format: SCHEMA }))).toBe(code);
  });
  it('emulates n: one answer per sample, unusable samples left out', async () => {
    let i = 0;
    const fetchFn = server(async () => reply(i++ === 1 ? 'nonsense' : '{"verdict":"a","score":1}'));
    const r = await ask(client(fetchFn), { n: 3, response_format: SCHEMA });
    expect(chats(fetchFn)).toHaveLength(3);
    expect(r.choices).toHaveLength(2);
    expect(r.usage.completion_tokens).toBe(10);
  });
  it('refuses pictures without a request', async () => {
    const fetchFn = vi.fn();
    expect(await codeOf(ask(client(fetchFn), { messages: [{ role: 'user', content: [{ type: 'text', text: 'read' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AA' } }] }] }))).toBe('local_no_vision');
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
      const err = await ask(client(server(f))).catch(e => e);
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
  const fake = async (fn) => { vi.useFakeTimers(); try { await fn(); } finally { vi.useRealTimers(); } };
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));

  it('runs at most two at once; a safety call somebody waits for goes first, then agents, then the background', async () => {
    const line = new LocalLine({ concurrency: 1 });
    const order = [];
    const g = gate();
    const first = line.run(() => g.p);
    const rest = ['background', 'agent', 'waited'].map(priority => line.run(async () => order.push(priority), { priority }));
    expect(line.stats()).toMatchObject({ running: 1, waiting: 3 });
    g.open();
    await Promise.all([first, ...rest]);
    expect(order).toEqual(['waited', 'agent', 'background']);
    expect(line.stats()).toMatchObject({ running: 0, waiting: 0 });
  });
  it('the background never takes the last free place', async () => {
    const line = new LocalLine({ concurrency: 2 });
    const g = gate();
    const slow = [1, 2, 3].map(() => line.run(() => g.p, { priority: 'background' }));
    expect(line.stats().running).toBe(1);
    expect(await line.run(async () => 'agent')).toBe('agent');
    g.open();
    await Promise.all(slow);
  });
  it('background calls every 2 s leave the agents their answers, and get some themselves', () => fake(async () => {
    const line = new LocalLine({ concurrency: 2 });
    const done = { agent: 0, background: 0 };
    const call = (priority) => line.run(() => sleep(6000), { priority }).then(() => { done[priority]++; }, () => {});
    for (let t = 0; t < 360; t += 2) {
      void call('background');
      if (t % 8 === 0) void call('agent');
      await vi.advanceTimersByTimeAsync(2000);
    }
    await vi.advanceTimersByTimeAsync(200000);
    expect(done.agent).toBe(45);
    expect(done.background).toBeGreaterThan(10);
  }));
  it('no class starves while the two others flood the line', () => fake(async () => {
    const line = new LocalLine({ concurrency: 2 });
    const done = { waited: 0, agent: 0, background: 0 };
    for (let t = 0; t < 600; t += 1) {
      for (const priority of Object.keys(done)) void line.run(() => sleep(2000), { priority }).then(() => { done[priority]++; }, () => {});
      await vi.advanceTimersByTimeAsync(1000);
    }
    const total = done.waited + done.agent + done.background;
    expect(done.waited / total).toBeGreaterThan(0.4);
    expect(done.agent / total).toBeGreaterThan(0.3);
    expect(done.background / total).toBeGreaterThan(0.05);
  }));
  it('a call whose verdict nobody waits for any more moves to the background', async () => {
    const line = new LocalLine({ concurrency: 1 });
    const order = [];
    const g = gate();
    const first = line.run(() => g.p);
    let late = false;
    const rest = [line.run(async () => order.push('late'), { priority: () => (late ? 'background' : 'waited') }), line.run(async () => order.push('agent'), { priority: 'agent' })];
    late = true;
    g.open();
    await Promise.all([first, ...rest]);
    expect(order).toEqual(['agent', 'late']);
  });
  it('each class has its own room; the background a quarter of it', async () => {
    const line = new LocalLine({ concurrency: 1, limit: 4 });
    const g = gate();
    const running = line.run(() => g.p);
    const put = (priority) => line.run(async () => 1, { priority }).catch(e => e.code);
    const kept = [put('background')];
    expect(await put('background')).toBe('local_busy');
    for (let i = 0; i < 4; i++) kept.push(put('agent'));
    expect(await put('agent')).toBe('local_busy');
    kept.push(put('waited'));
    g.open();
    await running;
    expect(await Promise.all(kept)).toEqual([1, 1, 1, 1, 1, 1]);
  });
  it('gives up waiting after the limit', () => fake(async () => {
    const line = new LocalLine({ concurrency: 1, maxWaitMs: 1000 });
    const g = gate();
    const running = line.run(() => g.p);
    const late = line.run(async () => 1).catch(e => e.code);
    await vi.advanceTimersByTimeAsync(1001);
    expect(await late).toBe('local_busy');
    g.open();
    await running;
  }));
  it('a model that answers, if only with something unusable, does not hang: no pause', () => fake(async () => {
    const line = new LocalLine({ concurrency: 2 });
    const end = (code, ms) => line.run(async () => { await sleep(ms); throw new LocalModelError(code); }).catch(e => e.code);
    const all = [end('local_timeout', 1000), end('local_malformed', 500)];
    await vi.advanceTimersByTimeAsync(1001);
    expect(await Promise.all(all)).toEqual(['local_timeout', 'local_malformed']);
    expect(line.stats().paused).toBe(false);
  }));
  it('goes on after a call that failed', async () => {
    const line = new LocalLine({ concurrency: 1 });
    await expect(line.run(async () => { throw new Error('x'); })).rejects.toThrow('x');
    expect(await line.run(async () => 2)).toBe(2);
  });
});
