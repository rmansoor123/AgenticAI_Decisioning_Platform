// src/pages/kya/KyaOperators.jsx — Operators + KYB queue (spec §10, K1; admin). KYB codes recommend; the analyst decides.
// The selected operator has one panel above the list, so its result note stays when the operator leaves the filtered list.
import { useEffect, useRef, useState } from 'react'
import { Building2 } from 'lucide-react'
import KyaReviewerBar from '../../components/kya/KyaReviewerBar'
import AnalystActionForm from '../../components/kya/AnalystActionForm'
import KyaActionNote from '../../components/kya/KyaActionNote'
import KyaLoadError from '../../components/kya/KyaLoadError'
import { kyaAdmin, hasAdminToken } from '../../components/kya/kyaApi'
import { useKyaLoad } from '../../components/kya/useKyaLoad'
import { STATUS_CLASS, ACTIONS_FOR, codesText } from '../../components/kya/kyaFormat'
import { fmtTime } from '../../components/ato/atoFormat'

const FILTERS = ['pending', 'active', 'restricted', 'suspended', 'all']

export function OperatorFacts({ d }) {
  const o = d.operator
  return (
    <>
      <div>Status <span className={`rounded px-2 py-0.5 ${STATUS_CLASS[o.status] ?? ''}`}>{o.status}</span> · KYB {o.kyb?.version}: <span className="font-semibold text-white">{o.kyb?.recommendation ?? '—'}</span> · codes {codesText(o.kyb?.codes)} · checked {fmtTime(o.kyb?.checkedAt)}</div>
      {o.pendingApproval && <div className="text-amber-300">Waiting for a second reviewer: {o.pendingApproval.action} approved by {o.pendingApproval.reviewerId} at {fmtTime(o.pendingApproval.at)}</div>}
      <div>Agents {d.agents.length} · keys {d.keys.length} ({d.keys.map(k => `${k.role === 'operator_root' ? 'root' : k.role} ${k.status}`).join(', ') || 'none'})</div>
      <ul className="space-y-1">{o.history.map((h, i) => <li key={i} className="font-mono text-gray-400">{fmtTime(h.at)} {h.action} by {h.reviewerId}{h.firstReviewerId ? ` (first ${h.firstReviewerId})` : ''} · {h.reasonCode}</li>)}</ul>
    </>
  )
}

function Detail({ operatorId, onChanged, onClose }) {
  const { data, error, loading, reload } = useKyaLoad(`/operators/${encodeURIComponent(operatorId)}`, kyaAdmin)
  const [note, setNote] = useState(null)
  const panel = useRef(null)
  useEffect(() => { panel.current?.focus() }, [])
  const o = data?.operator
  const actions = (o && ACTIONS_FOR[o.status]) || []
  // a refusal can mean the operator changed elsewhere, so every answer reloads
  const onResult = (next) => { setNote(next); if (next) { reload(); onChanged() } }
  return (
    <section ref={panel} tabIndex={-1} aria-label={`Operator ${operatorId}`} className="space-y-3 rounded-xl border border-indigo-800/60 bg-gray-950/60 p-4 text-xs text-gray-300">
      <div className="flex items-center justify-between gap-2">
        <h2 className="font-mono text-sm text-white">{operatorId}</h2>
        <button type="button" onClick={onClose} className="rounded-lg border border-gray-700 px-3 py-1 hover:bg-gray-800">Close</button>
      </div>
      <KyaActionNote note={note} />
      <KyaLoadError error={error} stale={Boolean(data)} busy={loading} onRetry={reload} />
      {!data && !error && <p className="text-gray-500">Loading…</p>}
      {actions.length > 0 && <AnalystActionForm key={o.status} actions={actions} subject={`operator ${operatorId}`} disabled={loading} pathFor={(a) => `/operators/${encodeURIComponent(operatorId)}/${a}`} onResult={onResult} />}
      {data && <OperatorFacts d={data} />}
    </section>
  )
}

