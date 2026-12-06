// src/pages/AgentGuardrails.jsx
import { useState, useEffect, useCallback } from 'react'
import { Lock, ShieldCheck, AlertTriangle, RefreshCw } from 'lucide-react'
import { safeJson } from '../utils/api'
import { loadActor, saveActor, loadAdminToken, saveAdminToken, adminHeaders } from '../components/trust-safety/adminToken'

const API = '/api/trust-safety'
const CHECKPOINTS = ['agent_input', 'tool_result', 'llm_output', 'final_decision', 'agent_message', 'memory_write', 'retrieval']

export default function AgentGuardrails() {
  const [manifests, setManifests] = useState([])
  const [verdicts, setVerdicts] = useState([])
  const [events, setEvents] = useState([])
  const [controls, setControls] = useState({ quarantined: {} })
  const [actor, setActor] = useState(loadActor)
  const [adminToken, setAdminToken] = useState(loadAdminToken)
  const [error, setError] = useState(null)
  const [busy, setBusy] = useState(false)

  const refresh = useCallback(async () => {
    try {
      const [m, v, e, c] = await Promise.all([
        fetch(`${API}/manifests`).then(safeJson),
        fetch(`${API}/verdicts?limit=500`).then(safeJson),
        fetch(`${API}/containment/events?limit=100`).then(safeJson),
        fetch(`${API}/controls`).then(safeJson)
      ])
      if (!m.success) throw new Error(m.data?.error || m.error)
      setManifests(m.data); setVerdicts(v.data || []); setEvents(e.data || []); setControls(c.data || { quarantined: {} })
      setError(null)
    } catch (err) {
      setError(err.message)
    }
  }, [])

  useEffect(() => { refresh() }, [refresh])

  async function mutate(path, method, body) {
    if (!actor.trim()) { setError('Enter your name first — every change is recorded with an actor.'); return }
    saveActor(actor.trim())
    setBusy(true)
    let failure = null
    try {
      const res = await fetch(`${API}${path}`, { method, headers: adminHeaders(), body: JSON.stringify({ ...body, actor: actor.trim() }) }).then(safeJson)
      if (!res.success) failure = res.error || 'Request failed'
    } catch (err) {
      failure = err.message
    }
    await refresh()
    if (failure) setError(failure)
    setBusy(false)
  }

  const grid = {}
  for (const v of verdicts) {
    if (!v.agentId) continue
    const row = (grid[v.agentId] ||= {})
    const cell = (row[v.checkpoint] ||= { flagged: 0, blocked: 0 })
    if (v.wouldBeAction === 'block' || v.action === 'block') cell.blocked++
    else if (v.wouldBeAction !== 'allow') cell.flagged++
  }
  const agentIds = [...new Set([...manifests.filter(m => m.privileged).map(m => m.agentId), ...Object.keys(grid)])].sort()

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <Lock className="h-7 w-7 text-rose-400" />
          <div>
            <h1 className="text-2xl font-bold text-white">Agent Guardrails</h1>
            <p className="text-sm text-gray-400">Containment mode, checkpoint findings and gatekeeper decisions per agent</p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <input value={actor} onChange={e => setActor(e.target.value)} placeholder="Your name (recorded)" className="rounded-lg border border-gray-700 bg-gray-950 px-3 py-2 text-sm text-white" />
          <input type="password" value={adminToken} onChange={e => { setAdminToken(e.target.value); saveAdminToken(e.target.value) }}
            placeholder="Admin token" className="rounded-lg border border-gray-700 bg-gray-950 px-3 py-1.5 text-sm text-gray-100" />
          <button onClick={refresh} className="rounded-lg border border-gray-700 p-2 text-gray-300 hover:bg-gray-800"><RefreshCw className="h-4 w-4" /></button>
        </div>
      </div>

      {error && <div className="flex items-start gap-2 rounded-xl border border-red-500/40 bg-red-500/10 p-4 text-sm text-red-200"><AlertTriangle className="mt-0.5 h-4 w-4" />{error}</div>}

      <div className="overflow-x-auto rounded-xl border border-gray-800 bg-gray-900/60">
        <table className="w-full min-w-[900px] text-left text-sm">
          <thead className="text-xs text-gray-500">
            <tr>
              <th className="p-3">Agent</th><th>Containment</th>
              {CHECKPOINTS.map(c => <th key={c} className="px-2">{c}</th>)}
              <th className="px-3">Quarantine</th>
            </tr>
          </thead>
          <tbody>
            {agentIds.map(id => {
              const m = manifests.find(x => x.agentId === id) || { mode: 'shadow', privileged: false }
              const isQ = Boolean(controls.quarantined?.[id])
              return (
                <tr key={id} className="border-t border-gray-800 text-gray-200">
                  <td className="p-3 font-medium">{id}{m.privileged && <span className="ml-2 rounded bg-rose-500/15 px-1.5 py-0.5 text-[10px] text-rose-300">privileged</span>}</td>
                  <td>
                    <button disabled={busy} onClick={() => mutate(`/manifests/${encodeURIComponent(id)}/mode`, 'POST', { mode: m.mode === 'enforce' ? 'shadow' : 'enforce' })}
                      className={`rounded px-2 py-1 text-xs disabled:opacity-40 ${m.mode === 'enforce' ? 'bg-emerald-500/15 text-emerald-300' : 'bg-gray-700/60 text-gray-300'}`}>
                      {m.mode}
                    </button>
                  </td>
                  {CHECKPOINTS.map(c => {
                    const cell = grid[id]?.[c]
                    return (
                      <td key={c} className="px-2 tabular-nums">
                        {cell ? <span>{cell.blocked > 0 && <span className="text-red-300">{cell.blocked}⛔ </span>}{cell.flagged > 0 && <span className="text-amber-300">{cell.flagged}⚑</span>}</span> : <span className="text-gray-600">·</span>}
                      </td>
                    )
                  })}
                  <td className="px-3">
                    <button disabled={busy} onClick={() => (isQ ? mutate(`/controls/quarantine/${encodeURIComponent(id)}?actor=${encodeURIComponent(actor.trim())}`, 'DELETE', {}) : mutate('/controls/quarantine', 'POST', { agentId: id, reason: 'manual quarantine from Agent Guardrails' }))}
                      className={`rounded px-2 py-1 text-xs disabled:opacity-40 ${isQ ? 'bg-orange-500/20 text-orange-300' : 'border border-gray-700 text-gray-400 hover:bg-gray-800'}`}>
                      {isQ ? 'Release' : 'Quarantine'}
                    </button>
                  </td>
                </tr>
              )
            })}
            {agentIds.length === 0 && <tr><td colSpan={CHECKPOINTS.length + 3} className="p-6 text-center text-gray-500">No agents reported yet.</td></tr>}
          </tbody>
        </table>
      </div>

      <div className="rounded-xl border border-gray-800 bg-gray-900/60 p-4">
        <h2 className="mb-3 flex items-center gap-2 text-sm font-semibold uppercase tracking-wide text-gray-400"><ShieldCheck className="h-4 w-4" />Gatekeeper events</h2>
        <div className="max-h-[420px] overflow-auto">
          <table className="w-full text-left text-sm">
            <thead className="text-xs text-gray-500"><tr><th className="py-2">Time</th><th>Agent</th><th>Type</th><th>Mode</th><th>Result</th><th>Reason / detail</th></tr></thead>
            <tbody>
              {events.map(ev => (
                <tr key={ev.eventId} className="border-t border-gray-800 text-gray-200">
                  <td className="py-2 tabular-nums text-gray-400">{new Date(ev.createdAt).toLocaleTimeString()}</td>
                  <td>{ev.agentId}</td><td>{ev.type}</td><td className="text-gray-400">{ev.mode}</td>
                  <td>{ev.enforced ? <span className="text-red-300">denied</span> : ev.violation ? <span className="text-amber-300">would deny</span> : <span className="text-gray-400">recorded</span>}</td>
                  <td className="text-gray-400">{ev.reason || (ev.detail?.paths ? `quarantined: ${ev.detail.paths.join(', ')}` : '—')}{ev.detail?.toolName ? ` · ${ev.detail.toolName}` : ''}{ev.detail?.host ? ` · ${ev.detail.host}` : ''}</td>
                </tr>
              ))}
              {events.length === 0 && <tr><td colSpan={6} className="py-6 text-center text-gray-500">No containment events yet.</td></tr>}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  )
}
