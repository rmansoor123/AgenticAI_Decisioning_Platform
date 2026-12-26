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

/** What only the platform writes. The rules above, the policies and the review of a person rely on these, so a caller cannot send them with POST or PUT.
 *  `status` is set by a run and by PATCH /status. Statements of the seller (kycVerified, idVerification, _preQualified) are no part of it. */
const PLATFORM_ONLY = ['status', 'statusHistory', 'blockedBefore', 'onboardingRiskAssessment', 'policyViolations', 'honestAssessment', 'linkAssessment', 'reviewPriority', 'simulated', 'simulationRun', 'safety', 'riskTier', 'riskScore'];
export const fromCaller = (body) => Object.fromEntries(Object.entries(body ?? {}).filter(([key]) => !PLATFORM_ONLY.includes(key)));

const RUN_NAME = /^[\w.:-]{1,100}$/;
/** The marks of a made-up seller on the stored row, for the row that replaces it: only a stored `true` counts, and a run has a short plain name.
 *  Without them a second sign-up would make the seller a real one. They are for the row only, the agent does not get them. */
export function marksOf(row) {
  const { simulated, simulationRun } = row ?? {};
  return { ...(simulated === true && { simulated }), ...(typeof simulationRun === 'string' && RUN_NAME.test(simulationRun) && { simulationRun }) };
}

const historyOf = (row) => (Array.isArray(row?.statusHistory) ? row.statusHistory : []);
/** Whether a person activated the seller during the run. Only PATCH /status adds to the history: the last entry has to be new and not older than the run.
 *  `before`: the row as the run began, at `startedAt` (ms). */
function wasActivated(before, current, startedAt) {
  const last = historyOf(current).at(-1);
  return current?.status === 'ACTIVE' && last?.to === 'ACTIVE' && historyOf(current).length > historyOf(before).length && Date.parse(last.timestamp) >= startedAt;
}

/** `next`, the row after a run, with what happened during it: the history and the marks are kept, a block is remembered, and the activation by a person stands. */
export function afterRun(before, current, next, startedAt) {
  const kept = { ...next, ...marksOf(current), ...(historyOf(current).length > 0 && { statusHistory: current.statusHistory }) };
  if (!wasActivated(before, current, startedAt)) return wasBlocked(before) || wasBlocked(current) ? { ...kept, blockedBefore: true } : kept;
  const { blockedBefore: _lifted, ...rest } = kept;
  return { ...rest, status: 'ACTIVE' };
}

/** What the event of a run says: the decision, the status that was stored, and whether a person overruled the decision. */
export function toAnnounce(decision, status, reasoning) {
  if (status === STATUS_OF[decision.action]) return { decision: decision.action, status, reasoning };
  return { decision: decision.action, status, overruledBy: 'person', reasoning: `A person activated the seller during the run, so its ${decision.action} was not applied. ${reasoning ?? ''}`.trim() };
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
