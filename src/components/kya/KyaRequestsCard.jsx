// src/components/kya/KyaRequestsCard.jsx — the signed-request log (admin; codes only). A row without a keyRef was refused
// before the key's holder was established: its key id is only what the caller claimed, and is labelled so.
import { useState } from 'react'
import { ScrollText } from 'lucide-react'
import { kyaAdmin } from './kyaApi'
import { useKyaLoad } from './useKyaLoad'
import KyaLoadError from './KyaLoadError'
import { VERDICT_CLASS, codesText, emptyRequestsText } from './kyaFormat'
import { fmtTime } from '../ato/atoFormat'

const WINDOWS = [[1, '1 h'], [24, '24 h'], [168, '7 d'], [720, '30 d']]
const VERDICTS = ['all', ...Object.keys(VERDICT_CLASS)]

export function RequestsTable({ rows, verdict = 'all' }) {
  return (
    <table className="min-w-full text-left text-xs text-gray-300">
      <thead className="text-gray-500"><tr><th scope="col" className="py-2 pr-3">At</th><th scope="col" className="pr-3">Route</th><th scope="col" className="pr-3">Verdict</th><th scope="col" className="pr-3">Codes</th><th scope="col" className="pr-3">Key</th><th scope="col" className="pr-3">Agent</th><th scope="col">HTTP</th></tr></thead>
      <tbody>
        {rows.map(r => (
          <tr key={r.requestId} className="border-t border-gray-800">
            <td className="py-1 pr-3">{fmtTime(r.ts)}</td><td className="pr-3 font-mono">{r.route}</td>
            <td className={`pr-3 ${VERDICT_CLASS[r.verdict] ?? ''}`}>{r.verdict}</td><td className="pr-3 font-mono">{codesText(r.codes)}</td>
            <td className="pr-3">{r.keyRef ? <span className="font-mono">{r.keyRef}</span> : r.claimedKeyId ? <><span className="break-all font-mono text-gray-400">{r.claimedKeyId}</span> <span className="text-amber-300">claimed, not verified</span></> : '—'}</td>
            <td className="pr-3 font-mono">{r.agentId ?? '—'}</td><td>{r.httpStatus ?? '—'}</td>
          </tr>
        ))}
        {rows.length === 0 && <tr><td colSpan={7} className="py-4 text-gray-500">{emptyRequestsText(verdict)}</td></tr>}
      </tbody>
    </table>
  )
}

export default function KyaRequestsCard() {
  const [hours, setHours] = useState(24)
  const [verdict, setVerdict] = useState('all')
  const { data, error, loading, reload } = useKyaLoad(`/requests?hours=${hours}&limit=100${verdict === 'all' ? '' : `&verdict=${verdict}`}`, kyaAdmin)
  return (
    <section className="space-y-3 rounded-xl border border-gray-800 bg-gray-900/60 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="flex items-center gap-2 text-sm font-semibold uppercase tracking-wide text-gray-400"><ScrollText aria-hidden="true" className="h-4 w-4" />Signed requests</h2>
        <div className="flex flex-wrap items-center gap-1">
          {WINDOWS.map(([h, label]) => <button key={h} type="button" aria-pressed={hours === h} onClick={() => setHours(h)} className={`rounded-md px-2 py-1 text-xs ${hours === h ? 'bg-indigo-500/30 text-white' : 'text-gray-400 hover:text-white'}`}>{label}</button>)}
          <select aria-label="Verdict" value={verdict} onChange={e => setVerdict(e.target.value)} className="rounded-md border border-gray-700 bg-gray-950 px-2 py-1 text-xs text-gray-200">{VERDICTS.map(v => <option key={v} value={v}>{v === 'all' ? 'all verdicts' : v}</option>)}</select>
          <button type="button" disabled={loading} onClick={reload} className="rounded-md px-2 py-1 text-xs text-gray-400 hover:text-white disabled:opacity-50">Refresh requests</button>
        </div>
      </div>
      <KyaLoadError error={error} stale={Boolean(data)} busy={loading} onRetry={reload} />
      {!data && !error && <p className="text-xs text-gray-500">Loading…</p>}
      {data && (
        <div className="overflow-x-auto">
          {data.truncated && <p className="mb-2 text-xs text-amber-300">Only the newest requests of this window were read (truncated).</p>}
          {data.total > data.requests.length && <p className="mb-2 text-xs text-gray-500">Showing {data.requests.length} of {data.total}.</p>}
          <RequestsTable rows={data.requests} verdict={verdict} />
        </div>
      )}
    </section>
  )
}