export default function KyaOperators() {
  const [filter, setFilter] = useState('pending')
  const [selected, setSelected] = useState(null)
  const admin = hasAdminToken()
  const { data, error, loading, reload } = useKyaLoad(admin ? `/operators?limit=200${filter === 'all' ? '' : `&status=${filter}`}` : null, kyaAdmin)
  return (
    <div className="space-y-6">
      <div className="flex items-center gap-3">
        <Building2 aria-hidden="true" className="h-7 w-7 text-rose-400" />
        <div>
          <h1 className="text-2xl font-bold text-white">Agents (KYA) — Operators &amp; KYB queue</h1>
          <p className="text-sm text-gray-400">Operators apply with a root key and stay pending until an analyst activates them. KYB is simulated and deterministic (synthetic registry, sanctions list and domain ages); its codes only recommend. Suspension and platform key revocation are analyst-only.</p>
        </div>
      </div>
      {!admin ? <p className="text-sm text-gray-500">Operators need the admin token. Save it on the Review Queue page first.</p> : (
        <>
          <KyaReviewerBar />
          <div className="flex flex-wrap items-center gap-1">
            {FILTERS.map(f => <button key={f} type="button" aria-pressed={filter === f} onClick={() => setFilter(f)} className={`rounded-md px-2 py-1 text-xs ${filter === f ? 'bg-indigo-500/30 text-white' : 'text-gray-400 hover:text-white'}`}>{f}</button>)}
            <button type="button" disabled={loading} onClick={reload} className="ml-2 rounded-md border border-gray-700 px-2 py-1 text-xs text-gray-300 hover:bg-gray-800 disabled:opacity-50">Refresh list</button>
          </div>
          {selected && <Detail key={selected} operatorId={selected} onChanged={reload} onClose={() => setSelected(null)} />}
          <KyaLoadError error={error} stale={Boolean(data)} busy={loading} onRetry={reload} />
          {!data && !error && <p className="text-sm text-gray-500">Loading operators…</p>}
          {data && (
            <section className="overflow-x-auto rounded-xl border border-gray-800 bg-gray-900/60">
              {data.total > data.operators.length && <p className="px-3 pt-2 text-xs text-gray-500">Showing {data.operators.length} of {data.total}.</p>}
              <table className="min-w-full text-left text-xs text-gray-300">
                <thead className="text-gray-500"><tr><th scope="col" className="px-3 py-2">Operator</th><th scope="col">Status</th><th scope="col">Country</th><th scope="col">KYB</th><th scope="col">Codes</th><th scope="col">Second review</th><th scope="col">Applied</th></tr></thead>
                <tbody>
                  {data.operators.map(o => (
                    <tr key={o.operatorId} className={`border-t border-gray-800 ${selected === o.operatorId ? 'bg-indigo-500/10' : ''}`}>
                      <td className="px-3 py-2"><button type="button" aria-expanded={selected === o.operatorId} onClick={() => setSelected(selected === o.operatorId ? null : o.operatorId)} className="font-mono text-indigo-300 underline hover:text-indigo-200">{o.operatorId}</button></td>
                      <td><span className={`rounded px-2 py-0.5 ${STATUS_CLASS[o.status] ?? ''}`}>{o.status}</span></td>
                      <td>{o.country ?? '—'}</td><td>{o.kyb?.recommendation ?? '—'}</td><td className="font-mono">{codesText(o.kyb?.codes)}</td>
                      <td>{o.pendingApproval ? `${o.pendingApproval.action}: waiting (first ${o.pendingApproval.reviewerId})` : '—'}</td><td>{fmtTime(o.createdAt)}</td>
                    </tr>
                  ))}
                  {data.operators.length === 0 && <tr><td colSpan={7} className="px-3 py-4 text-gray-500">No operators with this status.</td></tr>}
                </tbody>
              </table>
            </section>
          )}
        </>
      )}
    </div>
  )
}
