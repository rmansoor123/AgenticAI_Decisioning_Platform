// src/components/ato/ScoreOverviewCard.jsx — score distribution of scored auth events in a window (open aggregates).
import { useEffect, useState } from 'react'
import { useResetOnChange } from '../../hooks/useResetOnChange'
import { BarChart3 } from 'lucide-react'
import { atoRequest, BAND_CLASS } from './atoApi'
import { histogramBinBand } from './atoFormat'

const WINDOWS = [[24, '24 h'], [72, '3 d'], [168, '7 d'], [720, '30 d']]
const BAR_CLASS = { high: 'bg-red-500/60', grey: 'bg-amber-500/60', low: 'bg-emerald-500/60' }

export default function ScoreOverviewCard() {
  const [hours, setHours] = useState(24)
  const [data, setData] = useState(null)
  const [error, setError] = useState(null)
  useResetOnChange(hours, () => setData(null))
  useEffect(() => {
    let live = true
    atoRequest(`/overview?hours=${hours}`).then(d => { if (live) { setData(d); setError(null) } }).catch(e => { if (live) setError(e.message) })
    return () => { live = false }
  }, [hours])
  const max = Math.max(1, ...(data?.histogram || []).map(b => b.count))
  return (
    <section className="rounded-xl border border-gray-800 bg-gray-900/60 p-4">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h2 className="flex items-center gap-2 text-sm font-semibold uppercase tracking-wide text-gray-400"><BarChart3 className="h-4 w-4" />Scores</h2>
        <div className="flex gap-1">
          {WINDOWS.map(([h, label]) => (
            <button key={h} type="button" onClick={() => setHours(h)} className={`rounded-md px-2 py-1 text-xs ${hours === h ? 'bg-indigo-500/30 text-white' : 'text-gray-400 hover:text-white'}`}>{label}</button>
          ))}
        </div>
      </div>
      {error && <p className="text-xs text-red-300">{error}</p>}
      {data && data.events === 0 && <p className="text-sm text-gray-500">No auth events in this window. Run the simulator (npm run ato:simulate -- --help).</p>}
      {data && data.events > 0 && (
        <>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <div className="rounded-lg bg-gray-800/60 p-3"><div className="text-xs text-gray-500">Scored events</div><div className="text-lg font-semibold tabular-nums text-white">{data.scored} <span className="text-xs text-gray-500">of {data.events}</span></div></div>
            {['low', 'grey', 'high'].map(b => (
              <div key={b} className="rounded-lg bg-gray-800/60 p-3"><div className="text-xs text-gray-500">Band {b}</div><div className={`inline-block rounded px-2 text-lg font-semibold tabular-nums ${BAND_CLASS[b]}`}>{data.bands?.[b] ?? 0}</div></div>
            ))}
          </div>
          <div className="mt-4 flex h-32 items-end gap-1" aria-label="Score histogram">
            {data.histogram.map(b => (
              <div key={b.from} className="flex h-full flex-1 flex-col items-center justify-end gap-1">
                <div className={`w-full rounded-t ${BAR_CLASS[histogramBinBand(b, data.bandBounds)] || 'bg-indigo-500/60'}`} style={{ height: `${Math.round((b.count / max) * 100)}%` }} title={`${b.from}-${b.to}: ${b.count}`} />
                <span className="text-[10px] text-gray-500">{b.from}</span>
              </div>
            ))}
          </div>
          <div className="mt-4 grid gap-4 md:grid-cols-2">
            <table className="w-full text-left text-xs">
              <thead className="text-gray-500"><tr><th className="py-1">Event type</th><th className="text-right">Count</th></tr></thead>
              <tbody>{Object.entries(data.byType).sort((a, b) => b[1] - a[1]).map(([t, n]) => <tr key={t} className="border-t border-gray-800 text-gray-300"><td className="py-1 font-mono">{t}</td><td className="text-right tabular-nums">{n}</td></tr>)}</tbody>
            </table>
            <div className="space-y-1 text-xs text-gray-400">
              <p>Weights: {Object.entries(data.weightsVersions).map(([v, n]) => `${v} (${n})`).join(', ') || '—'}</p>
              <p>Simulator runs in window: {data.runs}</p>
              <p>Scoring latency: p50 {data.latencyMs?.p50 ?? '—'} ms, p95 {data.latencyMs?.p95 ?? '—'} ms ({data.latencyMs?.samples ?? 0} samples)</p>
              <p>Bands follow the ATO agent thresholds; each score records the bands it used.{data.bandBounds ? ` In this window: grey from ${data.bandBounds.greyFrom}, high from ${data.bandBounds.highFrom}.` : ''}</p>
              {data.truncated && <p className="text-amber-300">Window truncated at 20,000 events.</p>}
            </div>
          </div>
        </>
      )}
    </section>
  )
}
