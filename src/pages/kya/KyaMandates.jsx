// src/pages/kya/KyaMandates.jsx — Mandates (spec §10, K1; admin, masked principal). Principals sign the scope; each agent
// checkout reserves against the cumulative cap under a lock; a principal can revoke at once. `expired` is the server's.
import { useState } from 'react'
import { FileSignature } from 'lucide-react'
import KyaLoadError from '../../components/kya/KyaLoadError'
import KyaPager from '../../components/kya/KyaPager'
import { kyaAdmin, hasAdminToken } from '../../components/kya/kyaApi'
import { useKyaLoad } from '../../components/kya/useKyaLoad'
import { STATUS_CLASS, fmtCents, spentRatio, scopeText, PAGE_SIZE } from '../../components/kya/kyaFormat'
import { fmtTime } from '../../components/ato/atoFormat'

const FILTERS = ['active', 'revoked', 'expired']

export function MandatesTable({ rows, status }) {
  return (
    <table className="min-w-full text-left text-xs text-gray-300">
      <thead className="text-gray-500"><tr><th scope="col" className="px-3 py-2">Mandate</th><th scope="col">Principal</th><th scope="col">Agent</th><th scope="col">Status</th><th scope="col">Per purchase</th><th scope="col">Spent / cap</th><th scope="col">Scope</th><th scope="col">Expires</th></tr></thead>
      <tbody>
        {rows.map(m => (
          <tr key={m.mandateId} className="border-t border-gray-800">
            <td className="px-3 py-2 font-mono">{m.mandateId}</td><td className="font-mono">{m.principal ?? '—'}</td><td className="font-mono">{m.agentId}</td>
            <td><span className={`rounded px-2 py-0.5 ${STATUS_CLASS[m.status] ?? ''}`}>{m.status}</span>{m.revokedAt && <span className="ml-1 text-gray-500">{fmtTime(m.revokedAt)}</span>}</td>
            <td>{fmtCents(m.scope.perPurchaseCapCents, m.scope.currency)}</td>
            <td><div className="flex items-center gap-2"><div aria-hidden="true" className="h-1.5 w-24 rounded bg-gray-800"><div className="h-1.5 rounded bg-indigo-400" style={{ width: `${Math.round(spentRatio(m.spentCents, m.scope.cumulativeCapCents) * 100)}%` }} /></div><span className="tabular-nums">{fmtCents(m.spentCents, m.scope.currency)} / {fmtCents(m.scope.cumulativeCapCents, m.scope.currency)}</span></div></td>
            <td>{scopeText(m.scope)}</td>
            <td>{fmtTime(m.expiresAt)}</td>
          </tr>
        ))}
        {rows.length === 0 && <tr><td colSpan={8} className="px-3 py-4 text-gray-500">No {status} mandates on this page.</td></tr>}
      </tbody>
    </table>
  )
}

export default function KyaMandates() {
  const [status, setStatus] = useState('active')
  const [offset, setOffset] = useState(0)
  const admin = hasAdminToken()
  const { data, error, loading, reload } = useKyaLoad(admin ? `/mandates?status=${status}&limit=${PAGE_SIZE}&offset=${offset}` : null, kyaAdmin)
  return (
    <div className="space-y-6">
      <div className="flex items-center gap-3">
        <FileSignature aria-hidden="true" className="h-7 w-7 text-rose-400" />
        <div>
          <h1 className="text-2xl font-bold text-white">Agents (KYA) — Mandates</h1>
          <p className="text-sm text-gray-400">Principal-signed spending mandates (simulated passkeys). Principals are shown masked; a scope lists categories, a number of counterparties, or both (every list must match). A reservation counts as spent until its checkout is declined or not authorised; then it is released. One without an outcome stays held.</p>
        </div>
      </div>
      {!admin ? <p className="text-sm text-gray-500">Mandates need the admin token. Save it on the Review Queue page first.</p> : (
        <>
          <div className="flex flex-wrap items-center gap-1">
            {FILTERS.map(s => <button key={s} type="button" aria-pressed={status === s} onClick={() => { setStatus(s); setOffset(0) }} className={`rounded-md px-2 py-1 text-xs ${status === s ? 'bg-indigo-500/30 text-white' : 'text-gray-400 hover:text-white'}`}>{s}</button>)}
            <button type="button" disabled={loading} onClick={reload} className="ml-2 rounded-md border border-gray-700 px-2 py-1 text-xs text-gray-300 hover:bg-gray-800 disabled:opacity-50">Refresh mandates</button>
          </div>
          <KyaLoadError error={error} stale={Boolean(data)} busy={loading} onRetry={reload} />
          {!data && !error && <p className="text-sm text-gray-500">Loading mandates…</p>}
          {data && (
            <section className="overflow-x-auto rounded-xl border border-gray-800 bg-gray-900/60">
              <MandatesTable rows={data.mandates} status={data.status} />
            </section>
          )}
          <KyaPager key={status} offset={offset} shown={data?.mandates.length} total={data?.total} onPage={setOffset} />
        </>
      )}
    </div>
  )
}
