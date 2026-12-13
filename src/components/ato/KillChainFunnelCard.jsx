// src/components/ato/KillChainFunnelCard.jsx — kill chains active in the window, by stage (open aggregates, no ids).
import { useEffect, useState } from 'react'
import { Workflow } from 'lucide-react'
import { atoRequest } from './atoApi'
import { funnelRows } from './atoFormat'

const Bars = ({ rows, tone }) => (
  <div className="space-y-1.5">
    {rows.map(r => (
      <div key={r.stage} className="flex items-center gap-2 text-xs">
        <div className="w-28 shrink-0 text-gray-400">{r.label}</div>
        <div className="h-3 flex-1 rounded bg-gray-800"><div className={`h-3 rounded ${tone}`} style={{ width: `${Math.max(r.count ? 3 : 0, r.pct)}%` }} /></div>
        <div className="w-16 shrink-0 text-right tabular-nums text-gray-300">{r.count}</div>
      </div>
    ))}
  </div>
)

export default function KillChainFunnelCard() {
  const [data, setData] = useState(null)
  const [error, setError] = useState(null)
  useEffect(() => {
    let live = true
    atoRequest('/overview?hours=168').then(d => { if (live) setData(d) }).catch(e => { if (live) setError(e.message) })
    return () => { live = false }
  }, [])
  const kc = data?.prevention?.killChain
  return (
    <section className="rounded-xl border border-gray-800 bg-gray-900/60 p-4">
      <h2 className="mb-3 flex items-center gap-2 text-sm font-semibold uppercase tracking-wide text-gray-400"><Workflow className="h-4 w-4" />Kill chain (last 7 days)</h2>
      {error && <p className="text-xs text-red-300">{error}</p>}
      {data && !kc && <p className="text-sm text-gray-500">{data.preventionMigrationRequired ? 'No kill-chain data: apply migration 023.' : 'No kill-chain data (prevention unavailable).'}</p>}
      {kc && (
        <div className="grid gap-6 md:grid-cols-2">
          <div>
            <p className="mb-2 text-xs text-gray-500">Chains that started with risky access ({kc.withAccess})</p>
            <Bars rows={funnelRows(kc.funnelFromAccess)} tone="bg-red-500/60" />
          </div>
          <div>
            <p className="mb-2 text-xs text-gray-500">All active chains by stage reached ({kc.chains})</p>
            <Bars rows={funnelRows(kc.funnel).map(r => ({ ...r, pct: kc.chains ? Math.round((r.count / kc.chains) * 100) : 0 }))} tone="bg-amber-500/50" />
          </div>
        </div>
      )}
      {kc?.truncated && <p className="mt-2 text-xs text-gray-500">Window truncated at 20,000 chains.</p>}
      <p className="mt-3 text-xs text-gray-500">Stages: access (risky login or in-session device/IP switch) → persistence (email, phone or MFA change) → cash-out setup (bank change) → cash-out (payout request), in a 7-day window. A chain without risky access is never scored high.</p>
    </section>
  )
}
