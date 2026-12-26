/**
 * LLM Client - Multi-Provider (Groq + Ollama + OpenAI + Anthropic)
 *
 * Provides LLM reasoning capabilities to agents with:
 * - Groq, Ollama, OpenAI, and Anthropic provider support (LLM_PROVIDER env var)
 * - Singleton pattern for shared client
 * - Graceful fallback when API key absent
 * - Retry with exponential backoff
 * - Usage/latency stats tracking
 * - Response caching (hash-based, TTL-aware)
 * - Cost tracking with per-agent attribution
 * - Native mode (plan c2a, off by default): agents listed in SAFETY_NATIVE_AGENTS get their own client served by the
 *   safety-lab's local Qwen (POST /native/generate); every other agent keeps the shared singleton, unchanged
 * - In the running platform only (llm-fallback.js): when OpenAI has no credit the same call is answered by the local model, and Ollama
 *   calls go through the one line in front of it. The cache, the costs and the traces name the model that answered. Native clients and
 *   clients with `localFallback === false` (the MarketDojo sandbox) never fall back.
 */

import { getLLMCache } from './llm-cache.js';
import { getCostTracker, modelPricing, registerFreeModel } from './cost-tracker.js';
import { OUT_OF_CREDIT_TEXT, answeredBy, createCreditAwareFetch, errorCode, isOutOfCredit, localFallback, reportOutOfCredit } from './llm-fallback.js';
import { isHostedModelName, localModelName } from './local-model-client.js';
import { getAgentSafetyHooks } from './safety/index.js';
import { parseNativeConfig, createNativeTransport } from './safety/native-mode.js';
import { createSafetyLabClient } from './safety/layers/safety-lab-client.js';

// Dynamic SDK imports
let Anthropic = null;
let OpenAI = null;

try {
  const mod = await import('@anthropic-ai/sdk');
  Anthropic = mod.default || mod.Anthropic;
} catch {
  // Anthropic SDK not installed
}

try {
  const mod = await import('openai');
  OpenAI = mod.default || mod.OpenAI;
} catch {
  // OpenAI SDK not installed
}

const LLM_PROVIDER = process.env.LLM_PROVIDER || 'ollama'; // 'groq' | 'ollama' | 'openai' | 'anthropic'

const DEFAULT_MODELS = {
  groq: 'llama-3.3-70b-versatile',
  ollama: 'qwen2.5:7b',
  openai: 'gpt-4o-mini',
  anthropic: 'claude-haiku-4-5-20251001'
};

const MODEL = process.env.LLM_MODEL || DEFAULT_MODELS[LLM_PROVIDER] || 'gpt-4o-mini';
const TEMPERATURE = 0.3;
const MAX_TOKENS = 2048;
const MAX_RETRIES = 5;
const BASE_DELAY_MS = 1000;
const RATE_LIMIT_DELAY_MS = 15000;

export class LLMClient {
  /** provider defaults to LLM_PROVIDER (the shared singleton); 'native' is a per-agent client served by the safety-lab
   *  (plan c2a native mode) — `native` is its transport and `agentId` its cost/guard identity. */
  constructor({ provider = LLM_PROVIDER, model = MODEL, native = null, agentId = null, useLlm = process.env.USE_LLM === 'true' } = {}) {
    this.client = null;
    this.enabled = false;
    this.provider = provider;
    this.model = model;
    this.agentId = agentId;
    this.stats = {
      calls: 0,
      totalTokens: 0,
      errors: 0,
      totalLatencyMs: 0
    };
    this.repairStats = { attempts: 0, successes: 0 };

    if (!useLlm) {
      console.log('LLM Client disabled (USE_LLM not true). Agents use hardcoded logic.');
      return;
    }

    if (this.provider === 'native') {
      this._initNative(native);
    } else if (this.provider === 'groq') {
      this._initGroq();
    } else if (this.provider === 'openai') {
      this._initOpenAI();
    } else if (this.provider === 'ollama') {
      this._initOllama();
    } else {
      this._initAnthropic();
    }
  }

  _initNative(native) {
    if (native && typeof native.generate === 'function') {
      this.client = native;
      this.enabled = true;
      console.log(`LLM Client initialized (native ${this.model} via the safety-lab) for ${this.agentId}`);
    } else {
      console.warn(`LLM Client: native mode for ${this.agentId} has no transport; the agent uses hardcoded logic.`);
    }
  }

