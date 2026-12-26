/**
 * The local open-source model behind Ollama, with the shape of the OpenAI client (chat.completions.create).
 *
 * - Data goes only to OLLAMA_BASE_URL, and only while that is an address of this machine or a private network.
 * - Ollama answers one after the other, so all calls share one line: at most LLM_LOCAL_CONCURRENCY at once, a waiting line with a
 *   limit, safety calls first. The time limit of a call starts when its turn comes.
 * - The native /api/chat is used, not /v1: only there can the context size be set. With the default of the server a long prompt
 *   is cut silently, and a judge would then score a text it never saw.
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

/** The one line in front of the local model. */
export class LocalLine {
  constructor({ concurrency = 2, limit = 40, maxWaitMs = 120000 } = {}) {
    Object.assign(this, { concurrency, limit, maxWaitMs });
    this.running = 0;
    this.waiting = [];
  }

  run(fn, { priority = 'normal' } = {}) {
    return new Promise((resolve, reject) => {
      const job = { fn, resolve, reject, safety: priority === 'safety', timer: null };
      if (this.running < this.concurrency) return this._start(job);
      if (this.waiting.length >= this.limit) {
        const last = this.waiting.at(-1);
        if (!job.safety || !last || last.safety) return reject(new LocalModelError('local_busy'));
        this._drop(last);
      }
      job.timer = setTimeout(() => this._drop(job), this.maxWaitMs);
      job.timer.unref?.();
      const firstOther = job.safety ? this.waiting.findIndex(j => !j.safety) : -1;
      if (firstOther >= 0) this.waiting.splice(firstOther, 0, job);
      else this.waiting.push(job);
    });
  }

  _drop(job) {
    clearTimeout(job.timer);
    this.waiting = this.waiting.filter(j => j !== job);
    job.reject(new LocalModelError('local_busy'));
  }

  _start(job) {
    clearTimeout(job.timer);
    this.running++;
    const next = () => {
      this.running--;
      if (this.waiting.length) this._start(this.waiting.shift());
    };
    Promise.resolve().then(job.fn).then((v) => { next(); job.resolve(v); }, (err) => { next(); job.reject(err); });
  }

  stats() { return { running: this.running, waiting: this.waiting.length, concurrency: this.concurrency, limit: this.limit }; }
}

const hasImage = (messages) => messages.some(m => Array.isArray(m?.content) && m.content.some(p => p?.type === 'image_url'));
const textOf = (content) => (Array.isArray(content) ? content.map(p => p?.text ?? '').join('\n') : String(content ?? ''));

export function createLocalModelClient({ baseUrl = DEFAULT_OLLAMA_URL, model = DEFAULT_LOCAL_MODEL, line = new LocalLine(), fetchFn = (...a) => fetch(...a), timeoutMs = 120000, contextTokens = 16384 } = {}) {
  const usable = isLocalAddress(baseUrl);
  const url = `${String(baseUrl).replace(/\/+$/, '').replace(/\/v1$/, '')}/api/chat`;
  const modelFor = (name) => (!name || isHostedModelName(name) ? model : name);
  registerFreeModel(model);

  async function request(body, wantsJson, schema) {
    let resp;
    let data;
    try {
      resp = await fetchFn(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
      if (resp.ok) data = await resp.json();
    } catch (err) {
      throw new LocalModelError(err?.name === 'TimeoutError' || err?.name === 'AbortError' ? 'local_timeout' : 'local_unreachable');
    }
    if (!resp.ok) throw new LocalModelError(resp.status === 404 ? 'local_model_missing' : `local_http_${resp.status}`);
    const content = data?.message?.content;
    if (typeof content !== 'string' || !content.trim()) throw new LocalModelError('local_empty');
    const used = (data.prompt_eval_count || 0) + (data.eval_count || 0);
    const cut = data.done === false || data.done_reason === 'length' || used >= contextTokens;
    if (wantsJson) {
      if (cut) throw new LocalModelError('local_cut_off');
      let parsed;
      try { parsed = JSON.parse(content); } catch { throw new LocalModelError('local_malformed'); }
      if (!matchesSchema(parsed, schema)) throw new LocalModelError('local_malformed');
    }
    return { content, finish: cut ? 'length' : 'stop', input: data.prompt_eval_count || 0, output: data.eval_count || 0 };
  }

  async function create(params, { priority = 'normal' } = {}) {
    if (!usable) throw new LocalModelError('local_address_refused');
    const messages = Array.isArray(params.messages) ? params.messages : [];
    if (hasImage(messages)) throw new LocalModelError('local_no_vision');
    const plain = messages.map(m => ({ role: m.role, content: textOf(m.content) }));
    const maxTokens = params.max_tokens ?? 2048;
    // About three bytes a token is a careful guess for text; what still does not fit is refused, not cut.
    if (plain.reduce((n, m) => n + Buffer.byteLength(m.content), 0) / 3 + maxTokens > contextTokens) throw new LocalModelError('local_too_long');
    const name = modelFor(params.model);
    registerFreeModel(name);
    const kind = params.response_format?.type;
    const schema = kind === 'json_schema' ? params.response_format.json_schema?.schema : null;
    const wantsJson = kind === 'json_schema' || kind === 'json_object';
    const body = { model: name, messages: plain, stream: false, truncate: false, ...(wantsJson ? { format: schema ?? 'json' } : {}),
      options: { num_ctx: contextTokens, num_predict: maxTokens, ...(params.temperature === undefined ? {} : { temperature: params.temperature }) } };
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
    baseUrl: env.OLLAMA_BASE_URL || DEFAULT_OLLAMA_URL, model: localModelName(env), timeoutMs, contextTokens: Math.floor(positive(env.LLM_LOCAL_CONTEXT_TOKENS, 16384, 131072)),
    line: new LocalLine({ concurrency: Math.max(1, Math.floor(positive(env.LLM_LOCAL_CONCURRENCY, 2, 16))), limit: Math.max(1, Math.floor(positive(env.LLM_LOCAL_QUEUE_LIMIT, 40, 1000))), maxWaitMs: timeoutMs }),
    ...(fetchFn ? { fetchFn } : {})
  });
}
