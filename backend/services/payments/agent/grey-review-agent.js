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
 *  - (fix round 1) no effect on the live PAYMENT_RISK agent or on shared learning state: no simulated outcome is scheduled
 *    and no outcome event is handled (agent_thresholds, long-term memory, calibrator), no route on the shared messenger
 *    (the live agent keeps its PAYMENT_RISK route), no pattern-memory or in-process memory learning, no platform
 *    enrichment (legacy rule/experiment reads, telemetry rows, risk-score change), no tool discovery (only the seven
 *    bounded tools can ever be registered), and its own decision rate-limit window (PAYMENTS_GREY_REVIEW).
 *    The agent id stays PAYMENT_RISK on purpose: it selects the privileged PAYMENT_RISK capability manifest (tool and
 *    action allowlists, free-text quarantine) and the payment-risk prompts; a new id would fall back to the permissive
 *    default manifest.
 * One dedicated instance (getPaymentsGreyReviewAgent) serves reviews only; the live /api/payment agent singleton
 * (payment-risk-agent.js:503) is untouched. The caller runs every review inside runPrivate (verdict previews, approval
 * events and the paid eval tracker follow the core private scope).
 */
import { PaymentRiskAgent } from '../../../agents/specialized/payment-risk-agent.js';
import { privateEventPayload, scopeAware, privateTraceMethods, privateDecisionMethods } from '../../../agents/core/private-agent-view.js';
import { boundedTools, BOUNDED_TOOL_NAMES } from './bounded-tools.js';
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
export const GREY_REVIEW_RATE_LIMIT_KEY = 'PAYMENTS_GREY_REVIEW';
/** The five deterministic detector tools whose output PaymentRiskAgent.analyzeEvidence reads (payment-risk-agent.js:407-433). */
export const DETECTOR_TOOL_NAMES = Object.freeze(BOUNDED_TOOL_NAMES.slice(0, 5));
export const DETECTOR_COVERAGE_RATIONALE = 'grey_review_detector_coverage';
const MAX_PLAN_ACTIONS = 10;
const GREY_ONLY = Object.freeze({ success: false, error: 'grey_review_only' });
// Fix round 1 (I-1, I-3): no simulated outcome (its event would reach the live agent's feedback handler) and no
// pattern-memory read or write.
const NO_OUTCOMES = Object.freeze({ scheduleOutcome: () => null });
const NO_PATTERNS = Object.freeze({ matchPatterns: () => ({ matches: [], recommendation: null }), learnPattern: () => null, provideFeedback: () => null, getTopPatterns: () => [], getStats: () => ({}) });
// Fix round 1 (I-2): the shared messenger is never touched; every messenger call is a refused no-op.
const NO_MESSENGER = new Proxy(Object.freeze({}), { get: (_t, k) => (k === 'then' ? undefined : k === 'register' ? () => () => {} : () => Promise.resolve({ ...GREY_ONLY })) });
// Fix round 2 (I-5): every topic the process ActiveLearningManager subscribes to (active-learning.js start()). Each one
// becomes a live ACTIVE_LEARNING `cases` row attributed to the event's agentId and spends PAYMENT_RISK's hourly case quota,
// so the adapter never publishes them (policy override, reflection revision, judge overturn, citation downgrade; the
// other two are published by services / the eval tracker, listed so a future base-agent emit cannot slip through).
export const ACTIVE_LEARNING_TOPICS = Object.freeze(['agent:decision:complete', 'agent:policy:override', 'agent:reflection:revision', 'agent:eval:regression', 'agent:judge:overturn', 'agent:citation:downgrade']);
const SUPPRESSED_TOPICS = new Set(ACTIVE_LEARNING_TOPICS);
// Fix round 2 (M-6): no reasoning_checkpoints rows (base-agent.js:157 per-instance hook, as the MarketDojo sandbox does).
const NO_CHECKPOINTS = Object.freeze({ save: async () => {}, load: async () => null, loadAll: async () => [], clear: async () => {} });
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
    this.outcomeSimulator = NO_OUTCOMES;
    this.patternMemory = NO_PATTERNS;
    this.skipPlatformEnrich = true;          // I-4
    this.allowToolDiscovery = false;         // M-2
    this.rateLimitKey = GREY_REVIEW_RATE_LIMIT_KEY;   // M-5
    this.reasoningCheckpoint = NO_CHECKPOINTS;        // M-6
    for (const [name, description, handler] of boundedTools()) this.registerTool(name, description, handler);
    this._toolsSealed = true;
  }

  // I-2: BaseAgent's constructor assigns the process messenger and registers this.agentId on it (base-agent.js:114,143);
  // the getter hands it an inert stub instead, so the live agent's route is never overwritten.
  get messenger() { return NO_MESSENGER; }
  set messenger(_v) { /* the shared messenger is never kept */ }
  async handleMessage() { return { ...GREY_ONLY }; }

  // M-2: only the seven bounded tools, ever.
  registerTool(name, description, handler, meta) {
    if (this._toolsSealed || !BOUNDED_TOOL_NAMES.includes(name)) return;   // discovered or late tools are refused
    return super.registerTool(name, description, handler, meta);
  }

  // I-1: outcome events for PAYMENT_RISK (the live agent's real outcomes) are not handled here, so nothing is double-counted.
  handleOutcomeFeedback() { /* never */ }
  // I-3: no learning into shared pattern memory or the in-process / persistent memory.
  learnFromResult() { /* never */ }
  updateMemory() { /* never */ }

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
    if (SUPPRESSED_TOPICS.has(eventType)) return;   // I-5: never a live active-learning case
    const correlationId = this._correlationId;
    this._correlationId = null;
    try { return super.emitEvent(eventType, privateEventPayload(data, PAYMENTS_GREY_REVIEW_TYPE)); } finally { this._correlationId = correlationId; }
  }

  async writeBackKnowledge() { /* never: a review verdict must not feed the shared KB or vector store */ }

  /** Live fix (root cause 2): the LLM planner (base-agent.js plan) runs only the tools it picks, and PaymentRiskAgent's
   *  analyzeEvidence turns a signal into a risk factor only when the detector that carries it ran (63% of grey checkouts on
   *  the calibration seeds carry their signals only in check_stolen_card_velocity). The five detectors are deterministic and
   *  free (in-memory, over this review's context), so every review runs all of them: the LLM's own actions first, in its
   *  order and with its rationale (at most 5, leaving room for every detector), then any detector it left out; so at most
   *  10 actions (the base guardrail). Only the two no-op retrieval tools can be trimmed from a longer LLM plan. */
  async plan(analysis, context) {
    const p = await super.plan(analysis, context);
    const head = (Array.isArray(p?.actions) ? p.actions : []).slice(0, MAX_PLAN_ACTIONS - DETECTOR_TOOL_NAMES.length);
    const planned = new Set(head.map(a => a?.type));
    const missing = DETECTOR_TOOL_NAMES.filter(t => !planned.has(t)).map(t => ({ type: t, params: {}, rationale: DETECTOR_COVERAGE_RATIONALE }));
    return { ...p, actions: [...head, ...missing] };
  }

  /** One review: the agent's full reasoning loop over the identity-free input. */
  review(input) { return this.reason(input, { input, evaluationType: PAYMENTS_GREY_REVIEW_TYPE }); }
}

let instance = null;
export function getPaymentsGreyReviewAgent() {
  if (!instance) instance = new PaymentsGreyReviewAgent();
  return instance;
}
