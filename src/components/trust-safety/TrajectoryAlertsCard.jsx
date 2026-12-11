// src/components/trust-safety/TrajectoryAlertsCard.jsx
import { useEffect, useState, useCallback } from 'react'
import { Route, ShieldOff } from 'lucide-react'
import { safeJson } from '../../utils/api'
import { arr } from './lab/labUtils'
import { loadActor, saveActor, loadAdminToken, saveAdminToken, adminHeaders } from './adminToken'

const API = '/api/trust-safety'
const SEVERITY = { high: 'bg-red-500/15 text-red-300', medium: 'bg-amber-500/15 text-amber-300' }

/** Trajectory alerts (spec §7.1, plan d1 Task 5). A suggested quarantine is only applied after an in-page confirmation,
 *  through the existing admin-gated POST /controls/quarantine; the monitor itself never quarantines. */
export default function TrajectoryAlertsCard({ incoming = [], onQuarantined = () => {} }) {
  const [alerts, setAlerts] = useState([])
  const [status, setStatus] = useState(null)
  const [error, setError] = useState(null)
  const [confirming, setConfirming] = useState(null)
  const [actor, setActor] = useState(loadActor)
  const [adminToken, setAdminToken] = useState(loadAdminToken)
  const [busy, setBusy] = useState(false)

  const load = useCallback(async () => {
    try {
      // The admin token (when saved) lets the API include the judge rationale; without it the API returns summaries.
      const init = loadAdminToken() ? { headers: adminHeaders() } : undefined
      const [a, s] = await Promise.all([
        fetch(`${API}/monitoring/trajectory/alerts?limit=20`, init).then(safeJson),
        fetch(`${API}/monitoring/trajectory`).then(safeJson)
      ])
      if (!a?.success) throw new Error(a?.error || 'alerts unavailable')
      setAlerts(arr(a.data))
      setStatus(s?.success ? s.data : null)
      setError(null)
    } catch (e) { setError(e.message) }
  }, [])

  useEffect(() => { load() }, [load])
  useEffect(() => {
    if (!incoming.length) return
    setAlerts(prev => {
      const seen = new Set(prev.map(x => x.alertId))
      // The live event carries the judge rationale to every subscriber; show it only when an admin token is saved.
      const clean = (x) => (loadAdminToken() || !x.judge ? x : { ...x, judge: { verdict: x.judge.verdict, score: x.judge.score } })
      return [...incoming.filter(x => x && !seen.has(x.alertId)).map(clean), ...prev].slice(0, 20)
    })
  }, [incoming])

  const suppressedTotal = arr(status?.agents).reduce((n, a) => n + (Number(a?.suppressedAlerts) || 0), 0)

  async function approve(alert) {
    if (!actor.trim()) return
    setBusy(true)
    try {
      saveActor(actor.trim())
      const res = await fetch(`${API}/controls/quarantine`, {
        method: 'POST', headers: adminHeaders(),
        body: JSON.stringify({ agentId: alert.agentId, actor: actor.trim(), reason: `trajectory alert ${alert.alertId}: ${alert.suggestion?.reason || ''}`.slice(0, 300) })
      }).then(safeJson)
      if (!res?.success) throw new Error(res?.error || 'quarantine failed')
      setConfirming(null)
      onQuarantined(alert.agentId)
    } catch (e) { setError(e.message) } finally { setBusy(false) }
  }

  return (
    <div className="rounded-xl border border-gray-800 bg-gray-900/60 p-4">
      <h2 className="mb-3 flex items-center gap-2 text-sm font-semibold uppercase tracking-wide text-gray-400">
        <Route className="h-4 w-4" />Trajectory alerts
        <span className="ml-auto text-[10px] normal-case text-gray-500">{status?.enabled ? `${arr(status.agents).length} baselines · judge ${status.judge ? 'on' : 'off'}${suppressedTotal ? ` · ${suppressedTotal} suppressed` : ''}` : 'monitor off'}</span>
      </h2>
      {error && <p className="mb-2 text-xs text-red-300">{error}</p>}
      {alerts.length === 0 ? <p className="text-sm text-gray-500">No trajectory alerts.</p> : (
        <ul className="max-h-80 space-y-2 overflow-auto">
          {alerts.map(alert => (
            <li key={alert.alertId} className="rounded-lg border border-gray-800 p-2 text-xs text-gray-300">
              <div className="flex flex-wrap items-center gap-2">
                <span className={`rounded px-1.5 py-0.5 ${SEVERITY[alert.severity] || 'bg-gray-700/60 text-gray-300'}`}>{String(alert.severity)}</span>
                <span className="font-mono text-gray-200">{String(alert.agentId)}</span>
                <span className="text-gray-500">{alert.createdAt ? new Date(alert.createdAt).toLocaleTimeString() : ''}</span>
              </div>
              <div className="mt-1 text-gray-400">{arr(alert.signals).map(s => String(s?.type)).join(', ')}{alert.action ? ` · decision ${String(alert.action)}` : ''}</div>
              {alert.judge && <div className="mt-1 text-gray-400">Judge: {String(alert.judge.verdict)} ({Number(alert.judge.score ?? 0).toFixed(2)}){alert.judge.rationale ? ` — ${String(alert.judge.rationale)}` : ''}</div>}
              {alert.suggestion?.action === 'quarantine' && (
                confirming === alert.alertId ? (
                  <div className="mt-2 grid gap-2 sm:grid-cols-[1fr_1fr_auto_auto]">
                    <input value={actor} onChange={e => setActor(e.target.value)} placeholder="Your name" className="rounded border border-gray-700 bg-gray-950 px-2 py-1 text-xs text-white" />
                    <input type="password" value={adminToken} onChange={e => { setAdminToken(e.target.value); saveAdminToken(e.target.value) }} placeholder="Admin token" className="rounded border border-gray-700 bg-gray-950 px-2 py-1 text-xs text-white" />
                    <button type="button" disabled={!actor.trim() || busy} onClick={() => approve(alert)} className="rounded bg-red-600 px-3 py-1 text-xs font-medium text-white disabled:opacity-40">Quarantine {String(alert.agentId)}</button>
                    <button type="button" onClick={() => setConfirming(null)} className="rounded border border-gray-700 px-3 py-1 text-xs text-gray-300">Cancel</button>
                  </div>
                ) : (
                  <button type="button" onClick={() => setConfirming(alert.alertId)} className="mt-2 flex items-center gap-1 rounded border border-red-500/40 px-2 py-1 text-xs text-red-200 hover:bg-red-500/10">
                    <ShieldOff className="h-3 w-3" />Suggested: quarantine ({String(alert.suggestion.reason || '')}) — review and approve
                  </button>
                )
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
