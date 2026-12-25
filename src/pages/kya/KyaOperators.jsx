// src/pages/kya/KyaOperators.jsx — Operators + KYB queue (spec §10, K1; admin). KYB codes recommend; the analyst decides.
// The selected operator has one panel above the list. Actions and their answers belong to the page (kyaActions.js), so they
// survive a closed panel and an operator that left the filtered list.
import { useEffect, useRef, useState } from 'react'
import { Building2 } from 'lucide-react'
import KyaReviewerBar from '../../components/kya/KyaReviewerBar'
import AnalystActionForm from '../../components/kya/AnalystActionForm'
import KyaActionNotes from '../../components/kya/KyaActionNote'
import KyaPager from '../../components/kya/KyaPager'
import KyaLoadError from '../../components/kya/KyaLoadError'
import ReputationCard from '../../components/kya/ReputationCard'
import { kyaAdmin, kyaAnalystAction, hasAdminToken } from '../../components/kya/kyaApi'
import { useKyaLoad } from '../../components/kya/useKyaLoad'
import { useKyaActions } from '../../components/kya/kyaActions'
import { STATUS_CLASS, ACTIONS_FOR, ACTION_LABELS, CONFIRM_TEXT, codesText, actionResultText, operatorsPath, keyBadge } from '../../components/kya/kyaFormat'
import { fmtTime } from '../../components/ato/atoFormat'

const FILTERS = ['pending', 'active', 'restricted', 'suspended', 'all']

export function OperatorFacts({ d }) {
  const o = d.operator
  return (
    <>
      <div>Status <span className={`rounded px-2 py-0.5 ${STATUS_CLASS[o.status] ?? ''}`}>{o.status}</span> · KYB {o.kyb?.version}: <span className="font-semibold text-white">{o.kyb?.recommendation ?? '—'}</span> · codes {codesText(o.kyb?.codes)} · checked {fmtTime(o.kyb?.checkedAt)}</div>
      {o.pendingApproval && <div className="text-amber-300">Waiting for a second reviewer: {o.pendingApproval.action} approved by {o.pendingApproval.reviewerId} at {fmtTime(o.pendingApproval.at)}</div>}
      <div>Agents {d.agents.length} · keys {d.keys.length} ({d.keys.map(k => `${k.role === 'operator_root' ? 'root' : k.role} ${k.status}${keyBadge(k).note ? ` ${keyBadge(k).note}` : ''}`).join(', ') || 'none'})</div>
      <ul className="space-y-1">{o.history.map((h, i) => <li key={i} className="font-mono text-gray-400">{fmtTime(h.at)} {h.action} by {h.reviewerId}{h.firstReviewerId ? ` (first ${h.firstReviewerId})` : ''} · {h.reasonCode}</li>)}</ul>
    </>
  )
}

function Detail({ operatorId, version, running, onAction, onClose }) {
  const { data, error, loading, reload } = useKyaLoad(`/operators/${encodeURIComponent(operatorId)}`, kyaAdmin, version)
  const panel = useRef(null)
  useEffect(() => { panel.current?.focus() }, [])
  const o = data?.operator
  const actions = (o && ACTIONS_FOR[o.status]) || []
  const rootKeys = data ? data.keys.filter(k => k.role === 'operator_root' && k.status !== 'revoked') : []
  const subject = `operator ${operatorId}`
  const act = (action, reason) => onAction(operatorId, {
    label: ACTION_LABELS[action], subject,
    request: () => kyaAnalystAction(`/operators/${encodeURIComponent(operatorId)}/${action}`, reason),
    describe: (result) => actionResultText(action, result)
  })
  const revokeRoot = (keyRef, reason) => onAction(`${operatorId}/${keyRef}`, {
    group: operatorId, label: ACTION_LABELS.revoke, subject: `${subject}, root key ${keyRef}`,
    request: () => kyaAnalystAction(`/keys/${encodeURIComponent(keyRef)}/revoke`, reason),
    describe: (result) => actionResultText('revoke', result)
  })
  return (
    <section ref={panel} tabIndex={-1} aria-label={`Operator ${operatorId}`} className="space-y-3 rounded-xl border border-indigo-800/60 bg-gray-950/60 p-4 text-xs text-gray-300">
      <div className="flex items-center justify-between gap-2">
        <h2 className="font-mono text-sm text-white">{operatorId}</h2>
        <button type="button" onClick={onClose} className="rounded-lg border border-gray-700 px-3 py-1 hover:bg-gray-800">Close</button>
      </div>
      <KyaLoadError error={error} stale={Boolean(data)} busy={loading} onRetry={reload} />
      {!data && !error && <p className="text-gray-500">Loading…</p>}
      {actions.length > 0 && <AnalystActionForm key={o.status} actions={actions} subject={subject} running={running} disabled={loading} onSubmit={act} />}
      {rootKeys.map(k => <AnalystActionForm key={k.keyRef} actions={['revoke']} subject={`root key ${k.keyRef}`} confirmText={CONFIRM_TEXT.revokeRoot} running={running} disabled={loading} onSubmit={(_action, reason) => revokeRoot(k.keyRef, reason)} />)}
      {data && <OperatorFacts d={data} />}
      <ReputationCard operatorId={operatorId} version={version} />
    </section>
  )
}

