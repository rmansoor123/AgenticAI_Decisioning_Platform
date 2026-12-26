// When OpenAI has no credit: telling it from a rate limit, the state of the process, one recheck, and scripts that never fall back.
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import OpenAI from 'openai';
import {
  CreditState, OUT_OF_CREDIT_TEXT, createCreditAwareFetch, createFallbackClient, enableLocalFallback, isOutOfCredit, llmHealth, localFallback,
  onOutOfCredit, resetLocalFallback, stopWhenOutOfCredit
} from '../../llm-fallback.js';
import { LocalModelError } from '../../local-model-client.js';

export const noCredit = () => Object.assign(new Error('429 You have no credit left, key sk-SECRET'), { status: 429, code: 'credit_balance_exhausted', type: 'insufficient_quota' });
const rateLimit = () => Object.assign(new Error('429 slow down'), { status: 429, code: 'rate_limit_exceeded', type: 'tokens' });
const ok = (content = 'remote') => ({ model: 'gpt-4o-mini-2024-07-18', choices: [{ message: { content }, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 2 } });
const localReply = () => ({ ok: true, status: 200, json: async () => ({ message: { content: 'local' }, done: true, done_reason: 'stop', prompt_eval_count: 4, eval_count: 2 }) });
const PARAMS = { model: 'gpt-4o-mini', messages: [{ role: 'user', content: 'PROMPT-TEXT' }] };
const MIN = 60000;

let now;
let log;
let fetchFn;
const start = (env = {}) => enableLocalFallback({ env: { OPENAI_API_KEY: 'sk-test', ...env }, clock: () => now, fetchFn, log });
beforeEach(() => { now = 1_000_000; log = vi.fn(); fetchFn = vi.fn(async () => localReply()); });
afterEach(() => resetLocalFallback());

describe('isOutOfCredit', () => {
  it('goes by code, type or 402, never by 429 alone and never by the text', () => {
    for (const e of [noCredit(), { status: 429, code: 'insufficient_quota' }, { status: 429, code: 'billing_not_active' }, { status: 429, type: 'insufficient_quota' }, { status: 400, code: 'billing_hard_limit_reached' }, { status: 402 }, { status: 429, error: { code: 'insufficient_quota' } }]) expect(isOutOfCredit(e)).toBe(true);
    for (const e of [rateLimit(), { status: 429 }, { status: 429, message: 'insufficient_quota' }, { status: 401, code: 'invalid_api_key' }, { status: 403 }, { status: 500 }, new Error('x'), null, undefined, new LocalModelError('local_timeout')]) expect(isOutOfCredit(e)).toBe(false);
  });
});

describe('the OpenAI SDK', () => {
  const sdk = (bodies) => {
    const send = vi.fn(async () => { const [status, error] = bodies.length > 1 ? bodies.shift() : bodies[0]; return new Response(JSON.stringify(error ? { error } : ok()), { status, headers: { 'content-type': 'application/json', 'retry-after-ms': '1' } }); });
    return { send, client: new OpenAI({ apiKey: 'sk-test', maxRetries: 2, fetch: createCreditAwareFetch(send) }) };
  };
  it('does not retry when the credit is used up', async () => {
    const { send, client } = sdk([[429, { code: 'credit_balance_exhausted', type: 'insufficient_quota', message: 'm' }]]);
    const err = await client.chat.completions.create(PARAMS).catch(e => e);
    expect(send).toHaveBeenCalledTimes(1);
    expect(isOutOfCredit(err)).toBe(true);
  });
  it('retries a real rate limit as before', async () => {
    const { send, client } = sdk([[429, { code: 'rate_limit_exceeded', type: 'tokens', message: 'm' }], [200, null]]);
    expect((await client.chat.completions.create(PARAMS)).choices[0].message.content).toBe('remote');
    expect(send).toHaveBeenCalledTimes(2);
  });
});

describe('the fallback of the running platform', () => {
  const wrap = (create) => createFallbackClient({ remote: { chat: { completions: { create } } } });

  it('answers the same call locally, then goes there directly, and logs the change once', async () => {
    start();
    const create = vi.fn(async () => { throw noCredit(); });
    const c = wrap(create);
    const answers = await Promise.all([1, 2, 3].map(() => c.chat.completions.create(PARAMS)));
    expect(answers.map(a => a.localModel)).toEqual(Array(3).fill('qwen2.5:7b'));
    const calls = create.mock.calls.length;
    await c.chat.completions.create(PARAMS);
    expect(create).toHaveBeenCalledTimes(calls);
    expect(c.plan('gpt-4o-mini')).toEqual({ local: true, model: 'qwen2.5:7b', recheckDue: false });
    expect(log).toHaveBeenCalledTimes(1);
    const text = JSON.stringify(log.mock.calls);
    for (const secret of ['PROMPT-TEXT', 'sk-', 'no credit left']) expect(text).not.toContain(secret);
  });

  it('rechecks after the interval with one call; waiting callers get the local model; success turns back', async () => {
    start({ LLM_CREDIT_RECHECK_MINUTES: '15' });
    let mode = 'none';
    let release;
    const create = vi.fn(async () => { if (mode === 'none') throw noCredit(); await new Promise(r => { release = r; }); return ok(); });
    const c = wrap(create);
    await c.chat.completions.create(PARAMS);
    now += 15 * MIN - 1;
    await c.chat.completions.create(PARAMS);
    expect(create).toHaveBeenCalledTimes(1);
    now += 1;
    mode = 'credit';
    expect(c.plan('gpt-4o-mini')).toMatchObject({ local: false, recheckDue: true });
    const recheck = c.chat.completions.create(PARAMS);
    const others = await Promise.all([1, 2, 3, 4].map(() => c.chat.completions.create(PARAMS)));
    expect(others.every(o => o.localModel === 'qwen2.5:7b')).toBe(true);
    expect(create).toHaveBeenCalledTimes(2);
    expect(create.mock.calls[1][1]).toMatchObject({ maxRetries: 0, timeout: 30000 });
    release();
    expect((await recheck).localModel).toBeUndefined();
    expect(c.plan('gpt-4o-mini')).toEqual({ local: false, model: 'gpt-4o-mini', recheckDue: false });
    expect(log).toHaveBeenCalledTimes(2);
  });

  it('a rate limit never changes the state, neither before nor at the recheck', async () => {
    start();
    let fail = rateLimit;
    const create = vi.fn(async () => { throw fail(); });
    const c = wrap(create);
    await expect(c.chat.completions.create(PARAMS)).rejects.toMatchObject({ code: 'rate_limit_exceeded' });
    expect(fetchFn).not.toHaveBeenCalled();
    expect(localFallback().state.snapshot().state).toBe('openai');
    fail = noCredit;
    await c.chat.completions.create(PARAMS);
    now += 15 * MIN;
    fail = rateLimit;
    expect((await c.chat.completions.create(PARAMS)).localModel).toBe('qwen2.5:7b');
    expect(localFallback().state.snapshot()).toMatchObject({ state: 'local', lastRecheck: { result: 'rate_limit_exceeded' } });
    const n = create.mock.calls.length;
    await c.chat.completions.create(PARAMS);
    expect(create).toHaveBeenCalledTimes(n);   // the next try is one interval later
  });

  it('a refused key is no reason to switch', async () => {
    start();
    const c = wrap(async () => { throw Object.assign(new Error('bad key sk-1'), { status: 401, code: 'invalid_api_key' }); });
    await expect(c.chat.completions.create(PARAMS)).rejects.toMatchObject({ status: 401 });
    expect(localFallback().state.snapshot().state).toBe('openai');
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('both gone: one error with a short code, no invented answer', async () => {
    fetchFn = vi.fn(async () => { throw new TypeError('fetch failed'); });
    start();
    await expect(wrap(async () => { throw noCredit(); }).chat.completions.create(PARAMS)).rejects.toMatchObject({ code: 'local_unreachable' });
  });

  it('a late answer of a call from before the switch does not turn the state back, nor a late refusal forth', () => {
    const s = new CreditState({ recheckMs: 1000, clock: () => now, log });
    const [a, b, late] = [s.begin(), s.begin(), s.begin()];
    s.outOfCredit(a);
    s.succeeded(b);
    expect(s.snapshot().state).toBe('local');
    now += 1000;
    const r = s.begin();
    expect(r.recheck).toBe(true);
    s.succeeded(r);
    s.outOfCredit(late);
    expect(s.snapshot().state).toBe('openai');
  });

  it('a recheck whose body never ends: its caller gets a local answer in time, and the next recheck is free again', async () => {
    vi.useFakeTimers();
    try {
      start();
      let mode = 'none';
      let signal;
      const create = vi.fn(async (_p, options) => {
        if (mode === 'none') throw noCredit();
        signal = options.signal;
        return new Promise(() => {});   // status 200, and a body that never ends
      });
      const c = wrap(create);
      await c.chat.completions.create(PARAMS);
      now += 15 * MIN;
      mode = 'hang';
      const answer = c.chat.completions.create(PARAMS);
      await vi.advanceTimersByTimeAsync(30001);
      expect(await answer).toMatchObject({ localModel: 'qwen2.5:7b', remoteUnsettled: true });
      expect(signal.aborted).toBe(true);
      expect(localFallback().state.snapshot()).toMatchObject({ state: 'local', lastRecheck: { result: 'recheck_timeout' } });
      now += 15 * MIN;
      expect(c.plan('gpt-4o-mini').recheckDue).toBe(true);
    } finally { vi.useRealTimers(); }
  });
  it('an old claim expires, and its late end changes nothing', () => {
    const s = new CreditState({ recheckMs: 1000, clock: () => now, log });
    s.outOfCredit(s.begin());
    now += 1000;
    const lost = s.begin();
    expect(s.peek().recheckDue).toBe(false);
    now += 60000;
    expect(s.peek().recheckDue).toBe(true);
    const next = s.begin();
    expect(next.recheck).toBe(true);
    s.inconclusive(lost, 'late');
    expect(s.snapshot().lastRecheck).toBeNull();
    s.succeeded(next);
    s.succeeded(lost);
    expect(s.snapshot().state).toBe('openai');
    expect(log).toHaveBeenCalledTimes(2);
  });

  it('localOnly stays local although a recheck is due, and tells the caller through onLocal', async () => {
    start();
    const create = vi.fn(async () => { throw noCredit(); });
    const c = wrap(create);
    const onLocal = vi.fn();
    await c.chat.completions.create(PARAMS, { onLocal });
    expect(onLocal).toHaveBeenCalledTimes(1);
    now += 15 * MIN;
    await c.chat.completions.create(PARAMS, { localOnly: true });
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0]).toHaveLength(1);   // options of the fallback never reach the SDK
  });

  it('health shows the state and the real model, and no address, key or text of an error', async () => {
    start({ LLM_PROVIDER: 'openai', LLM_MODEL: 'gpt-4o-mini' });
    const env = { LLM_PROVIDER: 'openai', LLM_MODEL: 'gpt-4o-mini' };
    expect(llmHealth(env)).toMatchObject({ provider: 'openai', answering: { model: 'gpt-4o-mini', local: false }, fallback: { enabled: true, state: 'openai' } });
    await wrap(async () => { throw noCredit(); }).chat.completions.create(PARAMS);
    const h = llmHealth(env);
    expect(h).toMatchObject({ answering: { model: 'qwen2.5:7b', local: true }, fallback: { state: 'local', reason: 'no_credit', since: expect.any(String), nextCheckAt: expect.any(String) }, safetyJudge: { model: 'qwen2.5:7b', local: true, calibrated: false } });
    expect(JSON.stringify(h)).not.toMatch(/sk-|11434|credit left/);
    expect(llmHealth({ LLM_PROVIDER: 'ollama', LLM_MODEL: 'qwen2.5:7b', SAFETY_JUDGE_MODEL: 'qwen2.5:7b' })).toMatchObject({ answering: { model: 'qwen2.5:7b', local: true } });
  });
});

describe('scripts', () => {
  it('the default is off: no local call, the error comes through, and the listener hears of it', async () => {
    expect(localFallback()).toBeNull();
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const heard = vi.fn();
    const off = onOutOfCredit(heard);
    const c = createFallbackClient({ remote: { chat: { completions: { create: async () => { throw noCredit(); } } } } });
    await expect(c.chat.completions.create(PARAMS)).rejects.toMatchObject({ code: 'credit_balance_exhausted' });
    expect(fetchFn).not.toHaveBeenCalled();
    expect(heard).toHaveBeenCalledTimes(1);
    expect(c.plan('gpt-4o-mini')).toEqual({ local: false, model: 'gpt-4o-mini', recheckDue: false });
    expect(llmHealth({}).fallback).toEqual({ enabled: false });
    off();
    err.mockRestore();
  });
  it('stopWhenOutOfCredit ends the script with a clear line', async () => {
    const exit = vi.fn();
    const say = vi.fn();
    const off = stopWhenOutOfCredit({ exit, log: say });
    const c = createFallbackClient({ remote: { chat: { completions: { create: async () => { throw noCredit(); } } } } });
    await c.chat.completions.create(PARAMS).catch(() => {});
    expect(exit).toHaveBeenCalledWith(5);
    expect(say).toHaveBeenCalledWith(OUT_OF_CREDIT_TEXT);
    off();
  });
});
