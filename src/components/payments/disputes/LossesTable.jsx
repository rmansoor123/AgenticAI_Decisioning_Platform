// Loss rows (admin): payments ids, amounts, source, basis, attribution, posting status; ATO rows show the subject kind only.
import { useEffect, useState } from 'react'
import { ListOrdered } from 'lucide-react'
import { paymentsRequest } from '../paymentsApi'
import { errorText, fmtUsd, fmtTime } from '../paymentsFormat'
import { SOURCE_LABELS, BASIS_LABELS, query } from './disputesFormat'

export default function LossesTable({ hours, refresh }) {
  const [source, setSource] = useState('all')
  const [data, setData] = useState(null)
  const [error, setError] = useState(null)
  useEffect(() => {
    let live = true
    paymentsRequest(`/losses${query({ hours, source, limit: 200 })}`, { admin: true }).then(x => { if (live) { setData(x); setError(null) } }).catch(e => { if (live) setError(errorText(e)) })
    return () => { live = false }
  }, [hours, source, refresh])
  return (
    <section className="rounded-xl border border-gray-800 bg-gray-900/60 p-4">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h2 className="flex items-center gap-2 text-sm font-semibold uppercase tracking-wide text-gray-400"><ListOrdered className="h-4 w-4" />Loss records</h2>
        <select aria-label="Source" value={source} onChange={e => setSource(e.target.value)} className="rounded-md border border-gray-700 bg-gray-950 px-2 py-1 text-xs text-gray-200">
          <option value="all">all sources</option>{Object.entries(SOURCE_LABELS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
        </select>
      </div>
      {error && <p className="text-xs text-red-300">{error}</p>}
      {data && data.losses.length === 0 && <p className="text-sm text-gray-500">No losses in this window.</p>}
      {data && data.losses.length > 0 && (
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="text-gray-500"><tr><th className="py-1">Time</th><th>Source</th><th>Basis</th><th className="text-right">Amount</th><th>Reason</th><th>Band</th><th>Top factor</th><th>Liability</th><th>Posting</th><th>Reviewer</th><th>Reference</th></tr></thead>
            <tbody className="text-gray-300">
              {data.losses.map(l => (
                <tr key={l.lossId} className="border-t border-gray-800">
                  <td className="py-1">{fmtTime(l.ts)}</td><td>{SOURCE_LABELS[l.source] ?? l.source}</td><td>{BASIS_LABELS[l.basis] ?? l.basis}</td><td className="text-right">{fmtUsd(l.amountUsd)}</td>
                  <td>{l.attribution.reasonCategory ?? l.analystReason ?? '—'}</td><td>{l.attribution.band ?? '—'}</td><td>{l.attribution.topFactor ?? '—'}</td><td>{l.attribution.carrier ?? '—'}</td>
                  <td>{l.postingStatus ?? (l.source === 'ato_funds_lost' ? 'ATO (no posting)' : '—')}</td><td>{l.reviewerId ?? '—'}</td>
                  <td className="font-mono text-gray-500">{l.disputeId ?? l.checkoutId ?? (l.subjectKind ? `${l.subjectKind} · ${l.caseRef ?? ''}` : '—')}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  )
}
