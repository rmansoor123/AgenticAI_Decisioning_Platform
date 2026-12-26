// backend/services/trust-safety/review-queue/approval-cases.js
/**
 * Turns safety:approval:required events into trust_safety cases in the
 * existing case queue (same record shape as POST /api/cases).
 */
import { randomUUID } from 'crypto';

function priorityFor(riskScore) {
  return riskScore >= 80 ? 'CRITICAL' : riskScore >= 60 ? 'HIGH' : riskScore >= 40 ? 'MEDIUM' : 'LOW';
}

export function registerApprovalCaseSubscriber({ eventBus, getDb }) {
  eventBus.subscribe('safety:approval:required', async (payload) => {
    const event = payload?.data ?? payload;
    const caseId = 'CASE-' + randomUUID().substring(0, 8).toUpperCase();
    const caseData = {
      caseId,
      type: 'trust_safety',
      checkpoint: 'SAFETY_APPROVAL',
      priority: priorityFor(event.riskScore || 0),
      status: 'OPEN',
      sellerId: event.sellerId || null,
      entityId: event.entityId || null,
      entityType: event.entityType || null,
      decision: event.enforcedAction || 'REVIEW',
      proposedAction: event.proposedAction,
      riskScore: event.riskScore || 0,
      reasoning: event.reasoning || null,
      agentId: event.agentId,
      verdictId: event.verdictId || null,
      reason: event.reason,
      ...(event.noFinding === true ? { noFinding: true } : {}),
      createdAt: new Date().toISOString()
    };
    try {
      await getDb().insert('cases', 'case_id', caseId, caseData);
    } catch (err) {
      console.error('[trust-safety] failed to create approval case:', err.message);
    }
  });
}
