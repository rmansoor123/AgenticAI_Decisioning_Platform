// backend/services/payments/disputes/views.js — admin views (plan P3 Task 11). Payments ids, codes, amounts, facts (already
// identity-free) and reviewer ids; never a buyer id, card token, fingerprint, last 4, BIN, address hash, device / IP key or
// the ATO victim's seller id (its kind only, with the ATO case reference; amendment A15). Every view is a whitelist: a field
// a stored row gains later never reaches a response by accident.
import { deadlineStatus } from '../../../agents/core/payment-risk/disputes.js';
import { checkPacket, citedFactIds, evidenceStrength, hasAgentFacts, agentEvidenceVerdict, approvedSentences } from '../../../agents/core/payment-risk/representment.js';
import { usdOf } from '../../../agents/core/payment-risk/actions.js';
import { EVIDENCE_WEIGHTS, phrasesFor } from './evidence-config.js';

export const disputeListView = (d, { nowMs, escalateDays }) => ({
  disputeId: d.disputeId, checkoutId: d.checkoutId, merchantId: d.merchantId ?? null, network: d.network, reasonCode: d.reasonCode, reasonCategory: d.reasonCategory,
  amount: d.amount, currency: d.currency, openedAt: d.openedAt, dueAt: d.dueAt, state: d.state,
  deadline: deadlineStatus({ state: d.state, nowMs, dueAt: d.dueAt, dayMs: d.dayMs, escalateDays }), escalated: Boolean(d.escalatedAt), caseId: d.caseId ?? null,
  outcome: d.outcome ? { state: d.outcome.state, decidedBy: d.outcome.decidedBy, at: d.outcome.at } : null,
  attention: d.attention ?? null, refused: d.refused ?? null, runId: d.runId ?? null, simulated: d.simulated === true
});

export const postingView = (p) => (p ? { status: p.status, amountUsd: usdOf(p.amountCents), code: p.code ?? null, entryId: p.entryId ?? null, at: p.at ?? null } : null);

export function disputeDetailView(d, ev, { nowMs, escalateDays, weights = EVIDENCE_WEIGHTS, phrases = null }) {
  const agent = hasAgentFacts(ev?.facts);
  return {
    ...disputeListView(d, { nowMs, escalateDays }),
    stateHistory: (d.stateHistory || []).map(h => ({ from: h.from, to: h.to, action: h.action, actor: h.actor, at: h.at })),
    escalatedAt: d.escalatedAt ?? null, reviewedAt: d.reviewedAt ?? null,
    submission: d.submission ? { reviewerId: d.submission.reviewerId ?? null, at: d.submission.at ?? null, packetVersion: d.submission.packetVersion ?? null, packetSource: d.submission.packetSource ?? null, approvedBy: d.submission.approvedBy ?? null, citedFactIds: [...(d.submission.citedFactIds || [])], strength: d.submission.strength ?? null, decisionDueAt: d.submission.decisionDueAt ?? null } : null,
    outcome: d.outcome ? { state: d.outcome.state, decidedBy: d.outcome.decidedBy, at: d.outcome.at, strength: d.outcome.strength ?? null, roll: d.outcome.roll ?? null, model: d.outcome.model ?? null, reviewerId: d.outcome.reviewerId ?? null, analystReason: d.outcome.analystReason ?? null } : null,
    label: d.label ?? null,
    postings: Object.fromEntries(['opened', 'won', 'lost', 'accepted'].map(k => [k, postingView(d.postings?.[k])])), lossId: d.lossId ?? null,
    evidence: ev ? {
      facts: (ev.facts || []).map(f => ({ id: f.id, kind: f.kind, value: f.value, available: f.available === true, ...(f.notConfirmedSince ? { notConfirmedSince: f.notConfirmedSince } : {}), ...(agent ? { sentences: approvedSentences(f, phrases ?? phrasesFor(ev.facts)) } : {}) })), manualStrength: ev.manualStrength ?? null,
      packet: { version: ev.packet.version, source: ev.packet.source, sections: ev.packet.sections, approvedBy: ev.packet.approvedBy ?? null, approvedAt: ev.packet.approvedAt ?? null, editedBy: ev.packet.editedBy ?? null, updatedAt: ev.packet.updatedAt ?? null },
      // The same check the service applies to an approval / submission (ruling 6, with the value-phrase table).
      packetCheck: checkPacket({ sections: ev.packet.sections }, ev.facts || [], { phrases: phrases ?? phrasesFor(ev.facts) }).codes,
      packetStrength: evidenceStrength({ facts: ev.facts || [], citedIds: citedFactIds(ev.packet), category: d.reasonCategory, weights }),
      draft: { status: ev.draft?.status ?? null, reason: ev.draft?.reason ?? null, codes: [...(ev.draft?.codes || [])], output: ev.draft?.output ?? null, version: ev.draft?.version ?? null, applied: ev.draft?.applied === true, notAppliedReason: ev.draft?.notAppliedReason ?? null, costUsd: ev.draft?.costUsd ?? null, at: ev.draft?.at ?? null },
      reviews: (ev.reviews || []).map(r => ({ reviewerId: r.reviewerId, action: r.action, packetVersion: r.packetVersion, at: r.at, ...(r.changed ? { changed: r.changed } : {}) })),
      // The verdict is about the stored facts, as of agentVerdictAsOf; submit asks again. agentEvidence 'unavailable': the agent
      // facts could not be read, which is not "there is no agent evidence". `adverseSeen`: found by a refused submit;
      // reassemble. `sentences`: the only claims a packet may make (U21).
      ...(agent ? { agentVerdict: agentEvidenceVerdict(ev.facts), agentVerdictAsOf: ev.assembledAt ?? null, agentEvidence: ev.agentEvidence ?? null, ...(ev.adverseSeen ? { adverseSeen: ev.adverseSeen.map(f => ({ kind: f.kind, value: f.value, at: f.at })) } : {}) } : {})
    } : null
  };
}

/** A15: the ATO mirror keeps the victim's subjectId in pay_losses; the view carries its kind only. */
export const lossView = (l) => ({
  lossId: l.lossId, source: l.source, basis: l.basis, amountUsd: usdOf(l.amountCents), currency: l.currency ?? 'USD', ts: l.ts,
  checkoutId: l.checkoutId ?? null, disputeId: l.disputeId ?? null, merchantId: l.merchantId ?? null, analystReason: l.analystReason ?? null, reviewerId: l.reviewerId ?? null,
  attribution: { reasonCategory: l.attribution?.reasonCategory ?? null, band: l.attribution?.band ?? null, topFactor: l.attribution?.topFactor ?? null, carrier: l.attribution?.carrier ?? null },
  postingStatus: l.posting?.status ?? null, journalEntryIds: [...(l.journalEntryIds || [])], caseRef: l.caseRef ?? null, subjectKind: l.subjectKind ?? null,
  attention: l.attention ?? null, runId: l.runId ?? null, simulated: l.simulated === true
});
