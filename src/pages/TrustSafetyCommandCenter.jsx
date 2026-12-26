// src/pages/TrustSafetyCommandCenter.jsx
import { useState, useEffect, useCallback } from 'react'
import { ShieldAlert, Power, AlertTriangle, Activity, Clock, DollarSign, RefreshCw } from 'lucide-react'
import LocalModelNotice from '../components/trust-safety/LocalModelNotice'
import SafetyLabCard from '../components/trust-safety/SafetyLabCard'
import TrajectoryAlertsCard from '../components/trust-safety/TrajectoryAlertsCard'
import { safeJson } from '../utils/api'
import { loadActor, saveActor, loadAdminToken, saveAdminToken, adminHeaders } from '../components/trust-safety/adminToken'

const API = '/api/trust-safety'
const WS_URL = 'ws://localhost:3001/ws'
const ACTION_STYLES = {
  allow: 'bg-emerald-500/15 text-emerald-300',
  flag: 'bg-amber-500/15 text-amber-300',
  escalate: 'bg-orange-500/15 text-orange-300',
  block: 'bg-red-500/15 text-red-300'
}

function Stat({ icon, label, value, tone = 'text-gray-100' }) {
  const Icon = icon
  return (
    <div className="rounded-xl border border-gray-800 bg-gray-900/60 p-4">
      <div className="flex items-center gap-2 text-xs uppercase tracking-wide text-gray-400"><Icon className="h-4 w-4" />{label}</div>
      <div className={`mt-2 text-2xl font-semibold tabular-nums ${tone}`}>{value}</div>
    </div>
  )
}

