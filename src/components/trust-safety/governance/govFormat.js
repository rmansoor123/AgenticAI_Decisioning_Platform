// Pure display helpers for the Governance cards (no React, no browser APIs).
/** Mask a secret for display: only the last 4 characters of a long token are shown. */
export const maskToken = (t) => {
  const s = String(t ?? '')
  if (!s) return ''
  return s.length <= 8 ? '•'.repeat(s.length) : '•'.repeat(s.length - 4) + s.slice(-4)
}
/** The language dimension is country-derived unless every value came from an explicit locale. */
export const languageDerived = (dim) => Boolean(dim) && (dim.source === 'country_proxy' || dim.source === 'mixed' || (Array.isArray(dim.groups) && dim.groups.some(g => g?.proxy === true)))
/** Ratios are published at 2 dp; an alert can exist for a ratio that prints as 0.80, so this is display only. */
export const ratioText = (x) => (typeof x === 'number' && Number.isFinite(x) ? x.toFixed(2) : '—')
