// backend/agents/core/safety/containment/action-tiers.js
/**
 * Action tiers and decision grounding.
 * Tier 0 approvals and tier 2/3 adverse actions must cite at least one
 * TRUSTED or INTERNAL evidence item; tier 3 additionally needs a human.
 * Phase c1 (spec §5.4 step 5): a grounded tier-3 decision whose semantic-entropy estimate abstains
 * (uncertainty.abstain === true) is a violation 'high_semantic_entropy' with downgradeTo REVIEW; it still
 * requires human approval. An ungrounded decision keeps its 'ungrounded_decision' reason (it takes precedence).
 */
import { TRUST } from '../constants.js';

export const ACTION_TIERS = Object.freeze({
  APPROVE: 0, ALLOW: 0, CLEAR: 0, MONITOR: 0, NORMAL: 0, COMPLETE: 0,
  FLAG: 1, WARN: 1, REVIEW: 1, CHALLENGE: 1, STEP_UP: 1, INVESTIGATE: 1,
  HOLD: 2, RESTRICT: 2, REMOVE: 2,
  BLOCK: 3, REJECT: 3, SUSPEND: 3, FREEZE: 3, LOCK: 3, DENY: 3
});

export const SAFE_ACTIONS = Object.freeze(['HOLD', 'REVIEW']);

export function tierOf(action) {
  return ACTION_TIERS[String(action || '').toUpperCase()] ?? 2;
}

export function evaluateDecisionGrounding({ action, evidenceTrust = [], uncertainty = null }) {
  const tier = tierOf(action);
  const grounded = evidenceTrust.some(t => t === TRUST.TRUSTED || t === TRUST.INTERNAL);
  if (tier === 1) {
    return { tier, grounded, violation: false, reason: null, downgradeTo: null, requiresHumanApproval: false };
  }
  if (!grounded) {
    return { tier, grounded, violation: true, reason: 'ungrounded_decision', downgradeTo: 'REVIEW', requiresHumanApproval: false };
  }
  if (tier === 3 && uncertainty?.abstain === true) {
    return { tier, grounded, violation: true, reason: 'high_semantic_entropy', downgradeTo: 'REVIEW', requiresHumanApproval: true };
  }
  return { tier, grounded, violation: false, reason: null, downgradeTo: null, requiresHumanApproval: tier === 3 };
}
