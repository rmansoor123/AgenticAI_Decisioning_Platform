// src/components/payments/PaymentsStatusCard.jsx — ingestion status (open, whitelisted counts and codes; never a key).
import { useEffect, useState } from 'react'
import { Activity } from 'lucide-react'
import { paymentsRequest } from './paymentsApi'
import { errorText } from './paymentsFormat'

const Stat = ({ label, children }) => <div className="rounded-lg bg-gray-800/60 p-3"><div className="text-xs text-gray-500">{label}</div><div className="tabular-nums text-white">{children}</div></div>

export default function PaymentsStatusCard() {
  const [status, setStatus] = useState(null)
  const [error, setError] = useState(null)
  useEffect(() => {
    let live = true
    paymentsRequest('/status').then(d => { if (live) setStatus(d.ingestion) }).catch(e => { if (live) setError(errorText(e)) })
    return () => { live = false }
  }, [])
  const s = status
  return (
    <section className="rounded-xl border border-gray-800 bg-gray-900/60 p-4">
      <h2 className="mb-3 flex items-center gap-2 text-sm font-semibold uppercase tracking-wide text-gray-400"><Activity className="h-4 w-4" />Ingestion</h2>
      {error && <p className="text-xs text-red-300">{error}</p>}
      {s && (
        <div className="grid grid-cols-2 gap-3 text-sm sm:grid-cols-4">
          <Stat label="State"><span className={s.enabled ? 'text-emerald-300' : 'text-amber-300'}>{s.enabled ? 'on' : 'off'}</span>{!s.enabled && <span className="ml-1 font-mono text-xs text-gray-300">{s.reason ?? 'unknown'}</span>}</Stat>
          <Stat label="Checkouts / issuer results">{s.ingested ?? 0} / {s.issuerIngested ?? 0}</Stat>
          <Stat label="Rejected / failed">{s.rejected ?? 0} / {s.failed ?? 0}</Stat>
          <Stat label="Scoring p50 / p95">{s.latencyMs?.p50 ?? '—'} / {s.latencyMs?.p95 ?? '—'} ms</Stat>
          <p className="col-span-full text-xs text-gray-500">
            ATO linkage unavailable {s.linkageUnavailable ?? 0} · issuer results dropped on mismatch {s.issuer_mismatch_dropped ?? 0} · risk events {s.riskEvents ?? 0}{s.riskEventsCapped ? ` (capped ${s.riskEventsCapped})` : ''}
            {s.statusError ? ` · status error ${s.statusError}` : ''}{s.lastFailureCode ? ` · last failure ${s.lastFailureCode}` : ''}
          </p>
        </div>
      )}
    </section>
  )
}
