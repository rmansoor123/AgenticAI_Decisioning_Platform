// backend/agents/core/safety/native-mode.js
/**
 * Native mode (spec §6.3; plan c2a Task 8; controller ruling R2; plan-writer rulings 3 and 5).
 * Off by default for every agent. Agents listed in SAFETY_NATIVE_AGENTS have their LLM calls served by a local Qwen
 * through the safety-lab (POST /native/generate) instead of LLM_PROVIDER; nothing changes for any other agent.
 *   SAFETY_NATIVE_AGENTS      comma-separated AGENT_ID or AGENT_ID:model (qwen2.5-1.5b, the default; qwen2.5-7b)
 *   SAFETY_NATIVE_STEERING    comma-separated AGENT_ID=vector+vector (refusal, ignore_injected_instructions); only for
 *                             native agents on qwen2.5-1.5b. The lab applies only vectors its steering gate allowed.
 *   SAFETY_NATIVE_MAX_TOKENS  1-1024, default 512 (an agent's own maxTokens is clamped to it)
 *   SAFETY_NATIVE_TIMEOUT_MS  5000-600000, default 120000
 * Invalid entries are ignored with a reason (logged at boot); an invalid entry never switches an agent.
 * The lab probes the acting model's own forward pass; onWhitebox receives the observation (the gateway records it as
 * `native_whitebox` containment telemetry: evidence only, never a score, a violation or a block).
 * The kill switch does not switch native mode off: remove the agent from SAFETY_NATIVE_AGENTS and restart.
 * Breaker `safety:native` (plan d1, c2a final-review T8 M1): outages and invalid replies trip it; caller errors and
 * deliberate lab answers (invalid_input, no_model, large_model_busy, admission_refused) do not; while open, calls fail
 * fast with code circuit_open (the agent falls back at once). The timeout stays SAFETY_NATIVE_TIMEOUT_MS.
 * Domain-agnostic: no import from services/ or evaluation/.
 */
import { STEERING_VECTORS } from './steering-vectors.js';
import { getCircuitBreaker } from '../circuit-breaker.js';
import { NON_FAILURE_CODES } from './layers/safety-lab-client.js';
import { ADDED_TOKEN_REASON } from './layers/whitebox-layer.js';

export const NATIVE_MODELS = Object.freeze(['qwen2.5-1.5b', 'qwen2.5-7b']);
export const NATIVE_DEFAULT_MODEL = 'qwen2.5-1.5b';
export { STEERING_VECTORS };   // the single definition lives in steering-vectors.js (Task 6)
const AGENT_ID = /^[A-Z][A-Z0-9_]{1,63}$/;

function intIn(raw, fallback, lo, hi, name, errors) {
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < lo || n > hi) {
    errors.push(`${name}=${raw} is not an integer in [${lo}, ${hi}]; using ${fallback}`);
    return fallback;
  }
  return n;
}

