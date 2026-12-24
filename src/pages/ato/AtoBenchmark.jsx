// src/pages/ato/AtoBenchmark.jsx — ATO Benchmark (spec §11, ATO-4): configuration comparison from stored reports (open; counts and rates only).
import { useEffect, useState } from 'react'
import { useResetOnChange } from '../../hooks/useResetOnChange'
import { Gauge, AlertTriangle } from 'lucide-react'
import { atoRequest } from '../../components/ato/atoApi'
import { benchmarkRows, BENCHMARK_CONFIG_LABELS, fmtTime, limitationsNote } from '../../components/ato/atoFormat'

// The numbers that cost something or flatter the system if hidden: shown above the full table.
const HEADLINE = ['takeovers', 'falseCampaigns', 'falseLocks', 'friction', 'bankFriction']

export default function AtoBenchmark() {
  const [reports, setReports] = useState(null)
  const [id, setId] = useState(null)
  const [report, setReport] = useState(null)
  const [error, setError] = useState(null)
  useEffect(() => {
    let live = true
    atoRequest('/benchmark/reports').then(d => { if (live) { setReports(d.reports); setId(d.reports[0]?.reportId ?? null) } }).catch(e => { if (live) setError(e.message) })
    return () => { live = false }
  }, [])
  // a new selection never shows the previous report or its error while loading
  useResetOnChange(id, () => { setReport(null); setError(null) })
  useEffect(() => {
    if (!id) return
    let live = true
    atoRequest(`/benchmark/reports/${id}`).then(d => { if (live) setReport(d) }).catch(e => { if (live) setError(e.message) })
    return () => { live = false }
  }, [id])
  const rows = benchmarkRows(report)
  const names = report ? Object.keys(report.configs) : []
  const headline = HEADLINE.map(k => rows.find(r => r.key === k)).filter(Boolean)
  const frozen = report?.frozen ?? {}
  return (
    <div className="space-y-6">
      <div className="flex items-center gap-3">
        <Gauge className="h-7 w-7 text-sky-400" />
        <div>
          <h1 className="text-2xl font-bold text-white">ATO Benchmark</h1>
          <p className="text-sm text-gray-400">Fresh seeded episodes on held-out seeds, scored in an isolated namespace with a frozen configuration, every ATO action policy at block in a private copy. Simulated traffic only; per-type numbers rest on few labels.</p>
        </div>
      </div>
      {error && <p className="text-xs text-red-300">{error}</p>}
      {reports && !reports.length && <p className="text-sm text-gray-500">No stored benchmark yet (npm run ato:benchmark -- --write).</p>}
      {reports?.length > 0 && (
        <select value={id ?? ''} onChange={e => setId(e.target.value)} className="rounded border border-gray-700 bg-gray-900 px-2 py-1 text-sm text-gray-200">
          {reports.map(r => <option key={r.reportId} value={r.reportId}>{r.reportId} · seeds {r.seeds.join(',')} · {fmtTime(r.createdAt)}</option>)}
        </select>
      )}
      {report && (
        <>
          {report.seedsOverride === true && (
            <p className="flex items-start gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-sm text-amber-200">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
              <span>Seeds were overridden: this run is not on the standard held-out seeds{report.overlap?.length ? `; overlap with training or calibration seeds: ${report.overlap.join(', ')}` : ''}. Treat its numbers as not held-out.</span>
            </p>
          )}
          {report.limitations?.length > 0 && (
            <section className="rounded-xl border border-amber-500/30 bg-amber-500/5 p-4">
              <h2 className="mb-2 flex items-center gap-2 text-sm font-semibold uppercase tracking-wide text-amber-300"><AlertTriangle className="h-4 w-4" />Limitations</h2>
              <ul className="list-disc pl-5 text-sm text-amber-100/80">{report.limitations.map((l, i) => <li key={i}>{l}</li>)}</ul>
              {limitationsNote(report) && <p className="mt-2 text-xs text-amber-300">{limitationsNote(report)}</p>}
            </section>
          )}
          <section className="overflow-x-auto rounded-xl border border-gray-800 bg-gray-900/60 p-4">
            <h2 className="mb-2 text-sm font-semibold uppercase tracking-wide text-gray-400">Headline, including what it costs</h2>
            <table className="w-full text-sm">
              <thead><tr className="text-left text-xs uppercase text-gray-500"><th className="py-1 pr-4">Metric</th>{names.map(n => <th key={n} className="py-1 pr-4">{BENCHMARK_CONFIG_LABELS[n] ?? n}</th>)}</tr></thead>
              <tbody>{headline.map(r => <tr key={r.key} className="border-t border-gray-800"><td className="py-1 pr-4 text-gray-300">{r.label}</td>{names.map(n => <td key={n} className="py-1 pr-4 font-semibold tabular-nums text-white">{r.values[n]}</td>)}</tr>)}</tbody>
            </table>
          </section>
          <section className="overflow-x-auto rounded-xl border border-gray-800 bg-gray-900/60 p-4">
            <p className="mb-3 text-xs text-gray-500">Seeds {report.seeds.join(', ')}. Frozen: {frozen.weightsVersion}, {frozen.featuresVersion}, {frozen.killChainVersion}, {frozen.campaignVersion}, {frozen.modelVersion} ({String(frozen.modelSha256 || '').slice(0, 12)}); model source {report.modelSource ?? 'n/a'}{report.tritonParity ? `; Triton parity |Δp| ≤ ${report.tritonParity.maxAbsDiff}` : ''}.</p>
            <table className="w-full text-sm">
              <thead><tr className="text-left text-xs uppercase text-gray-500"><th className="py-1 pr-4">Metric</th>{names.map(n => <th key={n} className="py-1 pr-4">{BENCHMARK_CONFIG_LABELS[n] ?? n}</th>)}</tr></thead>
              <tbody>{rows.map(r => <tr key={r.key} className="border-t border-gray-800"><td className="py-1 pr-4 text-gray-400">{r.label}</td>{names.map(n => <td key={n} className="py-1 pr-4 tabular-nums text-gray-200">{r.values[n]}</td>)}</tr>)}</tbody>
            </table>
          </section>
        </>
      )}
    </div>
  )
}
