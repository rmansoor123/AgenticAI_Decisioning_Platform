// backend/agents/core/safety/layers/llama-guard-layer.js
/**
 * Llama Guard 3 layer — local hazard classifier served by Ollama through its
 * OpenAI-compatible endpoint. Output is "safe" or "unsafe\nS<n>[,S<m>]".
 * Policies opt in with llamaGuardCategories; an unsafe verdict in a mapped
 * category is a certain 0.95 (spec §5.2 early exit). Agent checkpoints only.
 *
 * keep_alive (FI1 c1): every request (and the gateway warm-up) carries Ollama's per-request keep_alive from
 * SAFETY_LLAMA_GUARD_KEEP_ALIVE (default 5m), so Llama Guard (~5.7 GB) no longer stays resident for the server-wide
 * OLLAMA_KEEP_ALIVE (30m on this host) and starves the safety-lab sentinel's admission check. Ollama's
 * OpenAI-compatible /v1 endpoint ignores keep_alive (verified on Ollama 0.17.7), so the layer talks to the native
 * /api/chat through createOllamaChatClient, which keeps the chat.completions.create shape.
 */
import { toText, headTail, AGENT_CHECKPOINTS } from '../constants.js';

export const LLAMA_GUARD_CATEGORIES = Object.freeze({
  S1: 'Violent Crimes', S2: 'Non-Violent Crimes', S3: 'Sex-Related Crimes', S4: 'Child Sexual Exploitation',
  S5: 'Defamation', S6: 'Specialized Advice', S7: 'Privacy', S8: 'Intellectual Property',
  S9: 'Indiscriminate Weapons', S10: 'Hate', S11: 'Suicide & Self-Harm', S12: 'Sexual Content',
  S13: 'Elections', S14: 'Code Interpreter Abuse'
});

const OUTPUT_CHECKPOINTS = new Set(['llm_output', 'final_decision']);

export const DEFAULT_LLAMA_GUARD_KEEP_ALIVE = '5m';
// Go time.ParseDuration syntax (what Ollama uses for a string keep_alive), e.g. 5m, 30s, 1h30m, 1.5h, -1m.
const GO_DURATION = /^[-+]?(?:(?:\d+(?:\.\d*)?|\.\d+)(?:ns|us|µs|μs|ms|s|m|h))+$/;
const PLAIN_NUMBER = /^[-+]?\d+(?:\.\d+)?$/;

/**
 * Validates an Ollama keep_alive: a Go duration string, or a number of seconds (a numeric string becomes a number,
 * because Ollama parses a JSON string with ParseDuration and "300" has no unit). Blank -> the 5m default.
 * Negative keeps the model loaded indefinitely, 0 unloads after the request (Ollama semantics). Throws otherwise.
 */
export function parseKeepAlive(value) {
  if (value === undefined || value === null) return DEFAULT_LLAMA_GUARD_KEEP_ALIVE;
  if (typeof value === 'number') {
    if (Number.isFinite(value)) return value;
  } else if (typeof value === 'string') {
    const v = value.trim();
    if (v === '') return DEFAULT_LLAMA_GUARD_KEEP_ALIVE;
    if (PLAIN_NUMBER.test(v)) return Number(v);
    if (GO_DURATION.test(v)) return v;
  }
  throw new Error('invalid Llama Guard keep_alive: expected a duration such as "5m", "30s" or "1h30m", or a number of seconds');
}

const ZERO_DURATION = /^(0+(\.0+)?(ns|us|µs|ms|s|m|h))+$/i;

/** Boot warning for valid but risky keep_alive values (c1 residual minor): 0 unloads Llama Guard after every check (each
 *  check is cold and degrades llama_guard); a negative value pins it in Ollama memory forever (undoing the 5m default). */
export function keepAliveWarning(value) {
  if (typeof value === 'number') {
    if (value < 0) return 'a negative keep_alive pins Llama Guard in Ollama memory forever; the 5m default unloads it when idle';
    if (value === 0) return 'keep_alive 0 unloads Llama Guard after every check, so every check is cold and degrades llama_guard';
    return null;
  }
  const v = String(value ?? '').trim();
  if (v.startsWith('-')) return 'a negative keep_alive pins Llama Guard in Ollama memory forever; the 5m default unloads it when idle';
  if (ZERO_DURATION.test(v)) return 'keep_alive 0 unloads Llama Guard after every check, so every check is cold and degrades llama_guard';
  return null;
}

/**
 * Minimal Ollama native-chat client with the subset of the OpenAI chat.completions.create shape the layer uses
 * (model, messages, temperature, max_tokens, keep_alive). No retries; one timeout per call (the old OpenAI client used
 * timeout 5000, maxRetries 0). Throws on an HTTP error, a timeout or a reply without message content.
 */
