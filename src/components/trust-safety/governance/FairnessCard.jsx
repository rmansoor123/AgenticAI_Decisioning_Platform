// src/components/trust-safety/governance/FairnessCard.jsx
import { useEffect, useState } from 'react'
import { Scale } from 'lucide-react'
import { useResetOnChange } from '../../../hooks/useResetOnChange'
import { govRequest } from './govApi'
import { languageDerived, ratioText } from './govFormat'
import { arr, obj } from '../lab/labUtils'
import { fairnessSubject, fairnessDims } from '../../payments/intelligence/intelligenceFormat'
import { DEFAULT_DIMENSIONS, DIM_LABEL, SCOPE_LABEL, fairnessIntro, fairnessRates, ratioRates } from './fairnessView'

const rate = (x) => (typeof x === 'number' && Number.isFinite(x) ? x.toFixed(2) : '—')

/** Weekly fairness audits (spec §8). Published values are buckets and 2 dp rates; alerts are shown exactly as the server decided them. */
export default function FairnessCard() {
  const [data, setData] = useState(null)
  const [error, setError] = useState(null)
  const [dim, setDim] = useState('country')
  const [basis, setBasis] = useState('wouldBe')
  const [scope, setScope] = useState(null)   // null: the newest audit of any scope
  const [scopes, setScopes] = useState([])   // they stay while another scope loads
  useResetOnChange(scope, () => { setData(null); setError(null) })
  useEffect(() => {
    let live = true
    govRequest(scope ? `/fairness?scope=${encodeURIComponent(scope)}` : '/fairness').then(d => { if (live) { setData(d); setScopes(arr(d?.scopes)); setError(null) } }).catch(e => { if (live) setError(e.message) })
    return () => { live = false }
  }, [scope])
  const latest = data?.latest
  const cfg = obj(latest?.config)
  const subject = fairnessSubject(latest)
  const subjectLabel = subject.label
  const subjects = subject.count
  const { dims, shown: shownDim } = fairnessDims(latest, dim, DEFAULT_DIMENSIONS)
  const rates = fairnessRates(latest)
  const ratios = ratioRates(latest)
  const d = obj(obj(latest?.dimensions)[shownDim])
  return (
    <section id="fairness" className="rounded-xl border border-gray-800 bg-gray-900/60 p-4">
      <h2 className="mb-1 flex items-center gap-2 text-sm font-semibold uppercase tracking-wide text-gray-400"><Scale className="h-4 w-4" />Fairness audits</h2>
      <p className="mb-3 text-[11px] text-gray-500">
        {fairnessIntro(latest ? latest.scope ?? 'marketplace' : scope)} Sizes are coarse buckets and rates are rounded to 2 dp, so a ratio shown as 0.80 can still be an alert.
        Groups need at least {cfg.minChecks ?? 20} checks and {cfg.minSellers ?? 5} {subjectLabel}, otherwise they read "insufficient data" with no numbers.
        Alerts are decided by the server (ratio to the reference group below {cfg.low ?? 0.8} or above {cfg.high ?? 1.25} with at least {cfg.minEvents ?? 3} events) and are shown as given. They feed human policy review; nothing changes automatically.
      </p>
      {scopes.length > 0 && (
        <div className="mb-2 flex flex-wrap gap-2 text-xs">
          {[null, ...scopes].map(s => <button key={s ?? 'newest'} type="button" aria-pressed={scope === s} onClick={() => setScope(s)} className={`rounded border px-2 py-0.5 ${scope === s ? 'border-sky-500 text-sky-200' : 'border-gray-700 text-gray-300'}`}>{s === null ? 'newest audit' : SCOPE_LABEL[s] ?? String(s)}</button>)}
        </div>
      )}
      {error && <p className="text-sm text-red-300">{error}</p>}
      {!error && !data && <p className="text-sm text-gray-500">Loading…</p>}
      {!error && data && !latest && <p className="text-sm text-gray-500">No fairness audit yet. The gateway runs one weekly, or run npm run {scope === 'kya' || scope === 'payments' ? scope : 'safety'}:fairness (controller, free).</p>}
      {latest && (
        <>
          <p className="text-xs text-gray-400">
            {SCOPE_LABEL[latest.scope] ?? String(latest.scope ?? 'marketplace')} · {String(latest.windowStart).slice(0, 10)} to {String(latest.windowEnd).slice(0, 10)} · checks {String(latest.totals?.checks ?? '—')} from {subjectLabel} {String(subjects ?? '—')}
            {latest.source?.truncated ? <span className="text-amber-300"> · truncated window</span> : null}
            {latest.source?.sellersMissing && latest.source.sellersMissing !== '0' ? ` · ${subjectLabel} records missing: ${String(latest.source.sellersMissing)}` : ''}
          </p>
          <div className="my-2 flex flex-wrap gap-2 text-xs">
            {dims.map(k => <button key={k} type="button" onClick={() => setDim(k)} className={`rounded border px-2 py-0.5 ${shownDim === k ? 'border-sky-500 text-sky-200' : 'border-gray-700 text-gray-300'}`}>{k}</button>)}
            <span className="mx-2 text-gray-600">|</span>
            {['wouldBe', 'effective'].map(b => <button key={b} type="button" onClick={() => setBasis(b)} className={`rounded border px-2 py-0.5 ${basis === b ? 'border-sky-500 text-sky-200' : 'border-gray-700 text-gray-300'}`}>{b === 'wouldBe' ? 'would-be (enforcement if promoted)' : 'effective'}</button>)}
          </div>
          <div className="text-[11px] text-gray-500">
            {DIM_LABEL[shownDim] ?? shownDim}{shownDim === 'language' && languageDerived(d) ? ' (derived from country)' : ''} · reference: <span className="font-mono text-gray-300">{String(d.reference ?? '—')}</span>{d.referenceSize ? ` (${String(d.referenceSize)})` : ''}
            {d.insufficientGroups ? ` · groups with insufficient data: ${String(d.insufficientGroups)}` : ''}
          </div>
          <div className="mt-2 overflow-x-auto">
            <table className="w-full min-w-[720px] text-left text-xs">
              <thead className="text-gray-500"><tr><th className="py-1">Group</th><th>Size</th><th>{subject.title}</th>{rates.map(([r, label]) => <th key={r}>{label}</th>)}{ratios.map(([r, label]) => <th key={r}>{label} ratio</th>)}</tr></thead>
              <tbody>
                {arr(d.groups).map(g => g.status !== 'ok'
                  ? <tr key={String(g.key)} className="border-t border-gray-800 text-gray-500"><td className="py-1 font-mono">{String(g.key)}</td><td colSpan={2 + rates.length + ratios.length}>insufficient data</td></tr>
                  : (
                    <tr key={String(g.key)} className="border-t border-gray-800 text-gray-300">
                      <td className="py-1 font-mono">{String(g.key)}{g.key === d.reference ? <span className="ml-1 text-[10px] text-sky-300">ref</span> : null}{g.proxy ? <span className="ml-1 text-[10px] text-gray-500">(derived from country)</span> : null}</td>
                      <td>{String(g.size)}</td><td>{String(g.sellerSize)}</td>
                      {rates.map(([r]) => <td key={r} className="tabular-nums">{rate(obj(obj(g.rates)[basis])[r])}</td>)}
                      {ratios.map(([r]) => <td key={r} className="tabular-nums">{ratioText(obj(obj(g.ratios)[basis])[r])}</td>)}
                    </tr>
                  ))}
              </tbody>
            </table>
          </div>
          <div className="mt-3">
            <div className="text-[10px] uppercase tracking-wide text-gray-500">Alerts ({arr(latest.alerts).length})</div>
            {arr(latest.alerts).length === 0 && <p className="text-xs text-gray-500">No disparity alerts in this window.</p>}
            {arr(latest.alerts).map((a, k) => (
              <div key={k} className="mt-1 text-xs text-orange-200">
                <span className="font-semibold">{String(a.kind)}</span>{arr(a.flags).length > 0 ? ` [${arr(a.flags).map(String).join(', ')}]` : ''} · {String(a.dimension)}={String(a.group)} ({String(a.size)}) vs {String(a.reference)} ({String(a.referenceSize)}) · {String(a.basis)}.{String(a.rate)} {rate(a.groupRate)} vs {rate(a.referenceRate)}
                {a.ratio != null ? ` (published ratio ${ratioText(a.ratio)})` : ''}
                {arr(a.contributingPolicies).length > 0 && <span className="text-gray-400"> · policies: {arr(a.contributingPolicies).map(p => String(p.policyId)).join(', ')}</span>}
              </div>
            ))}
          </div>
          {arr(data.history).length > 1 && <div className="mt-3 text-[11px] text-gray-500">History: {arr(data.history).map(h => `${String(h.windowEnd).slice(0, 10)} (${String(h.alertCount)} alerts)`).join(' · ')}</div>}
        </>
      )}
    </section>
  )
}