  _initOpenAI() {
    const apiKey = process.env.OPENAI_API_KEY;
    if (OpenAI && apiKey && apiKey !== 'your_openai_key') {
      try {
        this.client = new OpenAI({ apiKey, fetch: createCreditAwareFetch() });
        this.enabled = true;
        console.log(`LLM Client initialized (OpenAI, model: ${this.model})`);
      } catch (e) {
        console.warn('LLM Client: Failed to initialize OpenAI SDK:', e.message);
      }
    } else {
      const reasons = [];
      if (!OpenAI) reasons.push('SDK not installed');
      if (!apiKey || apiKey === 'your_openai_key') reasons.push('no OPENAI_API_KEY');
      console.log(`LLM Client: OpenAI disabled (${reasons.join(', ')}). Agents use hardcoded logic.`);
    }
  }

  _initGroq() {
    const apiKey = process.env.GROQ_API_KEY;
    if (OpenAI && apiKey && apiKey !== 'your_groq_key') {
      try {
        this.client = new OpenAI({ baseURL: 'https://api.groq.com/openai/v1', apiKey });
        this.enabled = true;
        console.log(`LLM Client initialized (Groq, model: ${this.model})`);
      } catch (e) {
        console.warn('LLM Client: Failed to initialize Groq:', e.message);
      }
    } else {
      const reasons = [];
      if (!OpenAI) reasons.push('OpenAI SDK not installed');
      if (!apiKey || apiKey === 'your_groq_key') reasons.push('no GROQ_API_KEY');
      console.log(`LLM Client: Groq disabled (${reasons.join(', ')}). Agents use hardcoded logic.`);
    }
  }

  _initOllama() {
    const baseURL = process.env.OLLAMA_BASE_URL || 'http://localhost:11434/v1';
    if (isHostedModelName(this.model)) {   // LLM_PROVIDER was changed and LLM_MODEL was not
      const model = localModelName(process.env);
      console.warn(`LLM Client: ${this.model} is no local model; Ollama is asked for ${model}`);
      this.model = model;
    }
    registerFreeModel(this.model);
    if (OpenAI) {
      try {
        this.client = new OpenAI({ baseURL, apiKey: 'ollama' });
        this.enabled = true;
        console.log(`LLM Client initialized (Ollama, model: ${this.model}, baseURL: ${baseURL})`);
      } catch (e) {
        console.warn('LLM Client: Failed to initialize Ollama via OpenAI SDK:', e.message);
      }
    } else {
      console.log('LLM Client: Ollama disabled (OpenAI SDK not installed — required for OpenAI-compatible API). Agents use hardcoded logic.');
    }
  }

  _initAnthropic() {
    const apiKey = process.env.ANTHROPIC_API_KEY;
    if (Anthropic && apiKey && apiKey !== 'your_anthropic_key') {
      try {
        this.client = new Anthropic({ apiKey });
        this.enabled = true;
        console.log(`LLM Client initialized (Anthropic Claude, model: ${this.model})`);
      } catch (e) {
        console.warn('LLM Client: Failed to initialize Anthropic SDK:', e.message);
      }
    } else {
      const reasons = [];
      if (!Anthropic) reasons.push('SDK not installed');
      if (!apiKey || apiKey === 'your_anthropic_key') reasons.push('no ANTHROPIC_API_KEY');
      console.log(`LLM Client: Anthropic disabled (${reasons.join(', ')}). Agents use hardcoded logic.`);
    }
  }

  /** llm_output checkpoint. Skipped for the safety system's own calls. Never mutates `result`. */
  async _guardOutput(agentId, result) {
    if (!result || String(agentId).startsWith('SAFETY_')) return result;
    const safety = getAgentSafetyHooks();
    if (!safety) return result;
    const guarded = await safety.checkLlmOutput({ agentId, content: result.content });
    if (guarded.blocked) {
      this.stats.safetyBlocked = (this.stats.safetyBlocked || 0) + 1;
      return null;
    }
    return guarded.content === result.content ? result : { ...result, content: guarded.content };
  }

  /** The fallback of the running platform; null in scripts and for clients that must keep their model. */
  _fallback() {
    if (this.localFallback === false || !(this.provider === 'openai' || this.provider === 'ollama')) return null;
    const platform = localFallback();
    return this.provider === 'ollama' && !platform?.local.usable ? null : platform;
  }

