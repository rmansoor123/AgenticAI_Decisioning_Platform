// backend/services/business/seller-onboarding/decision-to-store.js — what an agent run means for the stored seller.

import { changeDecision } from '../../../agents/core/decision-shape.js';
import { BLOCKED_BEFORE, EARLIER_BLOCK } from '../../../agents/specialized/onboarding-checks.js';

export const STATUS_OF = Object.freeze({ APPROVE: 'ACTIVE', REVIEW: 'UNDER_REVIEW', REJECT: 'BLOCKED' });

/** Whether the stored row says BLOCKED or did so before a new evaluation overwrote it (`blockedBefore`, written by the platform only). */
export const wasBlocked = (row) => row?.status === 'BLOCKED' || row?.blockedBefore === true;

/** `next` for a row that replaces `current`: the earlier block stays known, until a person activates the seller (`lifted`). */
export function rememberBlock(current, next, { lifted = false } = {}) {
  const { blockedBefore: _sent, ...rest } = next;
  return wasBlocked(current) && !lifted ? { ...rest, blockedBefore: true } : rest;
}

const historyOf = (row) => (Array.isArray(row?.statusHistory) ? row.statusHistory : []);
/** Whether a person activated the seller during the run: only PATCH /status adds to the history. `before`: the row as the run began. */
const wasActivated = (before, current) => current?.status === 'ACTIVE' && historyOf(current).length > historyOf(before).length && historyOf(current).at(-1)?.to === 'ACTIVE';

/** `next`, the row after a run, with what happened during it: a block is remembered, and the activation by a person stands. */
export function afterRun(before, current, next) {
  if (!wasActivated(before, current)) return wasBlocked(before) || wasBlocked(current) ? { ...next, blockedBefore: true } : next;
  const { blockedBefore: _lifted, ...rest } = next;
  return { ...rest, status: 'ACTIVE', statusHistory: current.statusHistory };
}

/** The decision of the run. A missing or unknown action (a failed run, an invented word of the model) is a REVIEW: a person looks.
 *  `blocked`: the seller was blocked before or during the run, so it is not approved. The agent holds the first case itself. */
export function decisionToStore(agentResult, { blocked = false } = {}) {
  const decision = agentResult?.result?.decision;
  if (typeof decision?.action !== 'string' || !Object.hasOwn(STATUS_OF, decision.action)) return { action: 'REVIEW', confidence: 0.5 };
  return blocked && decision.action === 'APPROVE' ? changeDecision(decision, 'REVIEW', EARLIER_BLOCK) : decision;
}

export function factorsToStore(agentResult, { blocked = false } = {}) {
  const factors = agentResult?.result?.riskFactors || [];
  return blocked && !factors.some(f => f.factor === BLOCKED_BEFORE.factor) ? [...factors, { ...BLOCKED_BEFORE }] : factors;
}

/** The policies that turned the decision into a REVIEW, or nothing. */
export function policiesToStore(agentResult) {
  const { policyOverride, policyViolations } = agentResult?.result ?? {};
  return policyOverride && policyViolations?.length > 0 ? { policyViolations: policyViolations.map(({ policyId, message }) => ({ policyId, message })) } : {};
}

/** The reasoning was written for the first decision; when a later step changed it, that is said first. */
export function reasoningToStore(agentResult, decision) {
  const reasoning = agentResult?.result?.reasoning;
  if (!decision.originalAction) return reasoning;
  return `Decision changed from ${decision.originalAction} to ${decision.action} by ${decision.changedBy ?? 'a safety rule'}: ${decision.reason}\n\n${reasoning ?? ''}`.trim();
}
