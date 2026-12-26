// backend/agents/core/safety/llm-clients.js
/**
 * One factory for the model behind the safety layers (judge, grounding, semantic entropy, trajectory judge).
 *  - SAFETY_JUDGE_MODEL names a local model: Ollama answers, always, in the platform and in scripts.
 *  - it names an OpenAI model and there is a key: OpenAI answers; in the running platform the local model takes over when the credit is
 *    used up (../llm-fallback.js).
 *  - no key: the local model in the running platform; null in scripts, so the layers are not installed there, as before.
 * Thresholds were calibrated with gpt-4o-mini. No local model was measured yet: `note()` says so while one answers.
 */
import OpenAI from 'openai';
import { createCreditAwareFetch, createFallbackClient, localFallback, openAiKey } from '../llm-fallback.js';
import { isHostedModelName, localClientFromEnv } from '../local-model-client.js';
import { LayerSkippedError } from './constants.js';

export const DEFAULT_JUDGE_MODEL = 'gpt-4o-mini';
export const NOT_CALIBRATED = 'local model, not calibrated';
export const NO_CREDIT = 'OpenAI has no credit';
export const NO_KEY = 'no key for OpenAI';
export const createOpenAI = (opts) => new OpenAI({ ...opts, fetch: createCreditAwareFetch() });

let ownLocal = null;   // for a process without the platform's client
const localClient = (env) => localFallback()?.local ?? (ownLocal ??= localClientFromEnv(env));

/** { client, model, note } or null. `client.plan(model)` tells who would answer now. */
export function createSafetyLlm({ env = process.env, makeOpenAI = createOpenAI, timeout, maxRetries } = {}) {
  const model = env.SAFETY_JUDGE_MODEL || DEFAULT_JUDGE_MODEL;
  const key = openAiKey(env);
  let client;
  let why;   // the reason when the local model answers
  if (!isHostedModelName(model)) [client, why] = [createFallbackClient({ local: localClient(env) }), 'chosen in the settings'];
  else if (key) [client, why] = [createFallbackClient({ remote: makeOpenAI({ apiKey: key, timeout, maxRetries }) }), NO_CREDIT];
  else if (localFallback()) [client, why] = [createFallbackClient({ local: localClient(env) }), NO_KEY];
  else return null;
  const note = () => { const plan = client.plan(model); return plan.local ? `${NOT_CALIBRATED} (${plan.model}, ${why})` : null; };
  return { client, model, note };
}

/** What the local model cannot do, or has no room for now, is a skip like an exhausted budget, not a fault that opens the breaker. */
const SKIPS = new Set(['local_busy', 'local_paused', 'local_no_vision', 'local_too_long', 'local_prompt_cut', 'local_context_unknown']);
export const layerError = (layer, err) => (err?.local && SKIPS.has(err.code) ? new LayerSkippedError(layer, err.code) : err);

/** For the verdict-cache key: the model that would answer now; null for a client that cannot change its model. */
export const modelTag = (client, model) => client?.plan?.(model).model ?? null;
/** `{ model }` for a stored result, only when the client can change its model; `uncalibrated` when the local model answered. */
export const modelField = (client, model, local = false) => (client?.plan ? { model, ...(local ? { uncalibrated: true } : {}) } : {});