export default function KyaOperators() {
  const [filter, setFilter] = useState('pending')
  const [offset, setOffset] = useState(0)
  const [selected, setSelected] = useState(null)
  const admin = hasAdminToken()
  const { data, error, loading, reload } = useKyaLoad(admin ? operatorsPath(filter, offset) : null, kyaAdmin)
  const { records, run, dismiss } = useKyaActions()
  const filters = useRef(null)
  // a refusal can mean the operator changed elsewhere, so every answer reloads the list (and, by `version`, the panel)
  const onAction = async (key, job) => { if (await run(key, job)) reload() }
  const mine = Object.values(records).filter(r => r.group === selected)
  // back to the button that opened the panel; to the chosen filter when that operator left the list
  const close = () => {
    const opener = document.getElementById(`kya-open-${selected}`) ?? filters.current?.querySelector('[aria-pressed="true"]')
    setSelected(null)
    opener?.focus()
  }
  const total = data ? data.total ?? data.pending : 0
  return (
    <div className="space-y-6">
      <div className="flex items-center gap-3">
        <Building2 aria-hidden="true" className="h-7 w-7 text-rose-400" />
        <div>
          <h1 className="text-2xl font-bold text-white">Agents (KYA) — Operators &amp; KYB queue</h1>
          <p className="text-sm text-gray-400">Operators apply with a root key and stay pending until an analyst activates them. KYB is simulated and deterministic (synthetic registry, sanctions list and domain ages); its codes only recommend. Suspension, and platform revocation of agent keys (Agents &amp; Keys) and root keys (in the operator panel), are analyst-only. Reinstatement undoes a suspension; a revocation is permanent.</p>
        </div>
      </div>
      {!admin ? <p className="text-sm text-gray-500">Operators need the admin token. Save it on the Review Queue page first.</p> : (
        <>
          <KyaReviewerBar />
          <div ref={filters} className="flex flex-wrap items-center gap-1">
            {FILTERS.map(f => <button key={f} type="button" aria-pressed={filter === f} onClick={() => { setFilter(f); setOffset(0) }} className={`rounded-md px-2 py-1 text-xs ${filter === f ? 'bg-indigo-500/30 text-white' : 'text-gray-400 hover:text-white'}`}>{f}</button>)}
            <button type="button" disabled={loading} onClick={reload} className="ml-2 rounded-md border border-gray-700 px-2 py-1 text-xs text-gray-300 hover:bg-gray-800 disabled:opacity-50">Refresh list</button>
          </div>
          <KyaActionNotes records={records} onDismiss={dismiss} />
          {selected && <Detail key={selected} operatorId={selected} version={mine.reduce((n, r) => n + r.settled, 0)} running={mine.find(r => r.running)?.running ?? null} onAction={onAction} onClose={close} />}
          <KyaLoadError error={error} stale={Boolean(data)} busy={loading} onRetry={reload} />
          {!data && !error && <p className="text-sm text-gray-500">Loading operators…</p>}
          {data && (
            <section className="overflow-x-auto rounded-xl border border-gray-800 bg-gray-900/60">
              {filter === 'pending' && <p className="px-3 pt-2 text-xs text-gray-500">Longest wait first.{total > data.operators.length ? ` Showing the ${data.operators.length} longest waiting of ${total}.` : ''}</p>}
              <table className="min-w-full text-left text-xs text-gray-300">
                <thead className="text-gray-500"><tr><th scope="col" className="px-3 py-2">Operator</th><th scope="col">Status</th><th scope="col">Country</th><th scope="col">KYB</th><th scope="col">Codes</th><th scope="col">Second review</th><th scope="col">Applied</th></tr></thead>
                <tbody>
                  {data.operators.map(o => (
                    <tr key={o.operatorId} className={`border-t border-gray-800 ${selected === o.operatorId ? 'bg-indigo-500/10' : ''}`}>
                      <td className="px-3 py-2"><button type="button" id={`kya-open-${o.operatorId}`} aria-expanded={selected === o.operatorId} onClick={() => setSelected(selected === o.operatorId ? null : o.operatorId)} className="font-mono text-indigo-300 underline hover:text-indigo-200">{o.operatorId}</button></td>
                      <td><span className={`rounded px-2 py-0.5 ${STATUS_CLASS[o.status] ?? ''}`}>{o.status}</span></td>
                      <td>{o.country ?? '—'}</td><td>{o.kyb?.recommendation ?? '—'}</td><td className="font-mono">{codesText(o.kyb?.codes)}</td>
                      <td>{o.pendingApproval ? `${o.pendingApproval.action}: waiting (first ${o.pendingApproval.reviewerId})` : '—'}</td><td>{fmtTime(o.createdAt)}</td>
                    </tr>
                  ))}
                  {data.operators.length === 0 && <tr><td colSpan={7} className="px-3 py-4 text-gray-500">{offset > 0 ? 'No operators on this page.' : 'No operators with this status.'}</td></tr>}
                </tbody>
              </table>
            </section>
          )}
          {filter !== 'pending' && <KyaPager key={filter} offset={offset} shown={data?.operators.length} total={data?.total} onPage={setOffset} />}
        </>
      )}
    </div>
  )
}
