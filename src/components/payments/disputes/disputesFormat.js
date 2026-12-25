// src/components/payments/disputes/disputesFormat.js — pure helpers for the Disputes and Losses pages (tested from the backend suite).
import { fmtTime } from '../../ato/atoFormat.js'

export const STATE_CLASS = {
  received: 'bg-gray-700/60 text-gray-300', opened: 'bg-sky-500/15 text-sky-300', evidence_due: 'bg-amber-500/15 text-amber-300',
  submitted: 'bg-indigo-500/20 text-indigo-200', won: 'bg-emerald-500/15 text-emerald-300', lost: 'bg-red-500/15 text-red-300', accepted: 'bg-fuchsia-500/20 text-fuchsia-200'
}
export const STATE_LABELS = { received: 'received', opened: 'opened', evidence_due: 'evidence due', submitted: 'submitted', won: 'won', lost: 'lost', accepted: 'accepted' }
export const DEADLINE_CLASS = { ok: 'text-gray-400', near: 'text-amber-300', missed: 'text-red-300', none: 'text-gray-500', invalid: 'text-red-300' }
export const DECIDED_BY_LABELS = { simulated_issuer: 'simulated issuer', deadline_missed: 'deadline missed', analyst_accepted: 'accepted by an analyst' }
export const SOURCE_LABELS = { chargeback_lost: 'Chargeback lost', chargeback_accepted: 'Chargeback accepted', write_off: 'Write-off', refund: 'Refund', ato_funds_lost: 'ATO funds lost' }
export const BASIS_LABELS = { simulated_issuer: 'Simulated issuer decision', deadline_missed: 'Deadline missed', analyst: 'Analyst', ato_recovery: 'ATO recovery' }
export const ACCEPT_REASON_LABELS = { not_worth_contesting: 'Not worth contesting', confirmed_fraud: 'Confirmed fraud', evidence_insufficient: 'Evidence insufficient' }
export const LOSS_REASON_LABELS = { confirmed_fraud: 'Confirmed fraud', unrecoverable: 'Unrecoverable', goodwill: 'Goodwill' }
export const DRAFT_STATUS_TEXT = { not_requested: 'not requested', queued: 'queued', pending: 'drafting', passed: 'passed the cited-field check', rejected: 'rejected by the cited-field check', failed: 'failed (manual packet stands)', timeout: 'timed out (manual packet stands)', skipped: 'skipped (manual packet stands)' }
export const DISCLOSURE_TEXT = {
  simulated_runs: 'All disputes and losses here come from simulated runs.',
  issuer_decisions_simulated: 'Won / lost outcomes are decided by a simulated issuer (evidence strength plus a seeded random factor), not by a card network.',
  ato_funds_lost_mirrored_read_only: 'ATO funds lost are mirrored read-only from ATO account recovery.',
  attribution_observable_only: 'Attribution uses what was observable at checkout (reason, band, top factor, liability), never simulator truth.'
}

