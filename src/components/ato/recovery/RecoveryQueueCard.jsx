// Recovery queue (admin): cases by status, and opening a case for a seller (the opener becomes the first reviewer).
import { useEffect, useState } from 'react'
import { ListChecks } from 'lucide-react'
import { recoveryRequest } from '../atoApi'
import { reviewerHeaders } from '../../trust-safety/adminToken'
import { recoveryErrorText } from '../atoFormat'

const STATUS = ['', 'OPEN', 'IN_REVIEW', 'RESOLVED']
export default function RecoveryQueueCard({ refresh, selected, onSelect, onOpened }) {
  const [status, setStatus] = useState('')
  const [cases, setCases] = useState(null)
  const [error, setError] = useState(null)
  const [sellerId, setSellerId] = useState('')
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    let live = true
    recoveryRequest(`/cases?hours=720&limit=100${status ? `&status=${status}` : ''}`, { admin: true })
      .then(d => { if (live) { setCases(d.cases); setError(null) } })
      .catch(e => { if (live) setError(e.adminRequired ? 'The admin token was rejected (set it on the Review Queue page).' : recoveryErrorText(e.message)) })
    return () => { live = false }
  }, [status, refresh])
  const open = async () => {
    setBusy(true); setError(null)
    try {
      const c = await recoveryRequest('/cases', { method: 'POST', admin: true, headers: reviewerHeaders(), body: { sellerId: sellerId.trim() } })
      setSellerId('')
      onOpened(c.caseId)
    } catch (e) { setError(e.reviewerRequired ? recoveryErrorText('reviewer_required') : recoveryErrorText(e.message)) } finally { setBusy(false) }
  }
  return (
    <section className="rounded-xl border border-gray-800 bg-gray-900/60 p-4">
      <h2 className="mb-3 flex items-center gap-2 text-sm font-semibold uppercase tracking-wide text-gray-400"><ListChecks className="h-4 w-4" />Recovery queue</h2>
      <div className="mb-3 flex flex-wrap gap-2 text-xs">
        <select aria-label="Status" value={status} onChange={e => setStatus(e.target.value)} className="rounded-lg border border-gray-700 bg-gray-950 px-2 py-1 text-gray-100">
          {STATUS.map(s => <option key={s} value={s}>{s || 'All statuses'}</option>)}
        </select>
        <input aria-label="Seller id" value={sellerId} onChange={e => setSellerId(e.target.value)} placeholder="SLR-…" className="rounded-lg border border-gray-700 bg-gray-950 px-2 py-1 font-mono text-gray-100" />
        <button type="button" disabled={busy || !sellerId.trim()} onClick={open} className="rounded-lg bg-indigo-600 px-3 py-1 font-medium text-white hover:bg-indigo-500 disabled:opacity-40">Open case</button>
      </div>
      {error && <p className="mb-2 text-xs text-red-300">{error}</p>}
      {cases && cases.length === 0 && <p className="text-sm text-gray-500">No recovery cases.</p>}
      <ul className="space-y-1">
        {(cases || []).map(c => (
          <li key={c.caseId}>
            <button type="button" onClick={() => onSelect(c.caseId)} className={`w-full rounded-lg border px-3 py-2 text-left text-xs ${selected === c.caseId ? 'border-indigo-500 bg-indigo-500/10' : 'border-gray-800 hover:bg-gray-800/60'}`}>
              <div className="flex justify-between font-mono text-gray-200"><span>{c.caseId}</span><span>{c.status}</span></div>
              <div className="mt-0.5 flex justify-between text-gray-500"><span className="font-mono">{c.sellerId}</span><span>{c.step}{c.outcome ? ` · ${c.outcome}` : ''}{c.fundsLost ? ' · funds lost' : ''}</span></div>
            </button>
          </li>
        ))}
      </ul>
    </section>
  )
}
