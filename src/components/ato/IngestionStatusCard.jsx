// src/components/ato/IngestionStatusCard.jsx — Kafka auth.events ingestion and simulator schedule (open, counts only).
import { useEffect, useState } from 'react'
import { Radio } from 'lucide-react'
import { atoRequest } from './atoApi'

export default function IngestionStatusCard() {
  const [status, setStatus] = useState(null)
  const [error, setError] = useState(null)
  useEffect(() => {
    let live = true
    const load = () => atoRequest('/status').then(s => { if (live) { setStatus(s); setError(null) } }).catch(e => { if (live) setError(e.message) })
    load()
    const t = setInterval(load, 10000)
    return () => { live = false; clearInterval(t) }
  }, [])
  const ing = status?.ingestion
  const sch = status?.scheduler
  return (
    <section className="rounded-xl border border-gray-800 bg-gray-900/60 p-4">
      <h2 className="mb-2 flex items-center gap-2 text-sm font-semibold uppercase tracking-wide text-gray-400"><Radio className="h-4 w-4" />Ingestion</h2>
      {error && <p className="text-xs text-red-300">{error}</p>}
      {ing && !ing.enabled && <p className="text-sm text-amber-300">Ingestion off: {String(ing.reason)}</p>}
      {ing?.enabled && (
        <div className="grid grid-cols-2 gap-3 text-sm sm:grid-cols-3 lg:grid-cols-6">
          {[['Received', ing.received], ['Ingested', ing.ingested], ['Duplicates', ing.duplicates], ['Rejected', ing.rejected], ['Failed', ing.failed], ['Scoring p95', ing.latencyMs?.p95 == null ? '—' : `${ing.latencyMs.p95} ms`]].map(([k, v]) => (
            <div key={k} className="rounded-lg bg-gray-800/60 p-3">
              <div className="text-xs text-gray-500">{k}</div>
              <div className={`text-lg font-semibold tabular-nums ${k === 'Failed' && v > 0 ? 'text-orange-300' : 'text-white'}`}>{v ?? 0}</div>
            </div>
          ))}
        </div>
      )}
      {ing?.enabled && <p className="mt-2 text-xs text-gray-500">Topic {String(ing.topic)} · group {String(ing.groupId)} · last event {String(ing.lastEventTs ?? '—')}{ing.lastFailureCode ? ` · last failure ${String(ing.lastFailureCode)}` : ''}</p>}
      {sch && <p className="mt-1 text-xs text-gray-500">Simulator schedule: {sch.enabled ? `on, every ${Math.round((sch.intervalMs || 0) / 60000)} min (${sch.ticks ?? 0} ticks${sch.lastError ? `, last error ${String(sch.lastError)}` : ''})` : `off (${String(sch.reason)})`}</p>}
      {status?.prevention && <p className="mt-1 text-xs text-gray-500">Prevention: {status.prevention.enabled ? `on (${String(status.prevention.posture ?? 'registry')}) · ${status.prevention.wouldHave ?? 0} would-have · ${status.prevention.applied ?? 0} applied · reviews ${status.prevention.reviews?.done ?? 0} done / ${status.prevention.reviews?.skipped ?? 0} skipped` : `off (${String(status.prevention.reason)})`}</p>}      <p className="mt-2 text-xs text-gray-500">ATO action policies start in shadow (would-have records only); only the operator promotes them.</p>
    </section>
  )
}
