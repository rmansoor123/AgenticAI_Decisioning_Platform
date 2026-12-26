/**
 * The local open-source model behind Ollama, with the shape of the OpenAI client (chat.completions.create).
 *
 * - Data goes only to OLLAMA_BASE_URL, and only while that is an address of this machine or a private network.
 * - Ollama answers one after the other, so all calls share one line: at most LLM_LOCAL_CONCURRENCY at once, a waiting line with a
 *   limit, and a share for each class of calls (LocalLine). The time limit of a call starts when its turn comes.
 * - No option is sent that makes Ollama load the model again (num_ctx, num_batch, num_gpu, num_thread and the like), and no keep_alive:
 *   the model may be in use by another program, and a reload would wait for that program and then take its loaded model away. Only
 *   LLM_LOCAL_CONTEXT_TOKENS, set by the user, sends num_ctx.
 * - The native /api/chat is used, not /v1: `truncate: false` makes Ollama refuse a prompt that does not fit. For versions that do not
 *   know it, the token counts of the answer are held against the context of the loaded model (GET /api/ps). A judge must never score a
 *   text it saw only in part, so counts that cannot be checked make the answer an error too.
 * - An answer that is empty, cut off or does not fit the asked schema is an error (LocalModelError with a short code), never a
 *   result. Errors carry no text of the prompt or the server and no `status`, so nothing retries them.
 * - Every answer names the model that gave it (`localModel`), never the hosted name the caller asked for.
 */
import { registerFreeModel } from './cost-tracker.js';

export const DEFAULT_LOCAL_MODEL = 'qwen2.5:7b';
export const DEFAULT_OLLAMA_URL = 'http://localhost:11434/v1';

export class LocalModelError extends Error {
  constructor(code) {
    super(`local model: ${code}`);
    this.name = 'LocalModelError';
    this.code = code;
    this.reason = code;
    this.local = true;
  }
}

/** Names of OpenAI and Anthropic models. gpt-oss is an open model that Ollama serves. */
export function isHostedModelName(name) {
  return /^(gpt-(?!oss)|chatgpt-|o\d|ft:|omni-|text-|claude-)/i.test(String(name ?? ''));
}

/** The local model for calls that asked for a hosted one: LLM_LOCAL_MODEL, else a local LLM_MODEL, else the default. */
export function localModelName(env = process.env) {
  const own = String(env.LLM_LOCAL_MODEL ?? '').trim();
  if (own && !isHostedModelName(own)) return own;
  const shared = (env.LLM_PROVIDER || 'ollama') === 'ollama' ? String(env.LLM_MODEL ?? '').trim() : '';
  return shared && !isHostedModelName(shared) ? shared : DEFAULT_LOCAL_MODEL;
}

/** This machine, a private network, or a name without a dot (a Docker service). */
export function isLocalAddress(url) {
  let host;
  try { host = new URL(String(url)).hostname.replace(/^\[|\]$/g, '').toLowerCase(); } catch { return false; }
  if (host === '::1' || host === 'host.docker.internal' || host.endsWith('.local') || host.endsWith('.localhost')) return true;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) return /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host);
  return /^[a-z][a-z0-9_-]*$/.test(host);
}

const typeOf = (v) => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v);
/** The part of JSON schema that the callers use. Fields nobody asked for are ignored. */
export function matchesSchema(value, schema) {
  if (!schema || typeof schema !== 'object') return true;
  const type = typeOf(value);
  const types = schema.type === undefined ? null : [].concat(schema.type);
  if (types && !types.some(t => t === type || (t === 'integer' && Number.isInteger(value)))) return false;
  if (type === 'number' && !Number.isFinite(value)) return false;
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) return false;
  if (type === 'array') return value.every(v => matchesSchema(v, schema.items));
  if (type !== 'object') return true;
  return (schema.required || []).every(k => Object.hasOwn(value, k))
    && Object.entries(schema.properties || {}).every(([k, s]) => !Object.hasOwn(value, k) || matchesSchema(value[k], s));
}

