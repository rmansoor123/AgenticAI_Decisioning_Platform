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
