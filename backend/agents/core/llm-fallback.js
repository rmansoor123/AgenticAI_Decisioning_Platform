/**
 * The fallback for "OpenAI has no credit": the same call is answered by the local model, later calls go there directly, and after
 * LLM_CREDIT_RECHECK_MINUTES (15) one call tries OpenAI again.
 *
 * - It is OFF unless the process calls enableLocalFallback(), and only gateway/server.js does. Evaluation, calibration, benchmark and
 *   red-team scripts never fall back: figures of two models must not mix. They hear of it through onOutOfCredit().
 * - Out of credit is told by the code or type of the error or by status 402, never by 429 alone. A rate limit, a refused key and every
 *   other failure behave as without this module and never change the state.
 * - Log lines and the health answer hold model names and codes only: no prompt, key or text of a provider.
 */
import { isHostedModelName, localClientFromEnv } from './local-model-client.js';

const NO_CREDIT = new Set(['insufficient_quota', 'credit_balance_exhausted', 'billing_hard_limit_reached',
  'billing_not_active']);   // the last one is from memory of the API: not seen in a real answer
const RECHECK_TIMEOUT_MS = 30000;
const CLAIM_MS = 2 * RECHECK_TIMEOUT_MS;   // after this a recheck that never came back is given up
export const OUT_OF_CREDIT_TEXT = 'OpenAI has no credit. This process does not fall back to a local model (figures of two models must not mix); it stops asking OpenAI. Add credit and start it again.';

export function isOutOfCredit(err) {
  if (!err || typeof err !== 'object' || err.local) return false;
  return err.status === 402 || [err.code, err.type, err.error?.code, err.error?.type].some(c => NO_CREDIT.has(c));
}
/** A code for logs and the health answer, never a message. */
export const errorCode = (err) => String(err?.code ?? err?.status ?? err?.name ?? 'error').replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 40) || 'error';

/** The key of OpenAI, or null when there is none (the placeholder of .env.example counts as none). */
export const openAiKey = (env = process.env) => (env.OPENAI_API_KEY && !env.OPENAI_API_KEY.startsWith('your_openai_key') ? env.OPENAI_API_KEY : null);

/** `fetch` for the OpenAI SDK, which retries every 429 by itself: a refusal for missing credit is marked as not worth a retry. */
export function createCreditAwareFetch(fetchFn = (...a) => fetch(...a)) {
  return async (url, init) => {
    const resp = await fetchFn(url, init);
    if (resp.status !== 429) return resp;
    const text = await resp.text();
    let error = null;
    try { error = JSON.parse(text)?.error; } catch { /* a 429 without JSON is a rate limit */ }
    const headers = new Headers(resp.headers);
    headers.delete('content-encoding');
    headers.delete('content-length');
    if (isOutOfCredit(error)) headers.set('x-should-retry', 'false');
    return new Response(text, { status: resp.status, statusText: resp.statusText, headers });
  };
}

/** openai <-> local, for one service. A ticket belongs to the stretch it began in, so late answers cannot turn the state. */
export class CreditState {
  constructor({ service = 'OpenAI', localModel = 'the local model', recheckMs = 15 * 60000, clock = Date.now, log = (m) => console.warn(m) } = {}) {
    Object.assign(this, { service, localModel, recheckMs, clock, log });
    this.state = 'openai';
    this.epoch = 0;
    this.since = null;
    this.nextCheckAt = null;
    this.claim = null;   // { at } of the running recheck
    this.lastRecheck = null;
  }

  /** What a call made now would meet; claims nothing. */
  peek() {
    if (this.state === 'openai') return { local: false, recheckDue: false };
    const claimed = this.claim !== null && this.clock() - this.claim.at < CLAIM_MS;
    const due = !claimed && this.clock() >= this.nextCheckAt;
    return { local: !due, recheckDue: due };
  }

  /** Every ticket with `recheck` must come back through succeeded, outOfCredit or inconclusive. */
  begin() {
    const { local, recheckDue } = this.peek();
    if (recheckDue) this.claim = { at: this.clock() };
    return { local, recheck: recheckDue, claim: recheckDue ? this.claim : null, epoch: this.epoch };
  }

