// src/components/ato/atoFormat.js — display helpers for the ATO pages (pure; values rendered as React children).
export function fmtTime(iso) {
  if (typeof iso !== 'string' || Number.isNaN(Date.parse(iso))) return '—'
  return new Date(iso).toISOString().replace('T', ' ').slice(0, 19)
}

export function factorsText(factors) {
  if (!Array.isArray(factors) || factors.length === 0) return '—'
  return factors.slice(0, 4).map(f => `${String(f.feature).replace(/_/g, ' ')} +${f.points}`).join(', ')
}
