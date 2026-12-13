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

// ATO-2: the four ATO_PACK policies in pack order (labels only; modes come from the API).
export const POLICY_LABELS = Object.freeze({
  'TS-ATO-STEP-UP': 'Step-up MFA',
  'TS-ATO-REVOKE-SESSION': 'Revoke session',
  'TS-ATO-PAYOUT-HOLD': 'Payout hold (72 h)',
  'TS-ATO-LOCK': 'Account lock (analyst only)'
})
const OUTCOMES = ['would_have', 'flagged', 'case_opened', 'applied']
export function actionRows(prevention) {
  if (!prevention) return []
  return Object.keys(POLICY_LABELS).map(policyId => {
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