  outOfCredit(ticket) {
    if (ticket.recheck) return this._stayLocal(ticket, 'no_credit');
    if (this.state === 'local' || ticket.epoch !== this.epoch) return;
    this._turn('local');
    this.nextCheckAt = this.clock() + this.recheckMs;
    this.log(`[llm] ${this.service} has no credit: ${this.localModel} answers from now on; next try in ${Math.round(this.recheckMs / 60000)} min`);
  }

  succeeded(ticket) {
    if (!ticket.recheck || ticket.claim !== this.claim) return;
    this.claim = null;
    this.lastRecheck = { at: new Date(this.clock()).toISOString(), result: 'ok' };
    this.nextCheckAt = null;
    this._turn('openai');
    this.log(`[llm] ${this.service} answers again: the local model is no longer used in its place`);
  }

  inconclusive(ticket, code) { if (ticket.recheck) this._stayLocal(ticket, code); }

  _stayLocal(ticket, code) {
    if (ticket.claim !== this.claim) return;
    this.claim = null;
    this.nextCheckAt = this.clock() + this.recheckMs;
    this.lastRecheck = { at: new Date(this.clock()).toISOString(), result: code };
  }

  _turn(state) {
    this.state = state;
    this.epoch++;
    this.since = this.clock();
  }

  snapshot() {
    const iso = (ms) => (ms === null ? null : new Date(ms).toISOString());
    return { state: this.state, reason: this.state === 'local' ? 'no_credit' : null, since: iso(this.since), nextCheckAt: iso(this.nextCheckAt), lastRecheck: this.lastRecheck };
  }
}

// ---- scripts: nobody falls back, but the owner of the process can stop
const listeners = new Set();
export function onOutOfCredit(listener) { listeners.add(listener); return () => listeners.delete(listener); }
/** For processes without the fallback; true when the error was about credit. */
export function reportOutOfCredit(err) {
  if (platform || !isOutOfCredit(err)) return false;
  for (const l of listeners) l();
  return true;
}
/** Ends a script at once. Only for scripts with nothing to clean up. */
export function stopWhenOutOfCredit({ exit = (code) => process.exit(code), log = (m) => console.error(m) } = {}) {
  return onOutOfCredit(() => { log(OUT_OF_CREDIT_TEXT); exit(5); });
}

// ---- the running platform
let platform = null;
/** The fallback of this process, or null: then no call ever changes its model. */
export const localFallback = () => platform;

export function enableLocalFallback({ env = process.env, clock = Date.now, fetchFn, log = (m) => console.warn(m) } = {}) {
  if (platform) return platform;
  const local = localClientFromEnv(env, { fetchFn });
  const minutes = Number(env.LLM_CREDIT_RECHECK_MINUTES);
  const recheckMs = (Number.isFinite(minutes) && minutes >= 1 ? minutes : 15) * 60000;
  const state = new CreditState({ localModel: local.model, recheckMs, clock, log });
  const moderation = new CreditState({ service: 'OpenAI moderation', localModel: 'Llama Guard', recheckMs, clock, log });
  if (!local.usable) log('[llm] OLLAMA_BASE_URL is not an address of this machine or a private network: no fallback to it');
  platform = { local, state, moderation, run: (call) => runWithFallback({ local, state, ...call }) };
  return platform;
}
/** Tests only. */
export function resetLocalFallback() { platform = null; listeners.clear(); }

/** One short try: `call(options)` gets a time limit, no retries and a signal. The limit covers the body of the answer too, which the one
 *  of the SDK does not. */
export async function limitedRecheck(call, timeoutMs = RECHECK_TIMEOUT_MS) {
  const abort = new AbortController();
  let timer;
  const expired = new Promise((_, reject) => {
    timer = setTimeout(() => { reject(Object.assign(new Error('recheck_timeout'), { code: 'recheck_timeout' })); abort.abort(); }, timeoutMs);
  });
  const answer = Promise.resolve().then(() => call({ timeout: timeoutMs, maxRetries: 0, signal: abort.signal }));
  answer.catch(() => {});
  try { return await Promise.race([answer, expired]); } finally { clearTimeout(timer); }
}

/** `remote(options)` asks OpenAI; `options` is undefined, or those of limitedRecheck.
 *  `remoteUnsettled` on the answer or the error: OpenAI was asked too and failed for another reason than credit, so it may have billed. */