export default function TrustSafetyCommandCenter() {
  const [status, setStatus] = useState(null)
  const [stats, setStats] = useState(null)
  const [stream, setStream] = useState([])
  const [error, setError] = useState(null)
  const [confirming, setConfirming] = useState(false)
  const [actor, setActor] = useState(loadActor)
  const [adminToken, setAdminToken] = useState(loadAdminToken)
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState(false)
  const [live, setLive] = useState(false)
  const [trajectoryAlerts, setTrajectoryAlerts] = useState([])

  const refresh = useCallback(async () => {
    try {
      const [s, st, recent] = await Promise.all([
        fetch(`${API}/status`).then(safeJson),
        fetch(`${API}/stats`).then(safeJson),
        fetch(`${API}/verdicts/recent?limit=50`).then(safeJson)
      ])
      setStatus(s.data)
      if (st.success) setStats(st.data)
      if (recent.success) setStream(recent.data)
      setError(s.success ? null : s.data?.error)
    } catch (e) {
      setError(e.message)
    }
  }, [])

  useEffect(() => {
    refresh()
    const timer = setInterval(refresh, 10000)
    let ws
    try {
      ws = new WebSocket(WS_URL)
      ws.onopen = () => { setLive(true); ws.send(JSON.stringify({ type: 'subscribe', eventTypes: ['safety:*'] })) }
      ws.onclose = () => setLive(false)
      ws.onerror = () => setLive(false)
      ws.onmessage = (raw) => {
        try {
          const msg = JSON.parse(raw.data)
          if (msg.type === 'safety:trajectory:alert') { const a = msg.data || msg; setTrajectoryAlerts(prev => [a, ...prev].slice(0, 20)); return }
          if (msg.type !== 'safety:verdict') return
          const v = msg.data || msg
          setStream(prev => [v, ...prev].slice(0, 50))
        } catch { /* ignore malformed frames */ }
      }
    } catch { /* polling continues */ }
    return () => { clearInterval(timer); ws?.close() }
  }, [refresh])

  const unavailable = status?.enabled === false
  const killOn = status?.controls?.killSwitch?.on === true

  async function toggleKillSwitch() {
    if (!actor.trim()) return
    setBusy(true)
    try {
      saveActor(actor.trim())
      const res = await fetch(`${API}/controls/kill-switch`, {
        method: 'POST',
        headers: adminHeaders(),
        body: JSON.stringify({ on: !killOn, actor: actor.trim(), reason })
      }).then(safeJson)
      if (!res.success) throw new Error(res.error)
      setConfirming(false)
      setReason('')
      await refresh()
    } catch (e) {
      setError(e.message)
    } finally {
      setBusy(false)
    }
  }

  const v = stats?.verdicts
  const quarantined = Object.keys(status?.controls?.quarantined || {})

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <ShieldAlert className="h-7 w-7 text-rose-400" />
          <div>
            <h1 className="text-2xl font-bold text-white">Trust &amp; Safety Command Center</h1>
            <p className="text-sm text-gray-400">Layers: {status?.layers?.join(' → ') || '—'} · {status?.policyCount ?? 0} policies</p>
          </div>
        </div>
        <button onClick={refresh} className="flex items-center gap-2 rounded-lg border border-gray-700 px-3 py-2 text-sm text-gray-300 hover:bg-gray-800">
          <RefreshCw className="h-4 w-4" /> Refresh
        </button>
      </div>

      {error && (
        <div className="flex items-start gap-2 rounded-xl border border-red-500/40 bg-red-500/10 p-4 text-sm text-red-200">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" /> {error}
        </div>
      )}

      <LocalModelNotice layerStatus={status?.layerStatus} />

      <div className={`rounded-xl border p-4 ${killOn ? 'border-red-500/50 bg-red-500/10' : 'border-gray-800 bg-gray-900/60'}`}>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <Power className={`h-5 w-5 ${killOn ? 'text-red-400' : 'text-gray-400'}`} />
            <div>
              <div className="font-medium text-white">Global kill switch: {unavailable ? 'unavailable — safety runtime not initialised' : killOn ? 'ON — all policies and containment in shadow' : 'off'}</div>
              {killOn && <div className="text-xs text-red-200">Set by {status.controls.killSwitch.actor}: {status.controls.killSwitch.reason || 'no reason given'}</div>}
            </div>
          </div>
          {!confirming && !unavailable && (
            <button onClick={() => setConfirming(true)} className={`rounded-lg px-4 py-2 text-sm font-medium ${killOn ? 'bg-emerald-600 hover:bg-emerald-500' : 'bg-red-600 hover:bg-red-500'} text-white`}>
              {killOn ? 'Re-enable enforcement' : 'Engage kill switch'}
            </button>
          )}
        </div>
        {confirming && !unavailable && (
          <div className="mt-4 grid gap-3 sm:grid-cols-[1fr_2fr_auto_auto]">
            <input value={actor} onChange={e => setActor(e.target.value)} placeholder="Your name" className="rounded-lg border border-gray-700 bg-gray-950 px-3 py-2 text-sm text-white" />
            <input type="password" value={adminToken} onChange={e => { setAdminToken(e.target.value); saveAdminToken(e.target.value) }}
              placeholder="Admin token" className="rounded-lg border border-gray-700 bg-gray-950 px-3 py-1.5 text-sm text-gray-100" />
            <input value={reason} onChange={e => setReason(e.target.value)} placeholder="Reason (recorded)" className="rounded-lg border border-gray-700 bg-gray-950 px-3 py-2 text-sm text-white" />
            <button disabled={!actor.trim() || busy} onClick={toggleKillSwitch} className="rounded-lg bg-red-600 px-4 py-2 text-sm font-medium text-white disabled:opacity-40">Confirm</button>
            <button onClick={() => setConfirming(false)} className="rounded-lg border border-gray-700 px-4 py-2 text-sm text-gray-300">Cancel</button>
          </div>
        )}
      </div>

      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        <Stat icon={Activity} label="Verdicts" value={v?.total ?? 0} />
        <Stat icon={AlertTriangle} label="Would block (shadow)" value={v?.wouldBeByAction?.block ?? 0} tone="text-red-300" />
        <Stat icon={Clock} label="p95 agent_input" value={v?.latency?.agent_input?.p95 != null ? `${Math.round(v.latency.agent_input.p95)} ms` : '—'} />
        <Stat icon={DollarSign} label="Safety spend" value={`$${(v?.costUsd ?? 0).toFixed(4)}`} />
      </div>

      <div className="grid gap-6 lg:grid-cols-3">
        <div className="rounded-xl border border-gray-800 bg-gray-900/60 p-4 lg:col-span-2">
          <h2 className="mb-3 flex items-center gap-2 text-sm font-semibold uppercase tracking-wide text-gray-400">Live verdict stream
            <span className={`rounded px-2 py-0.5 text-[10px] normal-case ${live ? 'bg-emerald-500/15 text-emerald-300' : 'bg-gray-700/60 text-gray-300'}`}>{live ? 'Live' : 'Polling'}</span>
          </h2>
          <div className="max-h-[480px] overflow-auto">
            <table className="w-full text-left text-sm">
              <thead className="text-xs text-gray-500"><tr><th className="py-2">Time</th><th>Checkpoint</th><th>Agent</th><th>Action</th><th>Would be</th><th>Policy</th></tr></thead>
              <tbody>
                {stream.map(item => (
                  <tr key={item.verdictId} className="border-t border-gray-800 text-gray-200">
                    <td className="py-2 tabular-nums text-gray-400">{new Date(item.createdAt).toLocaleTimeString()}</td>
                    <td>{item.checkpoint}</td>
                    <td className="text-gray-400">{item.agentId || '—'}</td>
                    <td><span className={`rounded px-2 py-0.5 text-xs ${ACTION_STYLES[item.action]}`}>{item.action}</span></td>
                    <td><span className={`rounded px-2 py-0.5 text-xs ${ACTION_STYLES[item.wouldBeAction]}`}>{item.wouldBeAction}</span></td>
                    <td className="text-gray-400">{item.triggeredPolicyId || (item.degraded?.length ? `degraded: ${item.degraded.join(',')}` : '—')}</td>
                  </tr>
                ))}
                {stream.length === 0 && <tr><td colSpan={6} className="py-6 text-center text-gray-500">No verdicts yet. Run an agent to see checks arrive.</td></tr>}
              </tbody>
            </table>
          </div>
        </div>

        <div className="space-y-4">
          <div className="rounded-xl border border-gray-800 bg-gray-900/60 p-4">
            <h2 className="mb-3 text-sm font-semibold uppercase tracking-wide text-gray-400">Quarantined agents</h2>
            {quarantined.length === 0 ? <p className="text-sm text-gray-500">None</p> : quarantined.map(id => (
              <div key={id} className="flex justify-between border-t border-gray-800 py-2 text-sm text-gray-200 first:border-0">
                <span>{id}</span><span className="text-gray-500">{status.controls.quarantined[id].actor}</span>
              </div>
            ))}
          </div>
          <TrajectoryAlertsCard incoming={trajectoryAlerts} onQuarantined={refresh} />
          <div className="rounded-xl border border-gray-800 bg-gray-900/60 p-4">
            <h2 className="mb-3 text-sm font-semibold uppercase tracking-wide text-gray-400">Health</h2>
            <dl className="space-y-2 text-sm">
              <div className="flex justify-between"><dt className="text-gray-400">Degraded verdicts</dt><dd className="tabular-nums text-gray-100">{v?.degraded ?? 0}</dd></div>
              <div className="flex justify-between"><dt className="text-gray-400">Budget overruns (partial)</dt><dd className="tabular-nums text-gray-100">{v?.partial ?? 0}</dd></div>
              <div className="flex justify-between"><dt className="text-gray-400">Cache hits</dt><dd className="tabular-nums text-gray-100">{v?.cacheHits ?? 0}</dd></div>
              <div className="flex justify-between"><dt className="text-gray-400">Containment violations</dt><dd className="tabular-nums text-gray-100">{stats?.containment?.violations ?? 0}</dd></div>
            </dl>
          </div>
          <SafetyLabCard lab={status?.safetyLab} />
        </div>
      </div>
    </div>
  )
}
