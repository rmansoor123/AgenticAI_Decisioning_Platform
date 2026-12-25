// src/components/payments/paymentsFormat.js — pure helpers for the Payments pages (tested from the backend suite).
export { fmtTime, factorsText } from '../ato/atoFormat.js'

export const BAND_CLASS = {
  low: 'bg-emerald-500/15 text-emerald-300',
  grey: 'bg-amber-500/15 text-amber-300',
  high: 'bg-red-500/15 text-red-300',
  critical: 'bg-fuchsia-500/20 text-fuchsia-200'
}
export const BAND_BAR = { low: 'bg-emerald-500/60', grey: 'bg-amber-500/60', high: 'bg-red-500/60', critical: 'bg-fuchsia-500/70' }
export const THREE_DS_LABELS = { not_attempted: 'not attempted', frictionless: 'frictionless', challenge_passed: 'challenge passed', challenge_failed: 'challenge failed', abandoned: 'abandoned' }

export function fmtUsd(n) {
  return Number.isFinite(n) ? n.toLocaleString('en-US', { style: 'currency', currency: 'USD' }) : '—'
}

/** The band most of a histogram bin's scores fall in, by the bounds the API reports; null without bounds. */
export function paymentsBinBand(bin, bounds) {
  if (!bounds || !['greyFrom', 'highFrom', 'criticalFrom'].every(k => Number.isFinite(bounds[k]))) return null
  const mid = (bin.from + bin.to) / 2
  if (mid >= bounds.criticalFrom) return 'critical'
  if (mid >= bounds.highFrom) return 'high'
  return mid >= bounds.greyFrom ? 'grey' : 'low'
}

export function issuerText(issuer) {
  if (!issuer) return 'pending'
  if (issuer.decision === 'not_authorized') return 'not authorized'
  return issuer.decision === 'declined' ? `declined (${issuer.responseCode})` : 'approved'
}

export function shippingText(c) {
  if (c.shipping !== 'none' && c.shipping !== 'cross_border' && c.shipping !== 'same_country') return 'unknown'
  if (c.shipping === 'none') return `${c.billingCountry} (billing address)`
  return c.shipping === 'cross_border' ? `${c.billingCountry} → ${c.shippingCountry} (cross-border)` : `${c.shippingCountry} (other address)`
}

export function checkoutsQuery({ hours, band, limit, offset }) {
  const q = new URLSearchParams({ hours: String(hours) })
  if (band && band !== 'all') q.set('band', band)
  q.set('limit', String(limit))
  q.set('offset', String(offset))
  return `?${q.toString()}`
}

/** Error line for a failed request: a rejected admin token (401/403) says where to set it, like the ATO pages. */
export function errorText(e) {
  if (e?.adminRequired || e?.status === 401 || e?.status === 403) return 'The admin token was rejected (set it on the Review Queue page).'
  return e?.migrationRequired ? 'Apply migration 026 first.' : (e?.message || 'Request failed')
}

export const POLICY_LABELS = { 'TS-PAY-3DS': '3-D Secure challenge', 'TS-PAY-DECLINE': 'Decline', 'TS-PAY-VELOCITY-HOLD': 'Velocity hold', 'TS-PAY-REVIEW': 'Manual review' }
const POLICY_SHORT = { 'TS-PAY-3DS': '3DS', 'TS-PAY-DECLINE': 'decline', 'TS-PAY-VELOCITY-HOLD': 'hold', 'TS-PAY-REVIEW': 'review' }
export const OUTCOME_LABELS = { would_have: 'would have', flagged: 'flagged', review_queued: 'review queued', executed: 'executed' }
export const CARRIER_LABELS = { issuer: 'issuer', merchant: 'merchant (platform)', none: 'none (not authorised)', pending: 'awaiting issuer' }
// Amount at risk is split per checkout (one carrier each); 'mixed' = a checkout whose settled rows disagree (Overview only).
export const AMOUNT_CARRIER_LABELS = { merchant: 'platform (merchant of record)', issuer: 'issuer (3-D Secure shift)', none: 'none (not authorised)', pending: 'awaiting issuer', mixed: 'mixed' }
// The page files may not name the BIN field (ui-payments-format.test.js static scan); the label lives here.
export const HOLD_KIND_LABELS = { card: 'card', device: 'device', bin: 'BIN' }
export const policyShort = (id) => POLICY_SHORT[id] ?? id

export function actionsText(actions) {
  if (!Array.isArray(actions)) return '—'
  if (!actions.length) return 'none'
  return actions.map(a => {
    const extra = [a.carrier, ...(a.holds || []).map(h => HOLD_KIND_LABELS[h.kind] ?? h.kind)].filter(Boolean).join(', ')
    return `${policyShort(a.policyId)} ${OUTCOME_LABELS[a.outcome] ?? a.outcome}${extra ? ` (${extra})` : ''}`
  }).join(' · ')
}

export function agentText(agent) {
  if (!agent) return '—'
  if (agent.status !== 'done') return typeof agent.status === 'string' && agent.status ? agent.status : 'unknown'
  if (!agent.verdict) return 'no verdict'
  if (agent.raised) return `${agent.verdict} → ${agent.band ?? '—'}`
  return agent.escalated ? `${agent.verdict} (escalated, not raised)` : agent.verdict
}

/** Why an AI agent's checkout was scored as it was: the trust result, and the score before it was raised. null: no agent. */
export function agentTrustText(t, score) {
  if (!t) return null
  const raised = Boolean(score) && (score.value !== t.baseValue || score.band !== t.baseBand)
  return [
    t.result === 'verified' ? t.result : `${t.result}${t.codes?.length ? ` (${t.codes.join(', ')})` : ''}`,
    t.operatorStanding === 'active' ? null : `operator ${String(t.operatorStanding).replaceAll('_', ' ')}`,
    t.hijackLevel > 0 ? `hijack level ${t.hijackLevel}` : null,
    raised ? `raised from ${t.baseValue} ${t.baseBand}` : 'score not raised'
  ].filter(Boolean).join(' · ')
}

/** The platform-carried (merchant liability) amount: the headline of the Prevention card; '—' when unknown. */
export function platformAtRisk(byCarrier) {
  return fmtUsd(byCarrier && typeof byCarrier === 'object' ? byCarrier.merchant : null)
}

/** 'platform (merchant of record) $1.00 · issuer (3-D Secure shift) $2.00 · …' in a fixed order; zero carriers are left out. */
export function carrierAmountsText(byCarrier) {
  if (!byCarrier || typeof byCarrier !== 'object') return '—'
  const parts = Object.keys(AMOUNT_CARRIER_LABELS).filter(k => Number.isFinite(byCarrier[k]) && byCarrier[k] > 0).map(k => `${AMOUNT_CARRIER_LABELS[k]} ${fmtUsd(byCarrier[k])}`)
  return parts.length ? parts.join(' · ') : 'none'
}