async function runWithFallback({ local, state, remote, params, priority, localOnly = false, onLocal = null }) {
  const answerLocally = () => { onLocal?.(); return local.chat.completions.create(params, { priority }); };
  if (localOnly) return answerLocally();
  const ticket = state.begin();
  if (ticket.local) return answerLocally();
  let resp;
  try {
    resp = await (ticket.recheck ? limitedRecheck(remote) : remote());
  } catch (err) {
    if (isOutOfCredit(err)) {
      state.outOfCredit(ticket);
      return answerLocally();
    }
    if (!ticket.recheck) throw err;
    state.inconclusive(ticket, errorCode(err));
    try { return { ...await answerLocally(), remoteUnsettled: true }; } catch (localErr) { throw Object.assign(localErr, { remoteUnsettled: true }); }
  }
  state.succeeded(ticket);
  return resp;
}

/** Wraps an OpenAI client; callers keep calling chat.completions.create. Without `remote`, `local` always answers.
 *  plan(model) says who would answer now. Extra call options: localOnly, onLocal (told when the local model takes over), priority (class
 *  in the line of the local model). */
export function createFallbackClient({ remote = null, local = null }) {
  const own = () => local ?? platform?.local;
  const plan = (model) => {
    if (!remote) return { local: true, model: own().modelFor(model), recheckDue: false };
    const now = platform ? platform.state.peek() : { local: false, recheckDue: false };
    return { local: now.local, model: now.local ? own().modelFor(model) : model, recheckDue: now.recheckDue };
  };
  const create = async (params, { localOnly = false, onLocal = null, priority = 'waited', ...options } = {}) => {
    if (!remote) { onLocal?.(); return own().chat.completions.create(params, { priority }); }
    const ask = (extra) => {
      const all = { ...options, ...extra };
      return Object.keys(all).length ? remote.chat.completions.create(params, all) : remote.chat.completions.create(params);
    };
    if (platform) return platform.run({ remote: ask, params, priority, localOnly, onLocal });
    try { return await ask(); } catch (err) { reportOutOfCredit(err); throw err; }
  };
  return { plan, remote, chat: { completions: { create } } };
}

/** A chat call through such a client with its extra options; a plain client gets the parameters only. */
export const ask = (client, params, options) => (client.plan ? client.chat.completions.create(params, options) : client.chat.completions.create(params));

/** The model that gave an answer. */
export const answeredBy = (response, asked) => response?.localModel ?? asked;

/** May this safety call go out, and to whom? Local calls are free: they need no budget. When the budget is used up and OpenAI is only
 *  due for a recheck, the call stays local. `args` are the call options to pass on; `grant` is what canSpend returned. */
export async function admitCall({ client, model, budget, estimateUsd }) {
  const plan = client?.plan?.(model);
  const stayLocal = { ok: true, local: true, grant: null, args: { localOnly: true } };
  if (plan?.local) return stayLocal;
  const grant = await budget.canSpend(estimateUsd);
  if (grant) return { ok: true, local: false, grant, args: {} };
  return plan?.recheckDue ? stayLocal : { ok: false, local: false, grant, args: {} };
}

/** True while the agents of the running platform are answered by the local model, which costs nothing. Always false in scripts. */
export function platformAnswersLocally(env = process.env) {
  if (!platform) return false;
  const provider = env.LLM_PROVIDER || 'ollama';
  return provider === 'ollama' || (provider === 'openai' && platform.state.peek().local);
}

/** For GET /api/health. */
export function llmHealth(env = process.env) {
  const provider = env.LLM_PROVIDER || 'ollama';
  const local = platformAnswersLocally(env) || provider === 'ollama';
  const judge = env.SAFETY_JUDGE_MODEL || 'gpt-4o-mini';
  const judgeLocal = !isHostedModelName(judge) || Boolean(platform && (!openAiKey(env) || platform.state.peek().local));
  const named = (model) => (isHostedModelName(model) && platform ? platform.local.modelFor(model) : model);
  const configured = env.LLM_MODEL || null;
  return {
    provider, configuredModel: configured,
    answering: { model: local ? named(configured ?? platform?.local.model ?? null) : configured, local },
    safetyJudge: { model: judgeLocal ? named(judge) : judge, local: judgeLocal, calibrated: !judgeLocal },
    fallback: platform ? { enabled: true, ...platform.state.snapshot(), moderation: platform.moderation.snapshot(), local: { model: platform.local.model, ...platform.local.line.stats() } } : { enabled: false }
  };
}
