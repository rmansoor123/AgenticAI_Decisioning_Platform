// src/components/payments/PaymentsScoresCard.jsx — score distribution (open counts from /overview, passed in by the page).
import { BarChart3 } from 'lucide-react'
import { BAND_CLASS, BAND_BAR, paymentsBinBand } from './paymentsFormat'

export default function PaymentsScoresCard({ data, error }) {
  const s = data?.scores
  const max = Math.max(1, ...(s?.histogram || []).map(b => b.count))
  return (
    <section className="rounded-xl border border-gray-800 bg-gray-900/60 p-4">
      <h2 className="mb-3 flex items-center gap-2 text-sm font-semibold uppercase tracking-wide text-gray-400"><BarChart3 className="h-4 w-4" />Checkout scores</h2>
      {!s && (error ? <p className="text-sm text-red-300">Could not load: {error}</p> : <p className="text-sm text-gray-500">Loading…</p>)}
      {s && s.scored === 0 && <p className="text-sm text-gray-500">No scored checkouts in this window. Run the simulator (npm run payments:simulate -- --help).</p>}
      {s && s.scored > 0 && (
        <>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            {['low', 'grey', 'high', 'critical'].map(b => (
              <div key={b} className="rounded-lg bg-gray-800/60 p-3"><div className="text-xs text-gray-500">Band {b}</div><div className={`inline-block rounded px-2 text-lg font-semibold tabular-nums ${BAND_CLASS[b]}`}>{s.bands?.[b] ?? 0}</div></div>
            ))}
          </div>
          <div className="mt-4 flex h-32 items-end gap-1" aria-label="Score histogram">
            {s.histogram.map(b => (
              <div key={b.from} className="flex h-full flex-1 flex-col items-center justify-end gap-1">
                <div className={`w-full rounded-t ${BAND_BAR[paymentsBinBand(b, s.bandBounds)] || 'bg-indigo-500/60'}`} style={{ height: `${Math.round((b.count / max) * 100)}%` }} title={`${b.from}-${b.to}: ${b.count}`} />
                <span className="text-[10px] text-gray-500">{b.from}</span>
              </div>
            ))}
          </div>
          <div className="mt-3 space-y-1 text-xs text-gray-400">
            <p>Weights: {Object.entries(s.weightsVersions || {}).map(([v, n]) => `${v} (${n})`).join(', ') || '—'} · runs in window: {s.runs}</p>
            <p>Scoring latency p50 {s.latencyMs?.p50 ?? '—'} ms, p95 {s.latencyMs?.p95 ?? '—'} ms ({s.latencyMs?.samples ?? 0} samples) · ATO linkage unavailable on {s.inputsUnavailable} checkouts</p>
            <p>Bands come from the versioned weights file{s.bandBounds ? `: grey from ${s.bandBounds.greyFrom}, high from ${s.bandBounds.highFrom}, critical from ${s.bandBounds.criticalFrom}` : ''}. Nothing is challenged or declined in P1.</p>
            {s.truncated && <p className="text-amber-300">Window truncated at 20,000 scores.</p>}
          </div>
        </>
      )}
    </section>
  )
}
