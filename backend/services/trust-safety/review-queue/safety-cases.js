// backend/services/trust-safety/review-queue/safety-cases.js
/**
 * Trust & safety review cases (spec §9.3) in the shared `cases` table.
 * Content is PII-redacted before storage.
 */
import { randomBytes } from 'crypto';
import { hasNoFinding } from '../../../agents/core/safety/verdict-facts.js';
import { recheckMark } from './case-findings.js';
import { redactPII } from '../../../agents/core/safety/layers/rules-layer.js';

const CHECKPOINT_BY_KIND = {
  message: 'MESSAGE_REVIEW', agent_decision: 'SAFETY_APPROVAL', policy_demotion: 'POLICY_DEMOTION', other: 'SAFETY_REVIEW',
  // b2b async scan checkpoints (kind = scan checkpoint)
  listing: 'LISTING_SAFETY_REVIEW', image: 'IMAGE_SAFETY_REVIEW', document: 'DOCUMENT_SAFETY_REVIEW', review: 'REVIEW_SAFETY_REVIEW'
};
// An automatic enforcement change needs prompt human attention regardless of any verdict score.
const MIN_PRIORITY_BY_KIND = { policy_demotion: 'HIGH' };
const PRIORITY_ORDER = ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'];
const atLeast = (p, floor) => (floor && PRIORITY_ORDER.indexOf(floor) > PRIORITY_ORDER.indexOf(p) ? floor : p);

export function priorityFor(riskScore) {
  if (riskScore >= 80) return 'CRITICAL';
  if (riskScore >= 60) return 'HIGH';
  if (riskScore >= 40) return 'MEDIUM';
  return 'LOW';
}

export async function createSafetyReviewCase(getDb, { kind, verdict = null, sellerId = null, entityId, entityType, content = '', extra = {} }) {
  const checkpoint = CHECKPOINT_BY_KIND[kind];
  if (!checkpoint) throw new Error(`kind must be one of ${Object.keys(CHECKPOINT_BY_KIND).join(', ')}`);
  const top = Math.max(0, ...((verdict?.policyResults || []).map(r => Number(r.score) || 0)));
  const riskScore = Math.round(top * 100);
  const caseData = {
    caseId: `CASE-${randomBytes(4).toString('hex').toUpperCase()}`,
    type: 'trust_safety',
    checkpoint,
    priority: atLeast(priorityFor(riskScore), MIN_PRIORITY_BY_KIND[kind]),
    status: 'OPEN',
    sellerId,
    entityId,
    entityType,
    verdictId: verdict?.verdictId || null,
    triggeredPolicyId: verdict?.triggeredPolicyId || null,
    decision: 'REVIEW',
    riskScore,
    content: redactPII(String(content || '')).slice(0, 4000),
    reasoning: verdict?.triggeredPolicyId ? `Held for review by ${verdict.triggeredPolicyId}` : `Safety review (${kind})`,
    ...(hasNoFinding(verdict) ? { noFinding: true } : {}),
    ...extra,
    createdAt: new Date().toISOString()
  };
  await getDb().insert('cases', 'case_id', caseData.caseId, caseData);
  await recheckMark(getDb, caseData).catch(err => console.warn('[trust-safety] late finding not applied to a case:', err.message));
  return caseData;
}