  /** The model that would answer a call for `asked` now. */
  _modelFor(asked) {
    if (this.provider === 'ollama') return isHostedModelName(asked) ? this.model : asked;
    const platform = this._fallback();
    return platform?.state.peek().local ? platform.local.modelFor(asked) : asked;
  }

  /** USD per million tokens of the next call: zero while the local model answers, null for a model without a price. */
  expectedPricing(asked = this.model) {
    return this._fallback() && (this.provider === 'ollama' || this._fallback().state.peek().local) ? { input: 0, output: 0 } : modelPricing(asked);
  }

  /**
   * Call LLM with system + user prompts.
   * Routes to OpenAI or Anthropic based on provider.
   */
  async complete(systemPrompt, userPrompt, options = {}) {
    if (!this.enabled) return null;

    const asked = this.provider === 'native' ? this.model : (options.model || this.model);   // native: the lab model is fixed per agent
    const temperature = options.temperature ?? TEMPERATURE;
    const agentId = options.agentId || this.agentId || 'SYSTEM';
    const skipCache = options.skipCache || this.provider === 'native';   // native: every call is a probed forward pass

    // Check cache first
    if (!skipCache) {
      const cache = getLLMCache();
      const cached = cache.get(this._modelFor(asked), temperature, systemPrompt, userPrompt);
      if (cached) {
        this.stats.calls++;
        return this._guardOutput(agentId, cached);
      }
    }

    const startTime = Date.now();
    let lastError = null;

    for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
      try {
        let result;
        if (this.provider === 'native') {
          result = await this.client.generate({ system: systemPrompt, user: userPrompt, maxTokens: options.maxTokens, temperature });
        } else if (this.provider === 'groq' || this.provider === 'openai' || this.provider === 'ollama') {
          result = await this._callOpenAI(asked, temperature, systemPrompt, userPrompt, options);
        } else {
          result = await this._callAnthropic(asked, temperature, systemPrompt, userPrompt, options);
        }

        const latencyMs = Date.now() - startTime;
        const { inputTokens, outputTokens, content, toolUse } = result;
        const model = result.model || asked;   // the one that answered

        this.stats.calls++;
        this.stats.totalTokens += inputTokens + outputTokens;
        this.stats.totalLatencyMs += latencyMs;

        // `this.costTracker` is unset on every production client; the MarketDojo sandbox (phase d1) sets a private,
        // non-persisting tracker on its per-task wrapper so benchmark spend never reaches agent_costs (D2).
        const costTracker = this.costTracker ?? getCostTracker();
        costTracker.recordCost(agentId, model, inputTokens, outputTokens, latencyMs);

        const finalResult = {
          content,
          usage: { inputTokens, outputTokens },
          latencyMs,
          toolUse,
          model   // the one that answered
        };

        // Safety: llm_output checkpoint (skipped for the safety system's own calls)
        const guardedResult = await this._guardOutput(agentId, finalResult);
        if (!guardedResult) return null;
        finalResult.content = guardedResult.content;

        if (!skipCache) {
          const cache = getLLMCache();
          cache.set(model, temperature, systemPrompt, userPrompt, finalResult);
        }

        // Fire-and-forget: track in PromptLayer (off only on MarketDojo sandbox wrappers, promptTracking === false; D2)
        if (this.promptTracking !== false) try {
          const { trackPromptCall } = await import('./promptlayer-client.js');
          trackPromptCall({
            promptName: options.phase || 'unknown',
            promptVersion: options.promptVersion || '1',
            input: userPrompt,
            output: finalResult.content,
            model,
            latencyMs,
            tokens: inputTokens + outputTokens,
            agentId,
            metadata: { temperature, provider: result.local ? 'ollama' : this.provider }
          }).catch(() => {});
        } catch (_) { /* non-critical — PromptLayer may not be available */ }

        return finalResult;
      } catch (error) {
        lastError = error;
        if (error?.local || (this.provider === 'openai' && isOutOfCredit(error))) break;   // waiting would not help
        const status = error?.status || error?.statusCode || error?.code;

        if (status === 429 || status === 'rate_limit_exceeded') {
          const delay = RATE_LIMIT_DELAY_MS * (attempt + 1);
          console.warn(`LLM Client: Rate limited, waiting ${delay / 1000}s (attempt ${attempt + 1}/${MAX_RETRIES})`);
          await new Promise(r => setTimeout(r, delay));
          continue;
        }
        if (typeof status === 'number' && status >= 500) {
          const delay = BASE_DELAY_MS * Math.pow(2, attempt);
          await new Promise(r => setTimeout(r, delay));
          continue;
        }

        // Non-retryable error
        break;
      }
    }

