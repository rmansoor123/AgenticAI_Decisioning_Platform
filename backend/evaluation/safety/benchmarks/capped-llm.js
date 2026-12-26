// backend/evaluation/safety/benchmarks/capped-llm.js
/** Per-attempt USD cap for benchmark runs (plan d1 ruling 13a, F5, F6).
 *  capLlmClient wraps the provider methods LLMClient.complete calls once per attempt (_callOpenAI, _callAnthropic) and
 *  switches the SDK's own retries off (maxRetries 0, 60 s timeout) for the duration. capOpenAIClient wraps
 *  chat.completions.create of the safety layers' OpenAI client the same way. Each attempt reserves its worst case
 *  (prompt-token bound x input price + max tokens x output price) before it starts and settles to the reported usage
 *  afterwards; a failed attempt, or one without usage, stays charged at the worst case. A refused attempt throws
 *  CapReachedError, which has no `status`, so nothing retries it. Prices come from the cost tracker. Provider error
 *  text is never stored. When OpenAI has no credit the run stops (onStop('no_credit')): a benchmark never falls back to a
 *  local model. restore() removes the wrappers. */
import { modelPricing } from '../../../agents/core/cost-tracker.js';
import { OUT_OF_CREDIT_TEXT, isOutOfCredit } from '../../../agents/core/llm-fallback.js';
import { promptTokenBound } from '../classifier/generate-training.js';

const DEFAULT_MAX_TOKENS = 2048;
const OPENAI_DEFAULT_MAX_TOKENS = 4096;
const SDK_TIMEOUT_MS = 60000;

/** What callers see of a provider failure: name + status/code only (D3: provider error text is never stored or logged).
 *  `status` is kept so LLMClient's retry decisions are unchanged. */
export function sanitizeProviderError(err) {
  const out = new Error('provider call failed');
  out.name = 'ProviderCallError';
  if (err?.status !== undefined) out.status = err.status;
  if (err?.statusCode !== undefined) out.statusCode = err.statusCode;
  if (typeof err?.code === 'string' || typeof err?.code === 'number') out.code = err.code;
  if (isOutOfCredit(err)) out.code = 'insufficient_quota';
  return out;
}

export class CapReachedError extends Error {
  constructor() {
    super('benchmark USD cap reached');
    this.name = 'CapReachedError';
  }
}

function stopWithoutCredit(err, onStop) {
  if (!isOutOfCredit(err)) return;
  console.error(OUT_OF_CREDIT_TEXT);
  onStop('no_credit');
}

function pricingFor(model) {
  const pricing = modelPricing(model);
  if (!pricing) throw new Error(`no pricing for model "${model}": the benchmark cap needs real prices`);
  return pricing;
}

function messagesText(messages) {
  return (Array.isArray(messages) ? messages : []).map(m => {
    const c = m?.content;
    if (typeof c === 'string') return c;
    if (Array.isArray(c)) return c.map(p => (typeof p === 'string' ? p : p?.text ?? '')).join('');
    return '';
  }).join('');
}

export function capLlmClient(client, cap, { onStop = () => {} } = {}) {
  const originals = new Map(['_callOpenAI', '_callAnthropic'].filter(m => typeof client[m] === 'function').map(m => [m, client[m]]));
  const stats = { attempts: 0, failed: 0, refused: 0 };
  const sdk = client.client;
  const saved = sdk && typeof sdk.maxRetries === 'number' ? { maxRetries: sdk.maxRetries, timeout: sdk.timeout } : null;
  if (saved) { sdk.maxRetries = 0; sdk.timeout = SDK_TIMEOUT_MS; }
  const hadDetail = Object.hasOwn(client, 'logErrorDetail');
  const savedDetail = client.logErrorDetail;
  client.logErrorDetail = false;   // LLMClient's own failure log carries status/code only
  for (const [name, original] of originals) {
    client[name] = async function cappedAttempt(model, temperature, system, user, options = {}) {
      const pricing = pricingFor(model);
      const worst = (promptTokenBound(String(system ?? ''), String(user ?? '')) * pricing.input + (Number(options?.maxTokens) || DEFAULT_MAX_TOKENS) * pricing.output) / 1e6;
      if (!cap.fits(worst)) {
        stats.refused++;
        onStop('cap');
        throw new CapReachedError();
      }
      cap.record(worst);
      stats.attempts++;
      let out;
      try {
        out = await original.call(client, model, temperature, system, user, options);
      } catch (err) {
        stats.failed++;
        stopWithoutCredit(err, onStop);
        throw err instanceof CapReachedError ? err : sanitizeProviderError(err);
      }
      const inTok = Number(out?.inputTokens) || 0;
      const outTok = Number(out?.outputTokens) || 0;
      if (inTok > 0 || outTok > 0) cap.record((inTok * pricing.input + outTok * pricing.output) / 1e6 - worst);
      return out;
    };
  }
  return {
    stats,
    restore() {
      for (const [name, fn] of originals) client[name] = fn;
      if (saved) { sdk.maxRetries = saved.maxRetries; sdk.timeout = saved.timeout; }
      if (hadDetail) client.logErrorDetail = savedDetail; else delete client.logErrorDetail;
    }
  };
}

export function capOpenAIClient(openai, cap, { onStop = () => {} } = {}) {
  const completions = openai.chat.completions;
  const original = completions.create;
  completions.create = async function cappedCreate(params, opts) {
    const pricing = pricingFor(params?.model);
    const worst = (promptTokenBound(messagesText(params?.messages), '', params?.response_format?.json_schema) * pricing.input
      + (params?.max_tokens ?? OPENAI_DEFAULT_MAX_TOKENS) * (params?.n ?? 1) * pricing.output) / 1e6;
    if (!cap.fits(worst)) {
      onStop('cap');
      throw new CapReachedError();
    }
    cap.record(worst);
    let resp;
    try {
      resp = await original.call(completions, params, opts);   // a failure keeps the worst case
    } catch (err) {
      stopWithoutCredit(err, onStop);
      throw sanitizeProviderError(err);
    }
    const inTok = Number(resp?.usage?.prompt_tokens) || 0;
    const outTok = Number(resp?.usage?.completion_tokens) || 0;
    if (inTok > 0 || outTok > 0) cap.record((inTok * pricing.input + outTok * pricing.output) / 1e6 - worst);
    return resp;
  };
  return openai;
}