/** Who gets the next free place. `waited`: a safety check that a decision waits for. `agent`: agents and everything else.
 *  `background`: safety checks nobody waits for (shadow policies, late verdicts). The order gives each class its share; a class without
 *  a waiting call gives its turn to the next one. */
const CLASSES = ['waited', 'agent', 'background'];
const TURNS = ['waited', 'agent', 'waited', 'agent', 'waited', 'agent', 'waited', 'background', 'waited', 'agent'];
const PAUSE_MS = 30000;

/** The one line in front of the local model. `limit` counts per class; the background has a quarter of it.
 *  When a call ran into its time limit and the model answered nobody meanwhile, the model hangs: the waiting calls end at once, and for
 *  PAUSE_MS new ones do too; then a single call tries again. */
export class LocalLine {
  constructor({ concurrency = 2, limit = 40, maxWaitMs = 120000 } = {}) {
    Object.assign(this, { concurrency, limit, maxWaitMs });
    this.running = [];
    this.waiting = [];
    this.turn = 0;
    this.answers = 0;
    this.pausedUntil = null;
    this.trial = null;
  }

  /** `priority`: a class, or a function that gives the class now (a verdict can become late while its call waits). */
  run(fn, { priority = 'agent' } = {}) {
    return new Promise((resolve, reject) => {
      const job = { fn, resolve, reject, timer: null, classNow: () => { const c = typeof priority === 'function' ? priority() : priority; return CLASSES.includes(c) ? c : 'agent'; } };
      if (this.pausedUntil !== null) {
        if (this.trial || Date.now() < this.pausedUntil) return reject(new LocalModelError('local_paused'));
        this.trial = job;
      }
      const own = job.classNow();
      if (this.waiting.filter(j => j.classNow() === own).length >= (own === 'background' ? Math.ceil(this.limit / 4) : this.limit)) return this._end(job, reject, new LocalModelError('local_busy'));
      job.timer = setTimeout(() => this._drop(job, 'local_busy'), this.maxWaitMs);
      job.timer.unref?.();
      this.waiting.push(job);
      this._next();
    });
  }

  _end(job, settle, value) {
    if (this.trial === job) this.trial = null;
    settle(value);
  }

  _drop(job, code) {
    clearTimeout(job.timer);
    this.waiting = this.waiting.filter(j => j !== job);
    this._end(job, job.reject, new LocalModelError(code));
  }

  /** The background never takes the last free place, so an agent does not wait for a check that nobody waits for. */
  _mayRun(job) {
    return job.classNow() !== 'background' || this.concurrency === 1 || this.running.filter(j => j.classNow() === 'background').length < this.concurrency - 1;
  }

  _next() {
    while (this.running.length < this.concurrency) {
      const ready = this.waiting.filter(j => this._mayRun(j));
      if (!ready.length) return;
      const turn = TURNS[this.turn];
      const job = [turn, ...CLASSES].map(c => ready.find(j => j.classNow() === c)).find(Boolean);
      if (ready.some(j => j.classNow() !== job.classNow())) this.turn = (this.turn + 1) % TURNS.length;   // a turn counts only when classes compete
      this.waiting = this.waiting.filter(j => j !== job);
      this._start(job);
    }
  }

  _start(job) {
    clearTimeout(job.timer);
    this.running.push(job);
    const before = this.answers;
    const free = () => { this.running = this.running.filter(j => j !== job); };
    Promise.resolve().then(job.fn).then((value) => {
      free();
      this.answers++;
      this.pausedUntil = null;
      this._end(job, job.resolve, value);
      this._next();
    }, (err) => {
      free();
      if (err?.code === 'local_timeout') { if (this.answers === before) this._pause(); }
      else {
        if (err?.code !== 'local_unreachable') this.answers++;   // it answered, if only with something unusable
        if (this.trial === job) this.pausedUntil = null;
      }
      this._end(job, job.reject, err);
      this._next();
    });
  }