    this.stats.errors++;
    if (this.provider === 'openai' && reportOutOfCredit(lastError)) console.warn(`LLM Client: ${OUT_OF_CREDIT_TEXT}`);
    // Code only: the text of a provider can hold a part of the key or of the prompt.
    else console.warn(`LLM Client: Call failed after retries: status ${lastError?.status ?? errorCode(lastError)}${lastError?.local ? ' (the local model gave no usable answer)' : ''}`);
    return null;
  }

  async _callOpenAI(model, temperature, systemPrompt, userPrompt, options) {
    const params = {
      model: this.provider === 'ollama' ? this._modelFor(model) : model,
      max_tokens: options.maxTokens || MAX_TOKENS,
      temperature,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt }
      ]
    };
    if (this.provider === 'ollama') registerFreeModel(params.model);
    const remote = (extra) => (extra ? this.client.chat.completions.create(params, extra) : this.client.chat.completions.create(params));
    const platform = this._fallback();
    const priority = String(options.agentId || this.agentId).startsWith('SAFETY_') ? 'waited' : 'agent';
    let response;
    if (!platform) response = await remote();
    else if (this.provider === 'ollama') response = await platform.local.chat.completions.create(params, { priority });
    else response = await platform.run({ remote, params, priority, localOnly: options.localOnly === true });

    const choice = response.choices?.[0];
    const content = choice?.message?.content || '';
    const inputTokens = response.usage?.prompt_tokens || 0;
    const outputTokens = response.usage?.completion_tokens || 0;

    // OpenAI tool calls (if any)
    const toolCalls = choice?.message?.tool_calls;
    const toolUse = toolCalls?.[0] ? {
      type: 'tool_use',
      name: toolCalls[0].function?.name,
      input: JSON.parse(toolCalls[0].function?.arguments || '{}')
    } : null;

    return { content, inputTokens, outputTokens, toolUse, model: answeredBy(response, params.model), local: Boolean(response.localModel), remoteUnsettled: response.remoteUnsettled === true };
  }

  async _callAnthropic(model, temperature, systemPrompt, userPrompt, options) {
    const response = await this.client.messages.create({
      model,
      max_tokens: options.maxTokens || MAX_TOKENS,
      temperature,
      system: systemPrompt,
      messages: [{ role: 'user', content: userPrompt }]
    });

    const content = response.content
      .filter(b => b.type === 'text')
      .map(b => b.text)
      .join('\n');

    const toolUse = response.content.find(b => b.type === 'tool_use') || null;
    const inputTokens = response.usage?.input_tokens || 0;
    const outputTokens = response.usage?.output_tokens || 0;

    return { content, inputTokens, outputTokens, toolUse };
  }

  /**
   * Parse LLM output into chain-of-thought step types
   */
  parseReasoning(text) {
    if (!text) return [];

    const steps = [];
    const lines = text.split('\n').filter(l => l.trim());

    for (const line of lines) {
      const trimmed = line.trim();
      if (/^(observ|notic|see|detect|found)/i.test(trimmed)) {
        steps.push({ type: 'observation', content: trimmed });
      } else if (/^(hypothes|suspect|likely|could be|might be|possibly)/i.test(trimmed)) {
        steps.push({ type: 'hypothesis', content: trimmed });
      } else if (/^(evidence|data shows|confirms|indicates|the .* shows)/i.test(trimmed)) {
        steps.push({ type: 'evidence', content: trimmed });
      } else if (/^(therefore|conclusion|recommend|decision|verdict|based on)/i.test(trimmed)) {
        steps.push({ type: 'conclusion', content: trimmed });
      } else if (trimmed.length > 10) {
        steps.push({ type: 'analysis', content: trimmed });
      }
    }

    return steps;
  }

  /**
   * Attempt to parse JSON from LLM text output.
   */
  _tryParseJson(text) {
    if (!text) return null;

    const codeBlockMatch = text.match(/```(?:json)?\s*\n?([\s\S]*?)```/);
    if (codeBlockMatch) {
      try {
        return JSON.parse(codeBlockMatch[1].trim());
      } catch { /* fall through */ }
    }

    const objMatch = text.match(/\{[\s\S]*\}/);
    if (objMatch) {
      try {
        return JSON.parse(objMatch[0]);
      } catch { /* fall through */ }
    }

    const arrMatch = text.match(/\[[\s\S]*\]/);
    if (arrMatch) {
      try {
        return JSON.parse(arrMatch[0]);
      } catch { /* fall through */ }
    }

    return null;
  }

  /**
   * Call LLM and parse JSON from the response, with one repair retry on parse failure.
   */
  async completeWithJsonRetry(systemPrompt, userPrompt, schema, fallback) {
    if (!this.enabled) return fallback;

    const firstResponse = await this.complete(systemPrompt, userPrompt);
    if (!firstResponse) return fallback;

    const firstParsed = this._tryParseJson(firstResponse.content);
    if (firstParsed !== null) return firstParsed;

    this.repairStats.attempts++;

    const repairPrompt =
      `The previous response could not be parsed as valid JSON.\n\n` +
      `Raw output:\n${firstResponse.content}\n\n` +
      `Expected JSON schema:\n${JSON.stringify(schema, null, 2)}\n\n` +
      `Please respond with ONLY valid JSON matching the schema above. No explanation, no markdown.`;

    const repairResponse = await this.complete(systemPrompt, repairPrompt);
    if (!repairResponse) return fallback;

    const repairParsed = this._tryParseJson(repairResponse.content);
    if (repairParsed !== null) {
      this.repairStats.successes++;
      return repairParsed;
    }

    return fallback;
  }

  /**
   * Get stats summary
   */
  getStats() {
    const stats = {
      enabled: this.enabled,
      provider: this.provider,
      model: this.model,
      answeringModel: this._modelFor(this.model),
      ...this.stats,
      avgLatencyMs: this.stats.calls > 0
        ? Math.round(this.stats.totalLatencyMs / this.stats.calls)
        : 0,
      cache: getLLMCache().getStats(),
      cost: getCostTracker().getSystemCost()
    };
    if (this.provider === 'ollama') {
      stats.ollamaBaseURL = process.env.OLLAMA_BASE_URL || 'http://localhost:11434/v1';
    }
    return stats;
  }
}

