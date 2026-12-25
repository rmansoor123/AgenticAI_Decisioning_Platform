// src/components/trust-safety/governance/fairnessView.js — what the fairness card shows for each scope: its dimensions, its rates and what
// one check is. Pure (tested from the backend suite).
export const DIM_LABEL = Object.freeze({
  language: 'Language', country: 'Country', account_age: 'Account age at check time', card_type: 'Card type',
  agent_purpose: 'Registered purpose of the agent', operator_age: 'Age of the operator at check time', operator_country: 'Country of the operator'
})
/** Offered while no audit says which it has. */
export const DEFAULT_DIMENSIONS = Object.freeze(['language', 'country', 'account_age', 'card_type'])
const RATE_LABEL = Object.freeze({
  flag: 'Flag', escalate: 'Escalate', block: 'Block', actioned: 'Actioned', three_ds: '3-D Secure', decline: 'Decline', step_up: 'Step-up', lock: 'Lock account',
  refuse: 'Refuse', review: 'Review', operator_liability: 'Operator carries the loss'
})
const DEFAULT_RATES = ['flag', 'escalate', 'block', 'actioned']
/** [rate, label] of the audit's own rates. */
export function fairnessRates(latest) {
  const own = latest?.config?.rates
  return (Array.isArray(own) && own.length ? own.map(String) : DEFAULT_RATES).map(r => [r, Object.hasOwn(RATE_LABEL, r) ? RATE_LABEL[r] : r.replaceAll('_', ' ')])
}
/** The rates whose ratio to the reference group gets a column. */
export const ratioRates = (latest) => fairnessRates(latest).filter(([r]) => !['flag', 'escalate'].includes(r))
const INTRO = Object.freeze({
  marketplace: 'Seller-attributed checks (scans and seller messages; agent checkpoints carry no seller).',
  ato: 'One check per scored account event for which a step-up can be asked, counted by seller.',
  payments: 'One check per checkout, counted by buyer.',
  kya: 'One check per agent checkout that KYA verified, counted by operator. Under "would-be", refuse, step-up and review include what a policy in shadow would have done. "Operator carries the loss" counts only cases that were confirmed by a person; what the rules suggest is not counted.'
})
export const fairnessIntro = (scope) => (Object.hasOwn(INTRO, scope ?? '') ? INTRO[scope] : 'What one check is depends on the scope.')
export const SCOPE_LABEL = Object.freeze({ marketplace: 'Marketplace', ato: 'Account takeover', payments: 'Payments', kya: 'Agents (KYA)' })