export const query = (params) => {
  const q = Object.entries(params).filter(([, v]) => v !== null && v !== undefined && v !== '' && v !== 'all').map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
  return q.length ? `?${q.join('&')}` : ''
}
export function deadlineText({ deadline, dueAt }) {
  if (!deadline || deadline === 'none' || typeof dueAt !== 'string') return '—'
  return `deadline ${deadline} · due ${dueAt.slice(0, 16).replace('T', ' ')} UTC`
}
export const parseCites = (text) => [...new Set(String(text ?? '').split(/[\s,;]+/).map(s => s.trim().toUpperCase()).filter(s => /^F\d{1,2}$/.test(s)))]
export const toEditable = (packet) => (packet?.sections || []).map(s => ({ heading: s.heading, claims: (s.claims || []).map(c => ({ text: c.text, cites: (c.cites || []).join(', ') })) }))
export const fromEditable = (rows) => rows.map(s => ({ heading: s.heading.trim(), claims: s.claims.map(c => ({ text: c.text.trim(), cites: parseCites(c.cites) })) }))
export const factValueText = (f) => (f?.available !== true ? 'not available' : typeof f.value === 'boolean' ? (f.value ? 'yes' : 'no') : String(f.value))
export const strengthText = (s) => (Number.isFinite(s) ? `${Math.round(s * 100)}%` : '—')
export function amountUsdOk(v) {
  const n = Number(v)
  return String(v).trim() !== '' && Number.isFinite(n) && n > 0 && Math.abs(Math.round(n * 100) - n * 100) < 1e-6
}
// ---- disputes about a purchase by a signed agent (plan K4)
const AGENT_FACT = {
  agent_signature: ['agent signature', { verified: 'verified', not_verified: 'not verified' }],
  mandate_signature: ['account holder\'s signature on the mandate', { valid: 'valid', invalid: 'not valid' }],
  mandate_scope: ['purchase and mandate', { in_scope: 'inside the mandate', out_of_scope: 'outside the mandate' }],
  agent_key: ['agent key', { good: 'in good standing', suspected: 'suspected to be compromised', compromised: 'reported as compromised' }],
  mandate_cap: ['limit for one purchase', {}],
  mandate_expiry: ['mandate valid until', {}],
  agent_requests: ['agent requests for this purchase', {}],
  charged_account: ['charged account', { same: 'the account of the mandate', different: 'not the account of the mandate', not_compared: 'not compared with the account of the mandate' }]
}
const own = (table, key) => (typeof key === 'string' && Object.hasOwn(table, key) ? table[key] : null)
export const factName = (kind) => own(AGENT_FACT, kind)?.[0] ?? String(kind).replace(/_/g, ' ')
const valueText = (kind, value) => (value === null || value === undefined ? 'not known' : kind === 'mandate_cap' && Number.isFinite(value) ? `$${value.toFixed(2)}` : own(AGENT_FACT, kind)?.[1][value] ?? String(value))
/** A known fact that a later answer did not repeat stays, with the time since when it is not confirmed. */
export const agentFactText = (f) => (f?.available !== true ? 'not available' : `${valueText(f.kind, f.value)}${f.notConfirmedSince ? ` (not confirmed since ${fmtTime(f.notConfirmedSince)})` : ''}`)
export const AGENT_VERDICT_TEXT = {
  supports: 'The agent facts support the purchase: both signatures, the mandate, the key and the account fit. They say nothing about whether the agent was manipulated, and nothing about whether the account holder tells the truth.',
  contradicts: 'At least one agent fact speaks against the purchase.',
  incomplete: 'Not all agent facts are known, so they neither support nor contradict the purchase.'
}
export const AGENT_UNAVAILABLE_TEXT = 'The agent facts could not be read when the evidence was assembled. That does not mean that there is no agent evidence: reassemble to ask again.'
export const NO_FREE_TEXT = 'On a dispute about an agent purchase you pick approved sentences instead of writing your own. The facts show what the mandate allowed, not what the account holder knew or wanted, and free text can claim more than that without citing anything wrong.'
export const REASSEMBLE_TEXT = 'Read the agent facts again and write the packet anew? An edited packet and its approval are replaced. If the facts cannot be read, nothing changes.'
export function reviewText(r) {
  const changed = (r.changed || []).map(c => `${factName(c.kind)}: ${valueText(c.kind, c.from)} → ${valueText(c.kind, c.to)}`).join('; ')
  return `${r.action} v${r.packetVersion} by ${r.reviewerId}${changed ? ` (${changed})` : ''}`
}
const ACTION_TEXT = {
  agent_evidence_changed: 'The agent facts have changed since this packet was written, so it was not sent. Reassemble the evidence and read it again',
  agent_evidence_unavailable: 'The agent facts cannot be read right now, so nothing was changed or sent. Try again in a moment.',
  agent_evidence_missing: 'This purchase was made by an agent, but the evidence has no agent facts. Reassemble the evidence first.',
  not_an_agent_dispute: 'This purchase was not made by a signed agent: there are no agent facts to read again.',
  checkout_unavailable: 'The checkout of this dispute cannot be read right now, so it is not known whether an agent made the purchase. Nothing was changed. Try again in a moment.'
}
const CHECK_TEXT = {
  not_approved_sentence: 'a claim is not one of the approved sentences for its fact',
  heading_not_in_template: 'a heading does not belong to the facts under it',
  adverse_fact_omitted: 'the packet leaves out a fact that speaks against the purchase'
}
export const checkCodeText = (code) => own(CHECK_TEXT, code) ?? code
export function actionErrorText(e) {
  if (e?.reviewerRequired) return 'A reviewer token is required: save yours in the bar above.'
  const known = own(ACTION_TEXT, e?.message)
  const codes = Array.isArray(e?.codes) ? e.codes : []
  if (e?.message === 'agent_evidence_changed') return `${known}${codes.length ? ` (changed: ${codes.map(factName).join(', ')})` : ''}.`
  if (known) return known
  if (codes.length) return `${e.message}: ${codes.map(checkCodeText).join(', ')}`
  return e?.message || 'Request failed'
}