// Singleton (the configured provider) + per-agent native clients (plan c2a, controller ruling R2: off by default)
let instance = null;
let nativeConfig = null;
const nativeClients = new Map();

/** The native-mode config, parsed from process.env once and cached (F11: the gateway boot report in initSafety and the
 *  per-agent clients read this one parse). Invalid entries are logged here, once. */
export function getNativeConfig() {
  if (!nativeConfig) {
    nativeConfig = parseNativeConfig(process.env);
    for (const e of nativeConfig.errors) console.warn(`[safety] native mode: ${e}`);
  }
  return nativeConfig;
}

/** The native LLM client of one agent entry from parseNativeConfig. */
export function createNativeLLMClient(entry, config, { labClient = createSafetyLabClient({ nativeTimeoutMs: config.timeoutMs }), useLlm } = {}) {
  const native = createNativeTransport({
    labClient, agentId: entry.agentId, model: entry.model, steering: entry.steering, maxTokens: config.maxTokens,
    onWhitebox: (obs) => getAgentSafetyHooks()?.recordNativeWhitebox?.(obs)
  });
  return new LLMClient({ provider: 'native', model: native.model, native, agentId: entry.agentId, ...(useLlm === undefined ? {} : { useLlm }) });
}

/** getLLMClient() and getLLMClient(id) for an agent not listed in SAFETY_NATIVE_AGENTS return the shared singleton,
 *  exactly as before; a listed agent gets its own native client. */
export function getLLMClient(agentId = null) {
  if (agentId) {
    const entry = getNativeConfig().agents.get(agentId);
    if (entry) {
      if (!nativeClients.has(agentId)) nativeClients.set(agentId, createNativeLLMClient(entry, getNativeConfig()));
      return nativeClients.get(agentId);
    }
  }
  if (!instance) instance = new LLMClient();
  return instance;
}

/** Tests only: forget the parsed native config and the per-agent clients (the singleton is kept). */
export function resetNativeClients() {
  nativeConfig = null;
  nativeClients.clear();
}

export default { getLLMClient };
