// src/components/ato/atoFormat.js — display helpers for the ATO pages (pure; values rendered as React children).
export function fmtTime(iso) {
  if (typeof iso !== 'string' || Number.isNaN(Date.parse(iso))) return '—'
  return new Date(iso).toISOString().replace('T', ' ').slice(0, 19)
}

export function factorsText(factors) {
  if (!Array.isArray(factors) || factors.length === 0) return '—'
  return factors.slice(0, 4).map(f => `${String(f.feature).replace(/_/g, ' ')} +${f.points}`).join(', ')
}

/** m1: the band a histogram bin { from, to } shows under the band bounds the overview reports ({ greyFrom, highFrom },
 *  the live ThresholdManager bands the scores recorded): the band most of the bin's integer scores fall in, ties to the
 *  more severe band. null without valid bounds (the bar is then drawn neutral). Critical factors make a score high
 *  whatever its value; a bin colour shows the band of its score range only. */
export function histogramBinBand(bin, bounds) {
  if (!bounds || !Number.isFinite(bounds.greyFrom) || !Number.isFinite(bounds.highFrom)) return null
  const span = (lo, hi) => Math.max(0, Math.min(hi, bin.to) - Math.max(lo, bin.from) + 1)
  const high = span(bounds.highFrom, Infinity)
  const grey = span(bounds.greyFrom, bounds.highFrom - 1)
  const low = span(-Infinity, bounds.greyFrom - 1)
  if (high >= grey && high >= low) return 'high'
  return grey >= low ? 'grey' : 'low'
}

// ATO-2/4: the five ATO_PACK policies in pack order (labels only; modes come from the API). Overview action rows use the four
// action policies only (ACTION_POLICY_IDS): TS-ATO-MODEL is a scoring layer with no action records (no always-zero row).
export const POLICY_LABELS = Object.freeze({
  'TS-ATO-STEP-UP': 'Step-up MFA',
  'TS-ATO-REVOKE-SESSION': 'Revoke session',
  'TS-ATO-PAYOUT-HOLD': 'Payout hold (72 h)',
  'TS-ATO-LOCK': 'Account lock (analyst only)',
  'TS-ATO-MODEL': 'Model blend (ato-risk-v1, scoring layer)'
})
export const ACTION_POLICY_IDS = Object.freeze(['TS-ATO-STEP-UP', 'TS-ATO-REVOKE-SESSION', 'TS-ATO-PAYOUT-HOLD', 'TS-ATO-LOCK'])
const OUTCOMES = ['would_have', 'flagged', 'case_opened', 'applied']
export function actionRows(prevention) {
  if (!prevention) return []
  return ACTION_POLICY_IDS.map(policyId => {
    const p = prevention.actions?.byPolicy?.[policyId] || {}
    return { policyId, label: POLICY_LABELS[policyId], mode: prevention.modes?.[policyId] ?? 'unknown', ...Object.fromEntries(OUTCOMES.map(o => [o, Number(p[o]) || 0])) }
  })
}
export function allShadow(prevention) {
  const modes = Object.values(prevention?.modes || {})
  return modes.length > 0 && modes.every(m => m === 'shadow')
}
const STAGES = [['ACCESS', 'Access'], ['PERSISTENCE', 'Persistence'], ['CASHOUT_SETUP', 'Cash-out setup'], ['CASHOUT', 'Cash-out']]
export function funnelRows(funnel) {
  if (!funnel) return []
  const first = Number(funnel.ACCESS) || 0
  return STAGES.map(([stage, label]) => {
    const count = Number(funnel[stage]) || 0
    return { stage, label, count, pct: first > 0 ? Math.round((count / first) * 100) : 0 }
  })
}

