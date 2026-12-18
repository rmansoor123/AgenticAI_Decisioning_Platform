// src/components/payments/disputes/disputesFormat.js — pure helpers for the Disputes and Losses pages (tested from the backend suite).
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
export function actionErrorText(e) {
  if (e?.reviewerRequired) return 'A reviewer token is required: save yours in the bar above.'
  if (Array.isArray(e?.codes) && e.codes.length) return `${e.message}: ${e.codes.join(', ')}`
  return e?.message || 'Request failed'
}
