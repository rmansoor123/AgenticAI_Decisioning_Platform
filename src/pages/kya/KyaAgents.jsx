// src/pages/kya/KyaAgents.jsx — Agents & Keys (spec §10, K1; admin). Keys show their reference, role, status and validity;
// public keys only on the admin key directory. Platform revocation is analyst-only. The signed-request log is below.
import { useState } from 'react'
import { KeySquare } from 'lucide-react'
import KyaReviewerBar from '../../components/kya/KyaReviewerBar'
import AnalystActionForm from '../../components/kya/AnalystActionForm'
import KyaActionNote from '../../components/kya/KyaActionNote'
import KyaLoadError from '../../components/kya/KyaLoadError'
import KyaRequestsCard from '../../components/kya/KyaRequestsCard'
import { kyaAdmin, hasAdminToken } from '../../components/kya/kyaApi'
import { useKyaLoad } from '../../components/kya/useKyaLoad'
import { STATUS_CLASS } from '../../components/kya/kyaFormat'
import { fmtTime } from '../../components/ato/atoFormat'

const validity = (k) => `${fmtTime(k.validFrom)} → ${fmtTime(k.validTo)}${k.overlapUntil ? ` (overlap until ${fmtTime(k.overlapUntil)})` : ''}${k.revokedAt ? ` · revoked ${fmtTime(k.revokedAt)} by ${k.revokedBy} (${k.revocationReason})` : ''}`

export function AgentsTable({ agents, disabled = false, onResult }) {
  return (
    <table className="min-w-full text-left text-xs text-gray-300">
      <thead className="text-gray-500"><tr><th scope="col" className="px-3 py-2">Agent</th><th scope="col">Operator</th><th scope="col">Purpose</th><th scope="col">Categories</th><th scope="col">Key</th><th scope="col">Status</th><th scope="col">Valid</th><th scope="col">Action</th></tr></thead>
      <tbody>
        {agents.flatMap(a => (a.keys.length ? a.keys : [null]).map((k, i) => (
          <tr key={`${a.agentId}-${k?.keyRef ?? 'none'}`} className="border-t border-gray-800">
            <td className="px-3 py-2 font-mono">{i === 0 ? a.agentId : <span className="sr-only">{a.agentId}</span>}</td><td className="font-mono">{i === 0 ? a.operatorId : ''}</td>
            <td>{i === 0 ? a.purpose : ''}</td><td>{i === 0 ? a.categories.join(', ') : ''}</td>
            <td className="font-mono">{k?.keyRef ?? '—'}</td>
            <td>{k ? <span className={`rounded px-2 py-0.5 ${STATUS_CLASS[k.status] ?? ''}`}>{k.status}</span> : '—'}</td>
            <td>{k ? validity(k) : '—'}</td>
            <td>{k && k.status !== 'revoked' ? <AnalystActionForm actions={['revoke']} subject={`key ${k.keyRef}`} disabled={disabled} pathFor={() => `/keys/${encodeURIComponent(k.keyRef)}/revoke`} onResult={onResult} /> : null}</td>
          </tr>
        )))}
        {agents.length === 0 && <tr><td colSpan={8} className="px-3 py-4 text-gray-500">No active agents.</td></tr>}
      </tbody>
    </table>
  )
}

export default function KyaAgents() {
  const admin = hasAdminToken()
  const { data, error, loading, reload } = useKyaLoad(admin ? '/agents?limit=200' : null, kyaAdmin)
  const [note, setNote] = useState(null)
  // the note lives here: a revoked key's form is gone after the reload
  const onResult = (next) => { setNote(next); if (next) reload() }
  return (
    <div className="space-y-6">
      <div className="flex items-center gap-3">
        <KeySquare aria-hidden="true" className="h-7 w-7 text-rose-400" />
        <div>
          <h1 className="text-2xl font-bold text-white">Agents (KYA) — Agents &amp; Keys</h1>
          <p className="text-sm text-gray-400">Each agent signs with Ed25519 keys its operator registered. A rotated key keeps working only inside its overlap window; a revoked key stops at once. Verification uses the key status at the request's created time.</p>
        </div>
      </div>
      {!admin ? <p className="text-sm text-gray-500">Agents and keys need the admin token. Save it on the Review Queue page first.</p> : (
        <>
          <KyaReviewerBar />
          <button type="button" disabled={loading} onClick={reload} className="rounded-md border border-gray-700 px-2 py-1 text-xs text-gray-300 hover:bg-gray-800 disabled:opacity-50">Refresh agents</button>
          <KyaActionNote note={note} />
          <KyaLoadError error={error} stale={Boolean(data)} busy={loading} onRetry={reload} />
          {!data && !error && <p className="text-sm text-gray-500">Loading agents…</p>}
          {data && (
            <section className="overflow-x-auto rounded-xl border border-gray-800 bg-gray-900/60">
              {data.total > data.agents.length && <p className="px-3 pt-2 text-xs text-gray-500">Showing {data.agents.length} of {data.total}.</p>}
              <AgentsTable agents={data.agents} disabled={loading} onResult={onResult} />
            </section>
          )}
          <KyaRequestsCard />
        </>
      )}
    </div>
  )
}
