// src/components/payments/intelligence/intelligenceFormat.js — pure helpers for the P4 pages (keys arrive as 16-char prefixes).
export const INFRA_KIND_LABEL = { account: 'Account', card: 'Card', device: 'Device', ip: 'IP', shipping: 'Shipping address', bin: 'BIN' }
export const CAMPAIGN_STATUS_CLASS = { ACTIVE: 'bg-red-500/20 text-red-300', CLOSED: 'bg-gray-700 text-gray-300' }
export const escapeHtml = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
export const pct = (x) => (typeof x === 'number' && Number.isFinite(x) ? `${(x * 100).toFixed(2)}%` : '—')
export const usd = (x) => (typeof x === 'number' && Number.isFinite(x) ? `$${x.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : '—')
export const num = (x, d = 2) => (typeof x === 'number' && Number.isFinite(x) ? x.toFixed(d) : '—')
export const infraText = (i) => `${INFRA_KIND_LABEL[i?.kind] ?? i?.kind ?? '?'} ${i?.prefix ?? ''}…`
export function campaignClosedText(c) {
  if (c?.status !== 'CLOSED') return ''
  return c.closedReason === 'superseded' ? `Closed: superseded by ${c.supersededBy ?? 'another campaign'}` : 'Closed: no member activity for 24 h'
}
export function toGraphData(graph) {
  if (!graph || !Array.isArray(graph.nodes)) return { nodes: [], links: [] }
  return { nodes: graph.nodes.map(n => ({ id: n.id, kind: n.kind, label: n.id })), links: (graph.links || []).map(l => ({ source: l.member, target: l.infra })) }
}
export const METRIC_COLUMNS = [
  ['Fraud blocked', (m) => usd(m?.fraudBlockedUsd?.total)], ['3-D Secure / 1,000 legit', (m) => num(m?.threeDsPer1000Legit?.all)],
  ['False declines', (m) => `${m?.falseDeclines?.count ?? '—'} (${num(m?.falseDeclines?.per1000)} / 1,000)`], ['Chargeback rate', (m) => pct(m?.chargebackRate?.rate)],
  ['Dispute win rate (simulated issuer)', (m) => pct(m?.disputeWinRate?.rate)]
]
export const benchmarkRows = (reports) => (Array.isArray(reports) ? reports : []).map(r => ({ config: r.config, cells: METRIC_COLUMNS.map(([, f]) => f(r.metrics)) }))

/** Network thresholds are never shown as verified unless the report says exactly so (ruling 22: verify before use). */
export const thresholdBadge = (t) => (t?.verification === 'verified' ? 'verified' : 'unverified')

/** One row per pattern, one cell per report (same order): `50.00% (3/6)` or a dash. */
export function patternRows(reports) {
  const list = Array.isArray(reports) ? reports : []
  const patterns = [...new Set(list.flatMap(r => Object.keys(r?.metrics?.detectionByPattern ?? {})))]
  return patterns.map(pattern => ({
    pattern,
    cells: list.map(r => {
      const d = r?.metrics?.detectionByPattern?.[pattern]
      return d ? `${pct(d.rate)} (${d.detected ?? '—'}/${d.labels ?? '—'})` : '—'
    })
  }))
}

/** Report provenance label. `kind` is 'benchmark' or 'evaluation'; only heldOut === true is held-out, only the `calibration`
 *  evaluation key is calibration; anything else is neutral. */
export function reportLabel(report, kind, key) {
  if (report?.heldOut === true) return { text: 'held-out', tone: 'good' }
  if (kind === 'evaluation' && key === 'calibration') return { text: 'calibration (not held-out)', tone: 'warn' }
  return { text: 'not held-out', tone: 'neutral' }
}
export const TONE_CLASS = { good: 'bg-emerald-500/15 text-emerald-300', warn: 'bg-amber-500/15 text-amber-300', neutral: 'bg-gray-700 text-gray-300' }
export const thresholdClass = (t) => (thresholdBadge(t) === 'verified' ? 'bg-emerald-500/15 text-emerald-300' : 'bg-red-500/15 text-red-300')

/** A29: the audit's subject noun and count. A payments audit counts buyers; marketplace and older rows count sellers. */
export function fairnessSubject(latest) {
  const label = typeof latest?.subjectLabel === 'string' && latest.subjectLabel ? latest.subjectLabel : { payments: 'buyers', kya: 'operators' }[latest?.scope] ?? 'sellers'
  const count = latest?.totals?.[label] ?? latest?.totals?.sellers
  return { label, count, title: label.charAt(0).toUpperCase() + label.slice(1) }
}
/** Dimension keys to offer (the audit's own, else the default list) and the one to show (falls back to the first present). */
export function fairnessDims(latest, wanted, defaults) {
  const d = latest?.dimensions
  const dims = d && typeof d === 'object' && !Array.isArray(d) ? Object.keys(d) : [...defaults]
  return { dims, shown: dims.includes(wanted) || !dims.length ? wanted : dims[0] }
}
