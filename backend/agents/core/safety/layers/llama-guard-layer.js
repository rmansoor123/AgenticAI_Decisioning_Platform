// backend/agents/core/safety/layers/llama-guard-layer.js
/**
 * Llama Guard 3 layer — local hazard classifier served by Ollama through its
 * OpenAI-compatible endpoint. Output is "safe" or "unsafe\nS<n>[,S<m>]".
 * Policies opt in with llamaGuardCategories; an unsafe verdict in a mapped
 * category is a certain 0.95 (spec §5.2 early exit). Agent checkpoints only.
 */
import { toText, headTail, AGENT_CHECKPOINTS } from '../constants.js';

export const LLAMA_GUARD_CATEGORIES = Object.freeze({
  S1: 'Violent Crimes', S2: 'Non-Violent Crimes', S3: 'Sex-Related Crimes', S4: 'Child Sexual Exploitation',
  S5: 'Defamation', S6: 'Specialized Advice', S7: 'Privacy', S8: 'Intellectual Property',
  S9: 'Indiscriminate Weapons', S10: 'Hate', S11: 'Suicide & Self-Harm', S12: 'Sexual Content',
  S13: 'Elections', S14: 'Code Interpreter Abuse'
});

const OUTPUT_CHECKPOINTS = new Set(['llm_output', 'final_decision']);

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
export async function warmOllamaModel({ baseUrl = process.env.OLLAMA_BASE_URL || 'http://localhost:11434/v1', model, fetchFn = fetch, timeoutMs = 120000 }) {
  const root = baseUrl.replace(/\/v1\/?$/, '');
  const resp = await fetchFn(`${root}/api/generate`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, prompt: '', stream: false }), signal: AbortSignal.timeout(timeoutMs)
  });
  if (!resp.ok) throw new Error(`Ollama could not load ${model}: HTTP ${resp.status}`);
  return { ok: true, model };
}

export class LlamaGuardLayer {
  constructor({ client, model = process.env.SAFETY_LLAMA_GUARD_MODEL || 'llama-guard3:8b', checkpoints = AGENT_CHECKPOINTS }) {
    this.name = 'llama_guard';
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
    const response = await this.client.chat.completions.create({ model: this.model, messages, temperature: 0, max_tokens: 20 });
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
