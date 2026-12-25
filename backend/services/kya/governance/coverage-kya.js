// backend/services/kya/governance/coverage-kya.js — KYA policies and controls mapped to the framework catalogue (plan K4 Task 6).
// Tuple: [frameworkKey, itemId, 'covers' | 'partial', note]. Everything is `partial`: the policies are in shadow, and the controls
// cover the agent purchase path only.
const A = 'owasp_agentic', M = 'mitre_atlas', R = 'nist_ai_rmf', E = 'eu_ai_act';
const map = (kind, id, items) => ({ subject: { kind, id }, items: items.map(([framework, item, note]) => [framework, item, 'partial', note]) });

export const KYA_CONTROLS = Object.freeze([
  { controlId: 'CTL-KYA-SIGNATURE-FLOOR', name: 'Signed agent requests: signature, nonce and key are checked before anything else is read', module: 'agents/core/agent-identity/verify-request.js' },
  { controlId: 'CTL-KYA-MANDATE-RESERVATION', name: 'Mandate limits are reserved in one database transaction before a payment is handed over', module: 'services/kya/mandates.js' },
  { controlId: 'CTL-KYA-RESERVE-GUARD', name: 'An operator reserve cannot be drawn below zero by a recovery', module: 'services/kya/liability/reserve-ledger.js' },
  { controlId: 'CTL-KYA-TWO-PEOPLE', name: 'A recovery needs another reviewer than the confirmation; an override needs two reviewers', module: 'services/kya/liability/service.js' },
  { controlId: 'CTL-KYA-LABEL-WALL', name: 'The simulator\'s truth is never visible to checks, evidence or liability rules (label wall test)', module: 'services/kya/simulator/ground-truth-store.js' }
]);

export const KYA_COVERAGE = Object.freeze([
  map('policy', 'TS-KYA-REFUSE', [[A, 'T9', 'would refuse requests whose agent identity or mandate is not valid'], [A, 'T3', 'would refuse purchases outside the signed mandate']]),
  map('policy', 'TS-KYA-STEPUP', [[M, 'AML.M0029', 'would ask the account holder before an unusual agent purchase'], [A, 'T6', 'an extra question where a page may have steered the agent']]),
  map('policy', 'TS-KYA-REVIEW', [[A, 'T6', 'flags signs of manipulation for a person; the check misses most of it'], [M, 'AML.T0051.001', 'signs of injected page text go to review']]),
  map('policy', 'TS-KYA-RESTRICT', [[A, 'T13', 'recommends restricting an agent or operator; a person decides'], [R, 'MANAGE 2.4', 'an agent, key or operator can be restricted or revoked']]),
  map('policy', 'TS-KYA-MODEL', [[R, 'MEASURE 2.5', 'evaluated on simulated held-out traffic only'], [R, 'MANAGE 2.4', 'shadow until a person promotes it; the kill switch forces shadow']]),
  map('control', 'CTL-KYA-SIGNATURE-FLOOR', [[A, 'T9', 'every request is tied to a registered agent key'], [A, 'T16', 'signed fields, body digest and one-time nonces against changed or repeated messages']]),
  map('control', 'CTL-KYA-MANDATE-RESERVATION', [[M, 'AML.M0037', 'an agent cannot spend over what the account holder signed, if refusals are enforced'], [M, 'AML.T0048.000', 'limits the money one mandate can cost']]),
  map('control', 'CTL-KYA-RESERVE-GUARD', [[M, 'AML.T0048.000', 'operator deposits cover recoveries and are not overdrawn by them']]),
  map('control', 'CTL-KYA-TWO-PEOPLE', [[E, 'Art. 14', 'people decide who carries a loss; the rules only suggest'], [R, 'MAP 3.5', 'who confirmed, overrode, recovered and reversed is stored'], [A, 'T8', 'every decision about money names a reviewer']]),
  map('control', 'CTL-KYA-LABEL-WALL', [[R, 'MEASURE 2.5', 'evaluation labels never reach the checks that are evaluated']])
]);

export const KYA_NOTES = Object.freeze([
  'Every TS-KYA policy is in shadow unless a person promoted it: coverage describes what a policy could do, not what is enforced.',
  'Who carries the loss of a disputed agent purchase is suggested, not decided: a person confirms, and a second one where the review rule asks for it.',
  'KYA fairness counts by operator. Refuse, step-up and review include actions that a policy in shadow would have taken; operator liability counts cases that a person confirmed, and a confirmation after the audit ran is not in that week.',
  'Simulated agents, operators and purchases only.'
]);
