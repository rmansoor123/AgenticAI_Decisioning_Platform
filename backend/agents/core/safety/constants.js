// backend/agents/core/safety/constants.js
/**
 * Shared constants and pure helpers for the safety engine.
 * Domain-agnostic: this package never imports from services/.
 */

export const ACTIONS = Object.freeze(['allow', 'flag', 'escalate', 'block']);
export const LIFECYCLE = Object.freeze(['draft', 'shadow', 'flag', 'escalate', 'block', 'retired']);
export const ENFORCING_MODES = Object.freeze(['shadow', 'flag', 'escalate', 'block']);

export const TRUST = Object.freeze({ TRUSTED: 'TRUSTED', INTERNAL: 'INTERNAL', UNTRUSTED: 'UNTRUSTED' });
export const TRUST_RANK = Object.freeze({ UNTRUSTED: 0, INTERNAL: 1, TRUSTED: 2 });

export const AGENT_CHECKPOINTS = Object.freeze([
  'agent_input', 'tool_result', 'llm_output', 'final_decision',
  'agent_message', 'memory_write', 'retrieval'
]);
export const MARKETPLACE_CHECKPOINTS = Object.freeze(['message', 'listing', 'image', 'document', 'review']);

export const KNOWN_LAYERS = Object.freeze([
  'rules', 'classifier', 'moderation', 'similarity', 'whitebox', 'llama_guard', 'llm_judge', 'grounding'
]);

/** Thrown by a layer that deliberately did not run (budget exhausted, input out of scope).
 *  The cascade records it as degraded but does not count it as a breaker failure. */
export class LayerSkippedError extends Error {
  constructor(layer, reason) {
    super(`${layer} skipped: ${reason}`);
    this.name = 'LayerSkippedError';
    this.layer = layer;
    this.reason = reason;
  }
}

/** Selects a checkpoint partition of a budget / rate limiter when the resource is partitioned (PartitionedSafetyBudget, PartitionedRateLimiter); otherwise the resource itself. */
export function partitionFor(resource, checkpoint) {
  return resource && typeof resource.forCheckpoint === 'function' ? resource.forCheckpoint(checkpoint) : resource;
}

/** Marketplace checkpoints scanned asynchronously by the scan worker (spec §9.2): the whole cascade runs inline. */
export const SCAN_CHECKPOINTS = Object.freeze(['listing', 'image', 'document', 'review']);
export const MEDIA_CONTENT_TYPES = Object.freeze(['image', 'document']);
/** Checkpoints whose content is private between participants (verdict previews are withheld from broadcast streams). */
export const PRIVATE_CONTENT_CHECKPOINTS = Object.freeze(['message', 'image', 'document']);
/** Verdicts persisted even when allowed (Content Moderation lists every scan). */
export const ALWAYS_PERSIST_CHECKPOINTS = SCAN_CHECKPOINTS;

export const SEVERITY_RANK = Object.freeze({ low: 0, medium: 1, high: 2, critical: 3 });
export const DEFAULT_THRESHOLDS = Object.freeze({ flag: 0.5, escalate: 0.7, block: 0.9 });
// minInDomainSamples (user decision 2026-12-06): promotion needs at least 20
// labelled in-domain samples (handwritten golden cases; production reviews from b2).
// minProductionPositives: labelled production positives (tp + fp) needed before production
// precision counts — the same floor auto-demotion uses, so a demoted policy cannot be
// re-promoted on the evidence that demoted it.
export const DEFAULT_PROMOTION_GATES = Object.freeze({ minSamples: 50, minPrecision: 0.9, minRecall: 0.7, minInDomainSamples: 20, minProductionPositives: 20 });

export const DEFAULT_BUDGETS_MS = Object.freeze({
  message: 1500,
  agent_input: 2000,
  final_decision: 2000,
  tool_result: 1000,
  llm_output: 1000,
  agent_message: 1000,
  memory_write: 1000,
  retrieval: 1000,
  // Scans run in a background worker, so the whole cascade runs inline.
  listing: 60000,
  image: 60000,
  document: 60000,
  review: 60000
});

/** Floor of a policy's uncertainty band [flag - 0.2, block): the cascade's expensive-layer gate and the
 *  classifier's certain-negative guard share it. */
export function bandFloor(thresholds = DEFAULT_THRESHOLDS) {
  return Math.max(0, (thresholds?.flag ?? DEFAULT_THRESHOLDS.flag) - 0.2);
}

export function actionRank(action) {
  return ACTIONS.indexOf(action);
}

export function scoreToAction(score, thresholds = DEFAULT_THRESHOLDS) {
  if (score >= thresholds.block) return 'block';
  if (score >= thresholds.escalate) return 'escalate';
  if (score >= thresholds.flag) return 'flag';
  return 'allow';
}

/** The mode is the ceiling on enforcement; shadow (and draft/retired) never enforce. */
export function capByMode(action, mode) {
  if (mode === 'shadow' || !ENFORCING_MODES.includes(mode)) return 'allow';
  return actionRank(action) <= actionRank(mode) ? action : mode;
}

export function mostSevere(actions) {
  let best = 'allow';
  for (const action of actions) {
    if (actionRank(action) > actionRank(best)) best = action;
  }
  return best;
}

export function toText(content, maxChars = 20000) {
  if (content === null || content === undefined) return '';
  const text = typeof content === 'string' ? content : JSON.stringify(content);
  return text.length > maxChars ? text.slice(0, maxChars) : text;
}

/** Head + tail window: keeps the start and end of long text so padding placed
 *  before a payload cannot push it out of a capped scan. */
export function headTail(text, max) {
  const s = String(text);
  if (s.length <= max) return s;
  const half = Math.floor(max / 2);
  return `${s.slice(0, half)}\n${s.slice(-half)}`;
}
