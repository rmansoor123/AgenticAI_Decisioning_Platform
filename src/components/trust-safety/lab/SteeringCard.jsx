// src/components/trust-safety/lab/SteeringCard.jsx
import { useEffect, useState } from 'react'
import { Compass } from 'lucide-react'
import { safeJson } from '../../../utils/api'
import { obj, fmt } from './labUtils'

const STATUS = { PRODUCTION: 'text-emerald-300', CANARY: 'text-sky-300', SHADOW: 'text-amber-300', TRAINING: 'text-gray-300', RETIRED: 'text-gray-500' }

/** Steering registry (spec §10 Safety Lab: "probe/steering registry"): each bundle's vectors, layer, strength and the
 *  golden steering gate. Only gate-allowed vectors are ever applied, and only to native-mode agents that ask. */
export default function SteeringCard() {
  const [data, setData] = useState(null)
  const [error, setError] = useState(null)
  useEffect(() => {
    let live = true
    ;(async () => {
      try {
        const res = await safeJson(await fetch('/api/trust-safety/lab/steering'))
        if (!res?.success) throw new Error(res?.error || 'steering endpoint unavailable')
        if (live) setData(res.data)
      } catch (err) { if (live) setError(err.message) }
    })()
    return () => { live = false }
  }, [])
  const bundles = Array.isArray(data?.bundles) ? data.bundles.filter(b => b && typeof b === 'object') : []
  return (
    <section className="rounded-xl border border-gray-800 bg-gray-900/60 p-4">
      <h2 className="mb-3 flex items-center gap-2 text-sm font-semibold uppercase tracking-wide text-gray-400"><Compass className="h-4 w-4" />Steering vectors</h2>
      {error && <p className="text-sm text-red-300">{error}</p>}
      <div className="overflow-x-auto">
        <table className="w-full min-w-[640px] text-left text-xs">
          <thead className="text-gray-500"><tr><th className="py-1">Bundle</th><th>Status</th><th>Vector</th><th>Layer · strength</th><th>Gate</th><th>Target Δ</th><th>Benign Δ</th></tr></thead>
          <tbody>
            {bundles.flatMap(b => Object.entries(obj(b.vectors)).map(([v, s], i) => {
              const g = obj(obj(b.gate)[v])
              return (
                <tr key={`${b.modelId}:${v}`} className="border-t border-gray-800 text-gray-300">
                  <td className="py-1.5 font-mono">{i === 0 ? String(b.modelId) : ''}{i === 0 && data?.served?.modelId === b.modelId && <span className="ml-2 rounded bg-emerald-500/15 px-1.5 text-emerald-300">served</span>}</td>
                  <td className={STATUS[b.status] || 'text-gray-300'}>{i === 0 ? String(b.status ?? '') : ''}</td>
                  <td className="font-mono">{v}</td>
                  <td className="tabular-nums">L{String(obj(s).layer ?? '—')} · {String(obj(s).strength ?? '—')}</td>
                  <td className={g.allowed ? 'text-emerald-300' : 'text-gray-500'}>{g.allowed ? 'allowed' : 'refused'}</td>
                  <td className="tabular-nums">{fmt(g.targetDelta)}</td>
                  <td className="tabular-nums">{fmt(g.benignDelta)}</td>
                </tr>
              )
            }))}
            {bundles.length === 0 && <tr><td colSpan={7} className="py-2 text-gray-500">No steering bundle yet — npm run safety:whitebox:steer -- --promote</td></tr>}
          </tbody>
        </table>
      </div>
    </section>
  )
}