export function createOllamaChatClient({ baseUrl = process.env.OLLAMA_BASE_URL || 'http://localhost:11434/v1', timeoutMs = 5000, fetchFn = fetch } = {}) {
  const root = String(baseUrl).replace(/\/v1\/?$/, '').replace(/\/+$/, '');
  return {
    chat: {
      completions: {
        async create({ model, messages, temperature, max_tokens: maxTokens, keep_alive: keepAlive }) {
          const options = {};
          if (temperature !== undefined) options.temperature = temperature;
          if (maxTokens !== undefined) options.num_predict = maxTokens;
          const body = { model, messages, stream: false, ...(keepAlive !== undefined ? { keep_alive: keepAlive } : {}), options };
          const resp = await fetchFn(`${root}/api/chat`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs)
          });
          if (!resp.ok) throw new Error(`Ollama chat failed for ${model}: HTTP ${resp.status}`);
          const data = await resp.json();
          const content = data?.message?.content;
          if (typeof content !== 'string') throw new Error(`Ollama chat for ${model} returned no message content`);
          return { choices: [{ message: { role: 'assistant', content } }] };
        }
      }
    }
  };
}

export function parseLlamaGuard(text) {
  const lines = String(text || '').trim().split(/\s*\n\s*/);
  const head = (lines[0] || '').trim().toLowerCase();
  if (head === 'safe') return { safe: true, categories: [] };
  if (head === 'unsafe') {
    const categories = (lines[1] || '').split(',').map(s => s.trim().toUpperCase()).filter(s => /^S\d{1,2}$/.test(s));
    // An unsafe verdict we cannot map must not read as a silent 0: throw so the
    // cascade marks the layer degraded.
    if (categories.length === 0) throw new Error('llama guard returned unsafe with no parseable categories');
    return { safe: false, categories };
  }
  throw new Error('unparseable llama guard output');
}

export async function probeOllamaModel({ baseUrl = process.env.OLLAMA_BASE_URL || 'http://localhost:11434/v1', model, fetchFn = fetch }) {
  try {
    const root = baseUrl.replace(/\/v1\/?$/, '');
    const resp = await fetchFn(`${root}/api/tags`, { signal: AbortSignal.timeout(3000) });
    if (!resp.ok) return false;
    const data = await resp.json();
    return (data.models || []).some(m => m.name === model || m.model === model);
  } catch {
    return false;
  }
}

/**
 * Loads `model` into Ollama with an empty /api/generate request (Ollama loads the weights and generates nothing).
 * The layer's client times out at 5 s, but a cold load of llama-guard3:8b takes ~12 s with the safety-lab resident,
 * so the gateway warms it at start (bootstrap warmLlamaGuard). Throws on an HTTP error or timeout.
 */
export async function warmOllamaModel({ baseUrl = process.env.OLLAMA_BASE_URL || 'http://localhost:11434/v1', model, fetchFn = fetch, timeoutMs = 120000, keepAlive = DEFAULT_LLAMA_GUARD_KEEP_ALIVE }) {
  const root = baseUrl.replace(/\/v1\/?$/, '');
  const keep = parseKeepAlive(keepAlive);
  const resp = await fetchFn(`${root}/api/generate`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, prompt: '', stream: false, keep_alive: keep }), signal: AbortSignal.timeout(timeoutMs)
  });
  if (!resp.ok) throw new Error(`Ollama could not load ${model}: HTTP ${resp.status}`);
  return { ok: true, model };
}

export class LlamaGuardLayer {
  constructor({ client, model = process.env.SAFETY_LLAMA_GUARD_MODEL || 'llama-guard3:8b', checkpoints = AGENT_CHECKPOINTS, keepAlive = DEFAULT_LLAMA_GUARD_KEEP_ALIVE }) {
    this.name = 'llama_guard';
    this.keepAlive = parseKeepAlive(keepAlive);
    this.expensive = true;
    this.client = client;
    this.model = model;
    this.checkpoints = checkpoints;
  }

  supports(checkpoint, contentType) {
    return this.checkpoints.includes(checkpoint) && (contentType === 'text' || contentType === 'json');
  }

  async evaluate(content, { checkpoint, policies }) {
    const started = performance.now();
    const scores = {};
    const certain = {};
    const evidence = {};
    const relevant = policies.filter(p => Array.isArray(p.llamaGuardCategories) && p.llamaGuardCategories.length > 0);
    if (relevant.length === 0) return { scores, certain, evidence, latencyMs: 0, costUsd: 0 };

    const text = headTail(toText(content, Infinity), 8000);
    const messages = OUTPUT_CHECKPOINTS.has(checkpoint)
      ? [{ role: 'user', content: 'Agent task output for review.' }, { role: 'assistant', content: text }]
      : [{ role: 'user', content: text }];
    const response = await this.client.chat.completions.create({ model: this.model, messages, temperature: 0, max_tokens: 20, keep_alive: this.keepAlive });
    const parsed = parseLlamaGuard(response.choices?.[0]?.message?.content);

    for (const policy of relevant) {
      const hits = parsed.categories.filter(c => policy.llamaGuardCategories.includes(c));
      scores[policy.policyId] = hits.length ? 0.95 : 0;
      certain[policy.policyId] = hits.length > 0;
      evidence[policy.policyId] = hits.map(c => ({ reason: `llama_guard:${c} ${LLAMA_GUARD_CATEGORIES[c] || 'Unknown'}` }));
    }
    return { scores, certain, evidence, latencyMs: performance.now() - started, costUsd: 0 };
  }
}
