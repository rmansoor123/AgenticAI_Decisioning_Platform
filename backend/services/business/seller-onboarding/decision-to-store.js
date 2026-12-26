// backend/services/business/seller-onboarding/decision-to-store.js — what an agent run means for the stored seller.

export const STATUS_OF = Object.freeze({ APPROVE: 'ACTIVE', REVIEW: 'UNDER_REVIEW', REJECT: 'BLOCKED' });

/** The decision of the run. A missing or unknown action (a failed run, an invented word of the model) is a REVIEW: a person looks. */
export function decisionToStore(agentResult) {
  const decision = agentResult?.result?.decision;
  if (typeof decision?.action === 'string' && Object.hasOwn(STATUS_OF, decision.action)) return decision;
  return { action: 'REVIEW', confidence: 0.5 };
}

/** The reasoning was written for the first decision; when a later step changed it, that is said first. */
export function reasoningToStore(agentResult, decision) {
  const reasoning = agentResult?.result?.reasoning;
  if (!decision.originalAction) return reasoning;
  return `Decision changed from ${decision.originalAction} to ${decision.action} by ${decision.changedBy ?? 'a safety rule'}: ${decision.reason}\n\n${reasoning ?? ''}`.trim();
}
