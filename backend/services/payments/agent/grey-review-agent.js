// backend/services/payments/agent/grey-review-agent.js
/**
 * The grey-zone review adapter (spec §3, §6; plan P2 ruling 12): the existing PaymentRiskAgent, unmodified, with
 *  - its seven manifest tools re-registered with bounded handlers over the review context (no 10,000-row legacy scan);
 *  - no-op knowledge base and self-correction (no shared KB write, no account id in any log);
 *  - whitelisted agent events (no input, params, free text, correlation id), a code-only input view, code-only trace and
 *    decision-log views, and no knowledge write-back;
 *  - (amendment A1) every base-agent channel that can put OTHER agents' data into a prompt switched off: vector + KB
 *    retrieval (dualRetrieve), relevant memory (in-process short-term, long-term, temporal), pattern-memory matches, the
 *    shared memory store's reads and writes, and the context engine. The live agent shares these stores (its memory
 *    holds seller ids, the shared KB holds legacy buyer ids), so a review prompt must never read them.
 * One dedicated instance (getPaymentsGreyReviewAgent) serves reviews only; the live /api/payment agent singleton
 * (payment-risk-agent.js:503) is untouched. The caller runs every review inside runPrivate (verdict previews, approval
 * events and the paid eval tracker follow the core private scope).
 */
import { PaymentRiskAgent } from '../../../agents/specialized/payment-risk-agent.js';
import { privateEventPayload, scopeAware, privateTraceMethods, privateDecisionMethods } from '../../../agents/core/private-agent-view.js';
import { boundedTools } from './bounded-tools.js';
import { PAYMENTS_GREY_REVIEW_TYPE } from './review-context.js';

const CODE_RE = /^[A-Za-z0-9_]{1,40}$/;
export function privateInputView(input) {
  const i = input && typeof input === 'object' ? input : {};
  const code = (v) => (typeof v === 'string' && CODE_RE.test(v) ? v : null);
  return { type: code(i.type), band: code(i.band), score: Number.isFinite(i.score) ? i.score : null };
}
const ALWAYS = { when: () => true };
const TRACE = privateTraceMethods(privateInputView);
const DECISIONS = privateDecisionMethods(privateInputView);
const NO_KB = Object.freeze({ addKnowledge: () => {}, searchKnowledge: async () => [] });
const NO_SELF_CORRECTION = Object.freeze({ logPrediction: () => {}, getAccuracy: () => ({}) });
const NO_CONTEXT_ENGINE = Object.freeze({ assembleContext: async () => ({}) });
// A1: the shared memory store, read-blind and write-dead for this instance. Reads base-agent makes (queryLongTerm,
// getShortTerm) answer empty; writes (saveShortTerm, saveLongTerm, saveEpisode, ...) and the pattern consolidation are
// no-ops; anything else passes through.
const MEMORY_READS = new Set(['queryLongTerm', 'getShortTerm']);
const MEMORY_WRITE_RE = /^(save|add|store|consolidate)/;
const blindMemory = (store) => new Proxy(store, {
  get: (t, k) => (MEMORY_READS.has(k) ? async () => [] : MEMORY_WRITE_RE.test(String(k)) ? async () => {} : (typeof t[k] === 'function' ? t[k].bind(t) : t[k]))
});

export class PaymentsGreyReviewAgent extends PaymentRiskAgent {
  constructor() {
    super();
    this.knowledgeBase = NO_KB;
    this.selfCorrection = NO_SELF_CORRECTION;
    this.contextEngine = NO_CONTEXT_ENGINE;
    for (const [name, description, handler] of boundedTools()) this.registerTool(name, description, handler);
  }

  // BaseAgent assigns these lazily (base-agent.js:116,120-121,171-176); the setters wrap whatever it assigns.
  get traceCollector() { return this._payTrace ?? null; }
  set traceCollector(v) { this._payTrace = v && typeof v === 'object' ? scopeAware(v, TRACE, ALWAYS) : v; }
  get decisionLogger() { return this._payDecisions ?? null; }
  set decisionLogger(v) { this._payDecisions = v && typeof v === 'object' ? scopeAware(v, DECISIONS, ALWAYS) : v; }
  get memoryStore() { return this._payMemory ?? null; }
  set memoryStore(v) { this._payMemory = v && typeof v === 'object' ? blindMemory(v) : v; }

  // A1: retrieval channels that feed THINK / PLAN prompts (base-agent.js think :1125-1134, plan :1189, :1614, :1652, :1887).
  async dualRetrieve() { return []; }
  async retrieveRelevantMemory() { return { recent: [], learned: [], temporal: [] }; }
  checkPatterns() { return { matches: [] }; }

  sanitizeInput(input) { return privateInputView(input); }

  emitEvent(eventType, data) {
    const correlationId = this._correlationId;
    this._correlationId = null;
    try { return super.emitEvent(eventType, privateEventPayload(data, PAYMENTS_GREY_REVIEW_TYPE)); } finally { this._correlationId = correlationId; }
  }

  async writeBackKnowledge() { /* never: a review verdict must not feed the shared KB or vector store */ }

  /** One review: the agent's full reasoning loop over the identity-free input. */
  review(input) { return this.reason(input, { input, evaluationType: PAYMENTS_GREY_REVIEW_TYPE }); }
}

let instance = null;
export function getPaymentsGreyReviewAgent() {
  if (!instance) instance = new PaymentsGreyReviewAgent();
  return instance;
}
