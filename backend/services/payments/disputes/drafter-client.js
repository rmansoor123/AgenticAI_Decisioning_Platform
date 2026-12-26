// backend/services/payments/disputes/drafter-client.js — a PRIVATE LLMClient per draft (plan P3 R3, R4). Not the shared
// singleton: its wrappers, switches and cost id touch nobody else. The client records cost under its own agentId
// (llm-client.js:192,229), so the drafter's reconcile reads an exact delta. Provider SDK retries are off; prompt tracking
// (PromptLayer) and provider error text are off; every provider attempt reserves its worst case (prompt bytes as a token
// bound x input price + max tokens x output price) against the per-draft cap before it starts and settles to the reported
// usage afterwards (a failed attempt stays charged); at most maxAttempts attempts. A refusal throws DraftCapReached, which
// has no `status`, so LLMClient.complete never retries it and returns null. The platform llm_output safety checkpoint
// (LLMClient._guardOutput) stays on: its paid layers are capped by the existing safety budgets.
// A draft of the local model (core/llm-fallback.js) costs nothing: it reserves nothing, or gets its reserve back.
import { LLMClient } from '../../../agents/core/llm-client.js';
import { modelPricing } from '../../../agents/core/cost-tracker.js';
import { isOutOfCredit } from '../../../agents/core/llm-fallback.js';

const DEFAULT_MAX_TOKENS = 2048;
const MESSAGE_OVERHEAD_TOKENS = 64;
const SDK_TIMEOUT_MS = 45000;

export class DraftCapReached extends Error {
  constructor(code = 'cap_reached') { super(code); this.name = 'DraftCapReached'; this.code = code; }
}

export function createDraftClient({ agentId, capUsd, maxAttempts, LLMClientClass = LLMClient }) {
  const llm = new LLMClientClass({ agentId });
  llm.promptTracking = false;
  llm.logErrorDetail = false;
  if (llm.client && typeof llm.client.maxRetries === 'number') { llm.client.maxRetries = 0; llm.client.timeout = SDK_TIMEOUT_MS; }
  const cap = { capUsd, spentUsd: 0, attempts: 0, refused: 0, failed: 0 };
  for (const name of ['_callOpenAI', '_callAnthropic']) {
    const original = llm[name];
    if (typeof original !== 'function') continue;
    llm[name] = async function cappedAttempt(model, temperature, system, user, options = {}) {
      const pricing = llm.expectedPricing ? llm.expectedPricing(model) : modelPricing(model);
      if (!pricing) { cap.refused++; throw new DraftCapReached('pricing_unknown'); }
      const worst = ((Buffer.byteLength(String(system ?? ''), 'utf8') + Buffer.byteLength(String(user ?? ''), 'utf8') + MESSAGE_OVERHEAD_TOKENS) * pricing.input
        + (Number(options?.maxTokens) || DEFAULT_MAX_TOKENS) * pricing.output) / 1e6;
      if (cap.attempts >= maxAttempts || cap.spentUsd + worst > capUsd) { cap.refused++; throw new DraftCapReached('cap_reached'); }
      cap.attempts++;
      cap.spentUsd += worst;
      let out;
      try {
        out = await original.call(llm, model, temperature, system, user, options);
      } catch (err) {
        cap.failed++;
        if (err?.local && !err.remoteUnsettled) cap.spentUsd -= worst;   // the local model failed; OpenAI had refused for missing credit or was not asked
        const e = new Error('provider call failed');
        e.name = 'ProviderCallError';
        if (err?.status !== undefined) e.status = err.status;
        if (isOutOfCredit(err)) e.code = 'insufficient_quota';
        else if (err?.local) { e.code = err.code; e.local = true; }
        throw e;
      }
      const inTok = Number(out?.inputTokens) || 0;
      const outTok = Number(out?.outputTokens) || 0;
      const real = out?.local ? null : (pricing.input > 0 ? pricing : modelPricing(model) ?? pricing);   // a recheck may have reached OpenAI after all
      if (!real) { if (!out.remoteUnsettled) cap.spentUsd -= worst; }
      else if (inTok > 0 || outTok > 0) cap.spentUsd += (inTok * real.input + outTok * real.output) / 1e6 - worst;
      return out;
    };
  }
  return { llm, cap };
}
