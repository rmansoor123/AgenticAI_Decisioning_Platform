// Disputes queue (spec §10, P3): admin token; newest first; state, deadline, reason and amount. No buyer or card data exists here.
import { useEffect, useState } from 'react'
import { Scale } from 'lucide-react'
import { paymentsRequest } from '../paymentsApi'
import { errorText, fmtUsd } from '../paymentsFormat'
import { STATE_CLASS, STATE_LABELS, DEADLINE_CLASS, deadlineText, query } from './disputesFormat'

const STATES = ['all', 'evidence_due', 'opened', 'received', 'submitted', 'won', 'lost', 'accepted']
const WINDOWS = [[24, '24 h'], [168, '7 d'], [720, '30 d']]

export default function DisputesQueue({ selected, onSelect, refresh }) {
  const [hours, setHours] = useState(168)
  const [state, setState] = useState('all')
  const [data, setData] = useState(null)
  const [error, setError] = useState(null)
  useEffect(() => {
    let live = true
    paymentsRequest(`/disputes${query({ hours, state, limit: 200 })}`, { admin: true }).then(d => { if (live) { setData(d); setError(null) } }).catch(e => { if (live) setError(errorText(e)) })
    return () => { live = false }
  }, [hours, state, refresh])
  return (
    <section className="rounded-xl border border-gray-800 bg-gray-900/60 p-4">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h2 className="flex items-center gap-2 text-sm font-semibold uppercase tracking-wide text-gray-400"><Scale className="h-4 w-4" />Disputes</h2>
        <div className="flex flex-wrap gap-1">
          {WINDOWS.map(([h, label]) => <button key={h} type="button" onClick={() => setHours(h)} className={`rounded-md px-2 py-1 text-xs ${hours === h ? 'bg-indigo-500/30 text-white' : 'text-gray-400 hover:text-white'}`}>{label}</button>)}
          <select aria-label="State" value={state} onChange={e => setState(e.target.value)} className="rounded-md border border-gray-700 bg-gray-950 px-2 py-1 text-xs text-gray-200">
            {STATES.map(s => <option key={s} value={s}>{s === 'all' ? 'all states' : STATE_LABELS[s]}</option>)}
          </select>
        </div>
      </div>
      {error && <p className="text-xs text-red-300">{error}</p>}
      {data && data.disputes.length === 0 && <p className="text-sm text-gray-500">No disputes in this window.</p>}
      {data?.truncated && <p className="mb-2 text-xs text-amber-300">Showing the newest disputes only (window truncated).</p>}
      <ul className="divide-y divide-gray-800">
        {(data?.disputes || []).map(d => (
          <li key={d.disputeId}>
            <button type="button" onClick={() => onSelect(d.disputeId)} className={`w-full rounded-md px-2 py-2 text-left text-xs ${selected === d.disputeId ? 'bg-indigo-500/10' : 'hover:bg-gray-800/50'}`}>
              <div className="flex flex-wrap items-center gap-2">
                <span className={`rounded px-1.5 py-0.5 ${STATE_CLASS[d.state] ?? 'text-gray-300'}`}>{STATE_LABELS[d.state] ?? d.state}</span>
                <span className="text-gray-300">{d.reasonCategory.replace(/_/g, ' ')}</span>
                <span className="text-gray-500">{d.network} {d.reasonCode}</span>
                <span className="ml-auto font-medium text-gray-100">{fmtUsd(d.amount)}</span>
              </div>
              <div className={`mt-1 ${DEADLINE_CLASS[d.deadline] ?? 'text-gray-500'}`}>{deadlineText(d)}{d.escalated ? ' · escalated' : ''}{d.attention ? ` · needs attention (${d.attention})` : ''}</div>
            </button>
          </li>
        ))}
      </ul>
    </section>
  )
}
