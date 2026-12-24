// src/components/ato/ActionsByModeCard.jsx — ATO-2 actions by policy and outcome (open aggregates from the cached /overview).
import { useEffect, useState } from 'react'
import { useResetOnChange } from '../../hooks/useResetOnChange'
import { ShieldCheck } from 'lucide-react'
import { atoRequest } from './atoApi'
import { actionRows, allShadow } from './atoFormat'

const WINDOWS = [[24, '24 h'], [72, '3 d'], [168, '7 d'], [720, '30 d']]
const MODE_CLASS = { shadow: 'bg-gray-700/60 text-gray-300', flag: 'bg-sky-500/15 text-sky-300', escalate: 'bg-amber-500/15 text-amber-300', block: 'bg-red-500/15 text-red-300' }

export default function ActionsByModeCard() {
  const [hours, setHours] = useState(24)
  const [data, setData] = useState(null)
  const [error, setError] = useState(null)
  useResetOnChange(hours, () => setData(null))
  useEffect(() => {
    let live = true
    atoRequest(`/overview?hours=${hours}`).then(d => { if (live) { setData(d); setError(null) } }).catch(e => { if (live) setError(e.message) })
    return () => { live = false }
  }, [hours])
  const p = data?.prevention
  const rows = actionRows(p)
  return (
    <section className="rounded-xl border border-gray-800 bg-gray-900/60 p-4">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h2 className="flex items-center gap-2 text-sm font-semibold uppercase tracking-wide text-gray-400"><ShieldCheck className="h-4 w-4" />Actions by mode</h2>
        <div className="flex gap-1">
          {WINDOWS.map(([h, label]) => (
            <button key={h} type="button" onClick={() => setHours(h)} className={`rounded-md px-2 py-1 text-xs ${hours === h ? 'bg-indigo-500/30 text-white' : 'text-gray-400 hover:text-white'}`}>{label}</button>
          ))}
        </div>
      </div>
      {error && <p className="text-xs text-red-300">{error}</p>}
      {data && !p && <p className="text-sm text-amber-300">{data.preventionMigrationRequired ? 'Prevention tables are missing: apply migration 023.' : `Prevention data is unavailable${data.preventionError ? ` (${String(data.preventionError)})` : ''}.`}</p>}
      {p && (
        <>
          {allShadow(p) && <p className="mb-3 rounded-lg bg-gray-800/60 p-2 text-xs text-gray-300">Every ATO policy is in shadow: these are would-have actions. Nothing was stepped up, revoked, held or locked. Promotions go through the policy gates and are the operator's decision.</p>}
          <div className="overflow-x-auto">
            <table className="w-full min-w-[640px] text-left text-xs">
              <thead className="text-gray-500"><tr><th className="py-1">Policy</th><th>Mode</th><th className="text-right">Would-have</th><th className="text-right">Flagged</th><th className="text-right">Case opened</th><th className="text-right">Applied</th></tr></thead>
              <tbody>
                {rows.map(r => (
                  <tr key={r.policyId} className="border-t border-gray-800 text-gray-300">
                    <td className="py-1"><div>{r.label}</div><div className="font-mono text-[10px] text-gray-500">{r.policyId}</div></td>
                    <td><span className={`rounded px-1.5 py-0.5 ${MODE_CLASS[r.mode] || 'text-gray-500'}`}>{r.mode}</span></td>
                    <td className="text-right tabular-nums">{r.would_have}</td><td className="text-right tabular-nums">{r.flagged}</td>
                    <td className="text-right tabular-nums">{r.case_opened}</td><td className="text-right tabular-nums">{r.applied}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="mt-2 text-xs text-gray-500">The account lock is never automatic: at escalate or block it opens a priority analyst case. Payout holds expire after 72 h unless a case extends them. The agent reviewer can only raise a band, never lower one.{p.actions?.truncated ? ' Window truncated at 20,000 actions.' : ''}</p>
        </>
      )}
    </section>
  )
}
