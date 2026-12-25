// Liability cases as GET /api/kya/liability/:id answers them, for the tests of the page.
import { LIABILITY_RULES } from '../../../../agents/core/agent-identity/liability.js';
import { AGENT_FACTS, LIABILITY_LIMITS } from '../../liability/views.js';
import { liabilityEvaluation } from '../../liability/evaluation-report.js';

export const EVALUATION = liabilityEvaluation();
export const note = (code) => ({ code, text: LIABILITY_RULES.notes[code] });
const rule = (name) => LIABILITY_RULES.rules.find(r => r.rule === name);
export const PROPOSALS = {
  /** As kya-liability-v3 made it: no rule names the account holder since (U34), but such cases are stored. */
  principal: { version: 'kya-liability-v3', party: 'principal', rule: 'authorised_purchase', codes: ['no_manipulation_trace_found'], limits: [note('no_manipulation_trace_found')] },
  operator: { party: 'operator', rule: 'outside_mandate', codes: ['over_per_purchase_cap', 'platform_accepted_invalid'], limits: [note('platform_accepted_invalid')] },
  platform: { party: 'platform', rule: 'accepted_invalid', codes: ['credential_revoked'], limits: [note('platform_by_policy_choice')] },
  noFault: { party: null, rule: 'authorised_purchase', codes: ['no_manipulation_trace_found'], limits: [note('no_manipulation_trace_found')] },
  nobody: { party: null, rule: 'evidence_missing', codes: [], limits: [] }
};
export function aCase(who = 'operator', over = {}) {
  const p = PROPOSALS[who];
  return {
    liabilityId: 'KLB-AAAAAAAAAAAAAAAA', disputeId: 'PDS-aaaaaaaaaaaaaaaaaaaa', checkoutId: 'CHK-1', operatorId: 'KOP-AAAAAAAAAAAAAAAA', agentId: 'KAG-A', status: 'proposed', version: 3,
    proposed: { party: p.party, rule: p.rule }, confirmedParty: null, recoveryStatus: null, reopened: false, attention: null, attentionCodes: [], createdAt: '2026-12-24T12:00:00.000Z', updatedAt: null, simulated: true,
    proposal: { version: LIABILITY_RULES.version, text: rule(p.rule).text, facts: [{ fact: 'evidence', value: 'found' }], unknown: [], at: '2026-12-24T12:00:00.000Z', ...p }, evidence: 'same', pendingApproval: null, confirmed: null, recovery: null, debitPosted: false,
    dispute: { state: 'lost', reasonCategory: 'fraud', settled: true, attention: null, amountCents: 4999, currency: 'USD', loss: { amountCents: 4999, posted: true } }, reserve: { balanceCents: 10000 },
    agentFacts: AGENT_FACTS.map(kind => ({ kind, value: null })), twoReviewersFor: ['principal'], history: [{ action: 'proposed', by: 'system', at: '2026-12-24T12:00:00.000Z' }], limits: [...LIABILITY_LIMITS], ...over
  };
}
export const confirmed = (party = 'operator', over = {}) => aCase('operator', { status: 'confirmed', confirmedParty: party, confirmed: { party, override: party !== 'operator', reviewerId: 'ana', firstReviewerId: null, reasonCode: 'evidence_reviewed', at: '2026-12-24T13:00:00.000Z' }, ...over });
export const recovered = (over = {}) => confirmed('operator', { status: 'recovered', debitPosted: true, recovery: { seq: 1, status: 'posted', operatorId: 'KOP-AAAAAAAAAAAAAAAA', amountCents: 4999, reviewerId: 'ben', completedBy: 'ben', at: '2026-12-24T14:00:00.000Z', entryIds: ['a', 'b'], reversal: null, earlier: [] }, ...over });
/** A recovery that was started and is not finished. */
export const started = (over = {}) => confirmed('operator', { recoveryStatus: 'pending', recovery: { ...recovered().recovery, status: 'pending', completedBy: null, entryIds: [] }, ...over });
