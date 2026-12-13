// src/components/ato/LegacyEvaluationsCard.jsx — agent evaluations from the ATO Live page (GET /api/ato, spec §9 fix 3).
import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { History } from 'lucide-react'
import { legacyAtoRequest } from './atoApi'

export default function LegacyEvaluationsCard() {
  const [stats, setStats] = useState(null)
  const [rows, setRows] = useState(null)
  const [error, setError] = useState(null)
  useEffect(() => {
    let live = true
    Promise.all([legacyAtoRequest('/stats'), legacyAtoRequest('?limit=20')])
      .then(([s, r]) => { if (live) { setStats(s); setRows(r) } })
      .catch(e => { if (live) setError(e.message) })
    return () => { live = false }
  }, [])
  return (
    <section className="rounded-xl border border-gray-800 bg-gray-900/60 p-4">
      <div className="mb-2 flex items-center justify-between">
        <h2 className="flex items-center gap-2 text-sm font-semibold uppercase tracking-wide text-gray-400"><History className="h-4 w-4" />ATO Live evaluations</h2>
        <Link to="/ato/live" className="text-xs text-indigo-300 hover:underline">Open Live ATO Detection</Link>
      </div>
      {error && <p className="text-xs text-red-300">{error}</p>}
      {stats && (
        <p className="mb-2 text-xs text-gray-400">{stats.total} evaluations · last 24 h {stats.last24Hours?.total ?? 0} (blocked {stats.last24Hours?.blocked ?? 0}, challenged {stats.last24Hours?.challenged ?? 0}) · by outcome {Object.entries(stats.byOutcome || {}).map(([k, v]) => `${k} ${v}`).join(', ') || '—'}</p>
      )}
      {rows && rows.length === 0 && <p className="text-sm text-gray-500">No evaluations yet.</p>}
      {rows && rows.length > 0 && (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[640px] text-left text-xs">
            <thead className="text-gray-500"><tr><th className="py-1">Event</th><th>Seller</th><th>Type</th><th>Outcome</th><th>Level</th><th className="text-right pr-4">Score</th><th className="pl-4">At</th></tr></thead>
            <tbody>
              {rows.map(r => (
                <tr key={r.eventId} className="border-t border-gray-800 text-gray-300">
                  <td className="py-1 font-mono text-red-300">{r.eventId}</td><td className="font-mono">{r.sellerId}</td>
                  <td>{String(r.eventType || '—').replace(/_/g, ' ')}</td><td>{r.outcome}</td><td>{r.riskLevel}</td>
                  <td className="text-right tabular-nums pr-4">{r.riskScore ?? '—'}</td><td className="whitespace-nowrap pl-4">{r.timestamp}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  )
}
