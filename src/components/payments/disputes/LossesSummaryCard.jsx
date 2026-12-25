// Unified loss view (spec §7, §10): chargebacks, write-offs, refunds and ATO funds lost, by source, basis and observable
// attribution; amounts decided by the simulated issuer are shown apart and disclosed.
import { useEffect, useState } from 'react'
import { PiggyBank } from 'lucide-react'
import { paymentsRequest } from '../paymentsApi'
import { errorText, fmtUsd } from '../paymentsFormat'
import { SOURCE_LABELS, BASIS_LABELS, DISCLOSURE_TEXT, query } from './disputesFormat'

const Group = ({ title, rows, labels = {} }) => (
  <div>
    <h3 className="mb-1 text-xs font-semibold uppercase tracking-wide text-gray-400">{title}</h3>
    <table className="w-full text-xs"><tbody>{Object.entries(rows || {}).map(([k, v]) => <tr key={k} className="text-gray-300"><td className="py-0.5">{labels[k] ?? k.replace(/_/g, ' ')}</td><td className="text-right text-gray-500">{v.count}</td><td className="text-right">{fmtUsd(v.usd)}</td></tr>)}</tbody></table>
  </div>
)

export default function LossesSummaryCard({ hours, refresh }) {
  const [s, setS] = useState(null)
  const [error, setError] = useState(null)
  useEffect(() => {
    let live = true
    paymentsRequest(`/losses/summary${query({ hours })}`, { admin: true }).then(x => { if (live) { setS(x); setError(null) } }).catch(e => { if (live) setError(errorText(e)) })
    return () => { live = false }
  }, [hours, refresh])
  return (
    <section className="space-y-4 rounded-xl border border-gray-800 bg-gray-900/60 p-4">
      <h2 className="flex items-center gap-2 text-sm font-semibold uppercase tracking-wide text-gray-400"><PiggyBank className="h-4 w-4" />Losses</h2>
      {error && <p className="text-xs text-red-300">{error}</p>}
      {s && (
        <>
          <div className="flex flex-wrap gap-6 text-sm">
            <div><p className="text-xs text-gray-500">Total</p><p className="text-xl font-semibold text-white">{fmtUsd(s.totalUsd)}</p><p className="text-xs text-gray-500">{s.count} losses</p></div>
            <div><p className="text-xs text-gray-500">Decided by the simulated issuer</p><p className="text-lg text-amber-200">{fmtUsd(s.split.simulatedDecisionUsd)}</p></div>
            <div><p className="text-xs text-gray-500">Deterministic (deadline, analyst, ATO)</p><p className="text-lg text-gray-100">{fmtUsd(s.split.deterministicUsd)}</p></div>
            <div><p className="text-xs text-gray-500">Recovered (disputes won)</p><p className="text-lg text-emerald-300">{fmtUsd(s.recovered.usd)}</p><p className="text-xs text-gray-500">{s.recovered.count} disputes</p></div>
          </div>
          <div className="grid gap-4 md:grid-cols-3">
            <Group title="By source" rows={s.bySource} labels={SOURCE_LABELS} />
            <Group title="By basis" rows={s.byBasis} labels={BASIS_LABELS} />
            <Group title="By reason" rows={s.byReasonCategory} />
            <Group title="By band at checkout" rows={s.byBand} />
            <Group title="By top factor at checkout" rows={s.byTopFactor} />
            <Group title="By liability carrier" rows={s.byCarrier} />
          </div>
          {s.truncated && <p className="text-xs text-amber-300">Window truncated: totals cover the newest rows only.</p>}
          <ul className="list-disc space-y-0.5 pl-4 text-xs text-gray-500">{s.disclosures.map(k => <li key={k}>{DISCLOSURE_TEXT[k] ?? k}</li>)}</ul>
        </>
      )}
    </section>
  )
}
