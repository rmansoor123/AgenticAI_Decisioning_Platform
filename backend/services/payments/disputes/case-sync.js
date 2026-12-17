// backend/services/payments/disputes/case-sync.js — one case-queue row per dispute (spec §7 "Dispute cases appear in the
// existing case queue"; plan P3 ruling 12). Written directly to `cases` (never POST /api/cases, which starts the paid
// AlertTriageAgent), id CASE-PAY-<12 letters> (a pure function of the dispute: idempotent), sellerId null (the merchant is
// a seller; the case must not count as the merchant's own case or pull its profile into the case view). Updates re-read the
// row right before writing and keep notes / assignee (ATO-3 F-m6 pattern); the case-queue routes gate the type.
import { rowData } from '../../../agents/core/account-security/fields.js';
import { isTerminal } from '../../../agents/core/payment-risk/disputes.js';
import { DISPUTE_CASE_TYPE, DISPUTE_CASE_CHECKPOINT } from '../constants.js';
import { disputeCaseIdFor } from './ids.js';

export const RESOLUTION_OF = Object.freeze({ won: 'DISPUTE_WON', lost: 'DISPUTE_LOST', accepted: 'DISPUTE_ACCEPTED' });

export function caseFieldsFor(d) {
  const terminal = isTerminal(d.state);
  // Review fix I1: a terminal dispute whose terminal posting is not `posted` (refused / imbalanced: SUSPENSE not cleared)
  // keeps its case open at CRITICAL with the attention code until an analyst acts.
  const unsettled = terminal && d.postings?.[d.state]?.status !== 'posted';
  const resolved = terminal && !unsettled;
  const status = resolved ? 'RESOLVED' : unsettled ? 'OPEN' : (d.state === 'submitted' || d.reviewedAt) ? 'IN_REVIEW' : 'OPEN';
  return {
    type: DISPUTE_CASE_TYPE, checkpoint: DISPUTE_CASE_CHECKPOINT, priority: d.escalatedAt || unsettled ? 'CRITICAL' : 'HIGH', status,
    sellerId: null, entityId: d.disputeId, entityType: DISPUTE_CASE_TYPE, disputeId: d.disputeId, checkoutId: d.checkoutId, merchantId: d.merchantId ?? null,
    reasonCategory: d.reasonCategory, amount: d.amount, dueAt: d.dueAt, decision: null, riskScore: 0, reasoning: null, agentId: null,
    resolution: resolved ? RESOLUTION_OF[d.state] : null, attention: d.attention ?? null, attentionCodes: Array.isArray(d.attentionCodes) ? d.attentionCodes : [], runId: d.runId ?? null, simulated: d.simulated === true
  };
}

export async function syncCase({ getDb, dispute, now }) {
  const caseId = dispute.caseId ?? disputeCaseIdFor(dispute.disputeId);
  const db = getDb();
  const fields = caseFieldsFor(dispute);
  const resolved = fields.status === 'RESOLVED';
  const cur = rowData(await db.getById('cases', 'case_id', caseId));
  if (!cur) {
    await db.insert('cases', 'case_id', caseId, { caseId, ...fields, createdAt: now, updatedAt: now, resolvedAt: resolved ? now : null });
    return { caseId, resolved };
  }
  const same = Object.entries(fields).every(([k, v]) => JSON.stringify(cur[k] ?? null) === JSON.stringify(v ?? null));
  if (same) return { caseId, resolved };
  const fresh = rowData(await db.getById('cases', 'case_id', caseId)) ?? cur;
  await db.update('cases', 'case_id', caseId, { ...fresh, ...fields, updatedAt: now, resolvedAt: resolved ? (fresh.resolvedAt ?? now) : null });
  return { caseId, resolved };
}