// ATO-3 recovery (spec §8): the checklist in server order; the server enforces the same guards (plan ATO-3 ruling 3).
export const RECOVERY_CHECKLIST = Object.freeze([
  { step: 'FROZEN', action: 'freeze', label: 'Freeze account' },
  { step: 'REVERIFIED', action: 'reverify', label: 'Re-verify identity' },
  { step: 'RESET', action: 'reset', label: 'Reset password, MFA and devices' },
  { step: 'ROLLED_BACK', action: 'rollback', label: 'Roll back changes' },
  { step: 'RELEASED', action: 'release', label: 'Release held payouts' },
  { step: 'UNLOCKED', action: 'unlock', label: 'Unlock (second reviewer)' }
])
const RECOVERY_ORDER = ['OPENED', 'FROZEN', 'REVERIFIED', 'RESET', 'ROLLED_BACK', 'RELEASED', 'UNLOCKED']
export function checklistRows(step, history = [], status = null) {
  const reached = new Set((history || []).map(h => h.to))
  const nextIdx = step === 'UNLOCKED' || step === 'CLOSED' || status === 'RESOLVED' ? -1 : RECOVERY_ORDER.indexOf(step) + 1
  return RECOVERY_CHECKLIST.map(r => ({ ...r, state: reached.has(r.step) ? 'done' : RECOVERY_ORDER.indexOf(r.step) === nextIdx ? 'next' : 'pending' }))
}
// recovering: the account is RECOVERING while the case is still OPENED (a partial freeze; final fix Minor 1)
export const secondReviewerNeeded = (action, { step, bankSelected = false, recovering = false } = {}) => action === 'unlock' || (action === 'rollback' && bankSelected) || (action === 'close_false_positive' && (step !== 'OPENED' || recovering === true))
/** "False positive" exists only while nothing was reset or rolled back (the server answers invalid_transition after). */
export const canCloseFalsePositive = (step) => ['OPENED', 'FROZEN', 'REVERIFIED'].includes(step)
/** A masked change value from the server: strings as is; MFA objects as text (never [object Object]). */
export function fmtChangeValue(v) {
  if (v === null || v === undefined || v === '') return '—'
  if (typeof v === 'object') return v.enabled ? `MFA on${v.method ? ` (${v.method})` : ''}` : 'MFA off'
  return String(v)
}
/** Rollback is all-or-nothing per field (final fix I1): toggling a change toggles every not-yet-rolled-back change of its field. */
export function toggleFieldSelection(groups, selected, entryId) {
  const entries = (groups || []).flatMap(g => g.entries)
  const hit = entries.find(e => e.entryId === entryId)
  if (!hit) return [...selected]
  const ids = entries.filter(e => e.field === hit.field && !e.compensated).map(e => e.entryId)
  return selected.includes(entryId) ? selected.filter(id => !ids.includes(id)) : [...new Set([...selected, ...ids])]
}
const RECOVERY_ERRORS = Object.freeze({
  second_reviewer_required: 'This step needs a different reviewer (not the first reviewer of this case): paste their reviewer token below.',
  second_reviewer_unverifiable: 'This case has no first reviewer on record; it cannot pass a second-reviewer step.',
  reviewer_required: 'A valid reviewer token is required.',
  invalid_transition: 'That step is not available now (the checklist runs in order).',
  attestation_required: 'No simulated verifier answers for this account: choose an attestation reason.',
  recovery_case_open: 'This seller already has an open recovery case.',
  already_compensated: 'One of the selected changes was already rolled back.',
  field_selection_incomplete: 'Rollback is all or nothing per field: select every change of that field in the window (the value on file at the window start is restored).',
  entry_not_candidate: "One of the selected changes is not in this case's window.",
  reverify_attempts_exhausted: 'Re-verification attempts are used up: abort the case or contact the owner.',
  invalid_device: 'The claimant device must be a 12+ character device id prefix of this seller.',
  bank_not_restored: 'Restore the bank account before releasing held payouts (roll back every bank change in the window: the bank on file must be the one at the window start).',
  recovery_unavailable: 'Recovery is not available on this server.',
  case_not_found: 'That recovery case was not found.',
  identity_not_found: 'No account identity is on record for this seller.',
  not_frozen: 'The account must be frozen first.',
  invalid_window: 'The requested window start is not valid for this seller.',
  invalid_source_case: 'The source case does not belong to this seller.',
  invalid_request: 'The request was not valid: check the fields and try again.'
})
export const recoveryErrorText = (code) => RECOVERY_ERRORS[code] ?? code
export const maskToken = (t) => (t ? `${String(t).slice(0, 4)}…${String(t).slice(-2)}` : '')