  _pause() {
    this.pausedUntil = Date.now() + PAUSE_MS;
    for (const job of [...this.waiting]) this._drop(job, 'local_paused');
  }

  stats() {
    return { running: this.running.length, waiting: this.waiting.length, concurrency: this.concurrency, limit: this.limit, paused: this.pausedUntil !== null && Date.now() < this.pausedUntil };
  }
}

/** The smallest context any version of Ollama loads by default. */
const SMALLEST_CONTEXT = 2048;
const hasImage = (messages) => messages.some(m => Array.isArray(m?.content) && m.content.some(p => p?.type === 'image_url'));
const textOf = (content) => (Array.isArray(content) ? content.map(p => p?.text ?? '').join('\n') : String(content ?? ''));

/** Fewer tokens than this for these messages means that the server cut them without saying so. A tokenizer starts a new token at each
 *  word (letters with their marks) and takes at most three digits at once, so this is never above the real count; signs, long words and
 *  scripts without spaces add nothing. <...> may be one control token. It must stay on the safe side: a sender could else write a text
 *  whose check is refused. Checked with the tokenizer of Qwen2.5-7B, on each entry of its vocabulary repeated and on random mixes. */
function fewestTokens(messages) {
  let units = 0;
  for (const { content } of messages) {
    const text = content.replace(/<[^<>\s]{1,60}>/g, ' ');
    units += (text.match(/[\p{L}\p{M}\u200c\u200d]+/gu) || []).length + (text.match(/\p{N}/gu) || []).length / 3;
  }
  return Math.floor(0.9 * units);
}

