// backend/services/ato/recovery/views.js — admin views of recovery cases (ids, steps, counts, codes; no identity values;
// device ids shortened like the timeline).
import { maskChangeValue, maskEmail } from '../mask.js';
const short = (id) => (id ? String(id).slice(0, 12) : null);
const payoutCounts = (payouts = []) => {
  const out = { held: 0, settled: 0, pending: 0, blocked: 0, settledUsd: 0 };
  for (const p of payouts) { out[p.status] = (out[p.status] || 0) + 1; if (p.status === 'settled') out.settledUsd += p.amount || 0; }
  out.settledUsd = Math.round(out.settledUsd * 100) / 100;
  return out;
};
export const recoveryListView = (c) => ({
  caseId: c.caseId, status: c.status, priority: c.priority, sellerId: c.sellerId, step: c.recovery?.step ?? null, outcome: c.recovery?.outcome ?? null,
  firstReviewer: c.firstReviewer ?? null, createdAt: c.createdAt, updatedAt: c.updatedAt ?? null, fundsLost: Boolean(c.recovery?.fundsLost), simulated: c.simulated === true
});
export function recoveryCaseView(c) {
  const r = c.recovery || {};
  return {
    ...recoveryListView(c),
    reviewers: Array.isArray(c.reviewers) ? [...c.reviewers] : [], resolvedAt: c.resolvedAt ?? null, sourceCaseId: c.sourceCaseId ?? null, sourceAppealId: c.sourceAppealId ?? null,
    windowStart: r.windowStart ?? null, windowEnd: r.windowEnd ?? null, priorState: r.priorState ?? null, configVersion: r.configVersion ?? null,
    freeze: r.freeze ? { at: r.freeze.at, revoked: r.freeze.revoked, holdsBound: r.freeze.holdsBound, holdsCreated: r.freeze.holdsCreated, payouts: payoutCounts(r.freeze.payouts) } : null,
    reverify: r.reverify ? { attempts: r.reverify.attempts ?? 0, outcome: r.reverify.outcome ?? null, method: r.reverify.method ?? null, reason: r.reverify.reason ?? null, confirmedDevices: (r.reverify.confirmedDeviceIds || []).map(short) } : null,
    reset: r.reset ?? null,
    rollback: r.rollback ? { at: r.rollback.at, entryIds: [...r.rollback.entryIds], compensationIds: [...r.rollback.compensationIds], fields: [...r.rollback.fields], bank: r.rollback.bank === true } : null,
    release: r.release ?? null, unlock: r.unlock ?? null, close: r.close ?? null,
    fundsLost: r.fundsLost ? { amountUsd: r.fundsLost.amountUsd, journalEntryIds: [...r.fundsLost.journalEntryIds], payouts: r.fundsLost.payoutEventIds.length, riskEventId: r.fundsLost.riskEventId } : null,
    labels: r.labels ?? null,
    history: (r.history || []).map(h => ({ action: h.action, from: h.from, to: h.to, at: h.at, reviewer: h.reviewer, secondReviewer: h.secondReviewer === true, codes: [...(h.codes || [])] }))
  };
}

/** Rollback picker (spec §8): entries grouped by session (oldest group first), values masked; bank entries carry the
 *  funds at risk as counts and a sum (no payout ids). */
export function candidateGroupsView(candidates) {
  const groups = new Map();
  for (const { entry, compensation, funds } of candidates) {
    const key = entry.sessionId ?? 'none';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({
      entryId: entry.entryId, field: entry.field, ts: entry.ts, actor: entry.actor,
      before: maskChangeValue(entry.field, entry.before), after: maskChangeValue(entry.field, entry.after),
      compensated: Boolean(compensation), compensationId: compensation?.entryId ?? null,
      funds: funds ? { settledUsd: funds.settledUsd, settledCount: funds.settledCount, heldCount: funds.heldCount } : null
    });
  }
  return [...groups.entries()]
    .map(([sessionId, entries]) => ({ sessionId, entries: entries.sort((a, b) => a.ts.localeCompare(b.ts)) }))
    .sort((a, b) => a.entries[0].ts.localeCompare(b.entries[0].ts));
}

/** The notification log (admin): masked recipient, kind, status, attempts, codes and ids. Never the body. */
export const notificationView = (n) => ({
  notificationId: n.notificationId, kind: n.kind, recipient: maskEmail(n.recipient), recipientRole: n.recipientRole ?? null, status: n.status,
  attempts: n.attempts ?? 0, lastErrorCode: n.lastErrorCode ?? null, subject: n.subject ?? null, templateVersion: n.templateVersion ?? null,
  caseId: n.caseId ?? null, createdAt: n.createdAt, sentAt: n.sentAt ?? null
});