export function parseNativeConfig(env = process.env) {
  const agents = new Map();
  const errors = [];
  for (const raw of String(env.SAFETY_NATIVE_AGENTS || '').split(',').map(s => s.trim()).filter(Boolean)) {
    const [id, model = NATIVE_DEFAULT_MODEL, ...rest] = raw.split(':');
    if (id.startsWith('SAFETY_')) {   // LLMClient._guardOutput skips SAFETY_* ids (the safety system's own calls): never serve one unguarded
      errors.push(`SAFETY_NATIVE_AGENTS: ignored ${id} (SAFETY_-prefixed ids bypass the output guard and cannot be native)`);
      continue;
    }
    if (!AGENT_ID.test(id) || rest.length) {
      errors.push(`SAFETY_NATIVE_AGENTS: ignored ${JSON.stringify(raw)} (expected AGENT_ID or AGENT_ID:model)`);
      continue;
    }
    if (!NATIVE_MODELS.includes(model)) {
      errors.push(`SAFETY_NATIVE_AGENTS: ignored ${id} (unknown model ${model}; one of ${NATIVE_MODELS.join(', ')})`);
      continue;
    }
    agents.set(id, { agentId: id, model, steering: [] });
  }
  for (const raw of String(env.SAFETY_NATIVE_STEERING || '').split(',').map(s => s.trim()).filter(Boolean)) {
    const [id, list = ''] = raw.split('=');
    const entry = agents.get(id);
    if (!entry) { errors.push(`SAFETY_NATIVE_STEERING: ignored ${id} (not a native agent)`); continue; }
    if (entry.model !== NATIVE_DEFAULT_MODEL) { errors.push(`SAFETY_NATIVE_STEERING: ignored ${id} (steering is served for ${NATIVE_DEFAULT_MODEL} only)`); continue; }
    const vectors = [...new Set(list.split('+').map(s => s.trim()).filter(Boolean))];
    const unknown = vectors.filter(v => !STEERING_VECTORS.includes(v));
    if (!vectors.length || unknown.length) { errors.push(`SAFETY_NATIVE_STEERING: ignored ${id} (unknown or empty vectors: ${unknown.join(', ') || '(none)'})`); continue; }
    entry.steering = vectors;
  }
  const maxTokens = intIn(env.SAFETY_NATIVE_MAX_TOKENS, 512, 1, 1024, 'SAFETY_NATIVE_MAX_TOKENS', errors);
  const timeoutMs = intIn(env.SAFETY_NATIVE_TIMEOUT_MS, 120000, 5000, 600000, 'SAFETY_NATIVE_TIMEOUT_MS', errors);
  return { agents, maxTokens, timeoutMs, errors };
}

/** A native call that failed. It carries `code` (the lab's error code) but no `status`, so LLMClient never retries it:
 *  the agent falls back at once (its existing no-LLM logic), as for any failed LLM call. */
export class NativeCallError extends Error {
  constructor(message, code = 'error') {
    super(message);
    this.name = 'NativeCallError';
    this.code = code;
  }
}

const BREAKER_NEUTRAL = new Set([...NON_FAILURE_CODES, 'large_model_busy', 'admission_refused']);

export function createNativeTransport({ labClient, agentId, model = NATIVE_DEFAULT_MODEL, steering = [], maxTokens = 512, onWhitebox = () => {}, breaker = getCircuitBreaker('safety:native') }) {
  return {
    model: `native:${model}`,
    breaker,
    async generate({ system, user, maxTokens: wanted, temperature = 0 }) {
      if (!breaker.canExecute()) throw new NativeCallError(`native ${model} circuit open for ${agentId}`, 'circuit_open');
      let res;
      try {
        res = await labClient.nativeGenerate({
          agentId, system: String(system ?? ''), user: String(user ?? ''), model,
          maxTokens: Math.max(1, Math.min(maxTokens, Number(wanted) || maxTokens)),
          temperature: Math.max(0, Math.min(2, Number(temperature) || 0)), steering
        });
      } catch (err) {
        if (BREAKER_NEUTRAL.has(err?.code)) breaker.recordSuccess(); else breaker.recordFailure();
        if (err?.code === 'invalid_input' && err?.detail?.code === 'added_token_in_data') {
          // same signal as the cascade (whitebox layer): chat control tokens in agent input; telemetry only
          const refusal = { agentId, model, whitebox: null, steering: null, truncated: false, refused: ADDED_TOKEN_REASON };
          Promise.resolve().then(() => onWhitebox(refusal)).catch(() => {});
        }
        throw new NativeCallError(`native ${model} call failed for ${agentId}: ${err?.code ?? 'error'}`, err?.code ?? 'error');
      }
      if (typeof res?.content !== 'string') {
        breaker.recordFailure();
        throw new NativeCallError('native generation returned no content', 'invalid_response');
      }
      breaker.recordSuccess();
      const observation = { agentId, model, whitebox: res.whitebox ?? null, steering: res.steering ?? null, truncated: res.truncated === true };
      Promise.resolve().then(() => onWhitebox(observation)).catch(() => {});      // telemetry never fails the call
      return { content: res.content, inputTokens: Number(res.usage?.inputTokens) || 0, outputTokens: Number(res.usage?.outputTokens) || 0, toolUse: null };
    }
  };
}