export function createLocalModelClient({ baseUrl = DEFAULT_OLLAMA_URL, model = DEFAULT_LOCAL_MODEL, line = new LocalLine(), fetchFn = (...a) => fetch(...a), timeoutMs = 120000, contextTokens = null } = {}) {
  const usable = isLocalAddress(baseUrl);
  const api = `${String(baseUrl).replace(/\/+$/, '').replace(/\/v1$/, '')}/api`;
  const modelFor = (name) => (!name || isHostedModelName(name) ? model : name);
  registerFreeModel(model);

  /** The context the model is loaded with, or null when Ollama does not say. */
  async function loadedContext(name) {
    if (contextTokens) return contextTokens;
    try {
      const resp = await fetchFn(`${api}/ps`, { redirect: 'error', signal: AbortSignal.timeout(3000) });
      const full = name.includes(':') ? name : `${name}:latest`;
      const entry = resp.ok ? (await resp.json())?.models?.find(m => m?.name === full || m?.model === full) : null;
      return entry?.context_length > 0 ? entry.context_length : null;
    } catch { return null; }
  }

  /** Throws unless the counts prove that the model saw the whole prompt and had room for its answer. */
  async function assertFits(name, data, messages) {
    const used = data.prompt_eval_count > 0 ? data.prompt_eval_count + (data.eval_count || 0) : null;
    if (used === null) throw new LocalModelError('local_context_unknown');
    if (data.prompt_eval_count < fewestTokens(messages)) throw new LocalModelError('local_prompt_cut');
    const context = await loadedContext(name);
    if (used >= (context ?? SMALLEST_CONTEXT)) throw new LocalModelError(context ? 'local_cut_off' : 'local_context_unknown');
  }

  async function request(body, wantsJson, schema) {
    let resp;
    let data;
    const limit = new AbortController();
    const timer = setTimeout(() => limit.abort(Object.assign(new Error('time limit'), { name: 'TimeoutError' })), timeoutMs);
    try {
      resp = await fetchFn(`${api}/chat`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), redirect: 'error', signal: limit.signal });
      data = await resp.json().catch((err) => { if (resp.ok) throw err; return null; });
    } catch (err) {
      throw new LocalModelError(err?.name === 'TimeoutError' || err?.name === 'AbortError' ? 'local_timeout' : 'local_unreachable');
    } finally {
      clearTimeout(timer);
    }
    if (!resp.ok) {
      if (resp.status === 400 && /context|too long|input length/i.test(String(data?.error ?? ''))) throw new LocalModelError('local_too_long');
      throw new LocalModelError(resp.status === 404 ? 'local_model_missing' : `local_http_${resp.status}`);
    }
    const content = data?.message?.content;
    if (typeof content !== 'string' || !content.trim()) throw new LocalModelError('local_empty');
    const cut = data.done === false || data.done_reason === 'length';
    if (wantsJson) {
      if (cut) throw new LocalModelError('local_cut_off');
      let parsed;
      try { parsed = JSON.parse(content); } catch { throw new LocalModelError('local_malformed'); }
      if (!matchesSchema(parsed, schema)) throw new LocalModelError('local_malformed');
    }
    await assertFits(body.model, data, body.messages);
    return { content, finish: cut ? 'length' : 'stop', input: data.prompt_eval_count, output: data.eval_count || 0 };
  }

  async function create(params, { priority = 'agent' } = {}) {
    if (!usable) throw new LocalModelError('local_address_refused');
    const messages = Array.isArray(params.messages) ? params.messages : [];
    if (hasImage(messages)) throw new LocalModelError('local_no_vision');
    const plain = messages.map(m => ({ role: m.role, content: textOf(m.content) }));
    const maxTokens = params.max_tokens ?? 2048;
    const name = modelFor(params.model);
    registerFreeModel(name);
    const kind = params.response_format?.type;
    const schema = kind === 'json_schema' ? params.response_format.json_schema?.schema : null;
    const wantsJson = kind === 'json_schema' || kind === 'json_object';
    const body = { model: name, messages: plain, stream: false, truncate: false, ...(wantsJson ? { format: schema ?? 'json' } : {}),
      options: { ...(contextTokens ? { num_ctx: contextTokens } : {}), num_predict: maxTokens, ...(params.temperature === undefined ? {} : { temperature: params.temperature }) } };
    // Ollama knows no `n`: one call per sample; samples that failed are left out, as a caller does with an unusable one.
    const settled = await Promise.allSettled(Array.from({ length: Math.max(1, params.n ?? 1) }, () => line.run(() => request(body, wantsJson, schema), { priority })));
    const good = settled.filter(s => s.status === 'fulfilled').map(s => s.value);
    if (!good.length) throw settled[0].reason;
    const input = good.reduce((n, g) => n + g.input, 0);
    const output = good.reduce((n, g) => n + g.output, 0);
    return { model: name, localModel: name, choices: good.map((g, index) => ({ index, message: { role: 'assistant', content: g.content }, finish_reason: g.finish })),
      usage: { prompt_tokens: input, completion_tokens: output, total_tokens: input + output } };
  }

  return { usable, model, modelFor, line, chat: { completions: { create } } };
}

const positive = (value, dflt, max) => { const n = Number(value); return Number.isFinite(n) && n > 0 ? Math.min(n, max) : dflt; };
/** The local client as the settings describe it. */
export function localClientFromEnv(env = process.env, { fetchFn } = {}) {
  const timeoutMs = positive(env.LLM_LOCAL_TIMEOUT_MS, 120000, 900000);
  return createLocalModelClient({
    baseUrl: env.OLLAMA_BASE_URL || DEFAULT_OLLAMA_URL, model: localModelName(env), timeoutMs, contextTokens: Math.floor(positive(env.LLM_LOCAL_CONTEXT_TOKENS, 0, 1048576)) || null,
    line: new LocalLine({ concurrency: Math.max(1, Math.floor(positive(env.LLM_LOCAL_CONCURRENCY, 2, 16))), limit: Math.max(1, Math.floor(positive(env.LLM_LOCAL_QUEUE_LIMIT, 40, 1000))), maxWaitMs: timeoutMs }),
    ...(fetchFn ? { fetchFn } : {})
  });
}
