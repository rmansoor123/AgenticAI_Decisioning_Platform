import { useState, useEffect, useCallback } from 'react'
import { useLocation, useSearchParams } from 'react-router-dom'
import { Search, RefreshCw, Lock } from 'lucide-react'
import { safeJson } from '../utils/api'
import VerdictView, { ActionBadge } from '../components/trust-safety/VerdictView'
import { adminHeaders, loadAdminToken, saveAdminToken } from '../components/trust-safety/adminToken'

const API = '/api/trust-safety'

export default function CascadeInspector() {
  const location = useLocation()
  const [params, setParams] = useSearchParams()
  const [verdictId, setVerdictId] = useState(params.get('id') || '')
  const [verdict, setVerdict] = useState(location.state?.verdict || null)
  const [recent, setRecent] = useState([])
  const [error, setError] = useState(null)
  const [loading, setLoading] = useState(false)
  const [adminToken, setAdminToken] = useState(loadAdminToken)
  const [adminRequired, setAdminRequired] = useState(false)
  // Message verdicts carry private buyer–seller messages: they are listed and opened only with the admin token.
  const headers = () => (loadAdminToken() ? adminHeaders() : {})

  const loadRecent = useCallback(async () => {
    try {
      const res = await safeJson(await fetch(`${API}/verdicts?limit=50`, { headers: headers() }))
      setRecent(res?.data || [])
    } catch (err) { setError(err.message) }
  }, [adminToken]) // eslint-disable-line react-hooks/exhaustive-deps

  const open = useCallback(async (id) => {
    if (!id) return
    setLoading(true)
    setError(null)
    setAdminRequired(false)
    try {
      const resp = await fetch(`${API}/verdicts/${encodeURIComponent(id)}`, { headers: headers() })
      const res = await safeJson(resp)
      if (resp.status === 401 && res?.adminRequired) { setAdminRequired(true); setVerdict(null); return }
      if (!resp.ok || !res?.success) throw new Error(res?.error || `Verdict ${id} not found (only flagged, degraded, partial or quarantined verdicts are stored)`)
      setVerdict(res.data)
      setParams({ id })
    } catch (err) {
      setError(err.message)
      setVerdict(null)
    } finally {
      setLoading(false)
    }
  }, [setParams])

  useEffect(() => { loadRecent() }, [loadRecent])
  useEffect(() => { const id = params.get('id'); if (id && !location.state?.verdict) open(id) }, []) // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div className="space-y-6">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold text-gray-100">Cascade Inspector</h1>
          <p className="text-sm text-gray-400">Layer-by-layer trace of a safety verdict: scores, judge rationale, evidence spans and claim checks.</p>
        </div>
        <form className="flex gap-2" onSubmit={e => { e.preventDefault(); open(verdictId.trim()) }}>
          <input value={verdictId} onChange={e => setVerdictId(e.target.value)} placeholder="SV-…" className="w-56 rounded-lg border border-gray-700 bg-gray-950 px-3 py-1.5 font-mono text-sm text-gray-100" />
          <button className="flex items-center gap-1 rounded-lg bg-sky-600 px-3 py-1.5 text-sm text-white hover:bg-sky-500" disabled={loading}><Search className="h-4 w-4" />Open</button>
        </form>
      </header>

      <div className="flex flex-wrap items-center gap-2 text-xs text-gray-400">
        <input aria-label="Safety admin token" type="password" value={adminToken} onChange={e => { setAdminToken(e.target.value); saveAdminToken(e.target.value) }} placeholder="Admin token" className="w-48 rounded-lg border border-gray-700 bg-gray-950 px-3 py-1 text-xs text-gray-100" />
        <span>Message verdicts (private buyer–seller text) are listed and opened only with the safety admin token.</span>
      </div>

      {adminRequired && (
        <div role="status" className="flex items-start gap-2 rounded-lg border border-amber-800 bg-amber-950/30 p-3 text-sm text-amber-200">
          <Lock className="mt-0.5 h-4 w-4 shrink-0" />
          <span>Admin token required: this is a message verdict and contains a private buyer–seller message. Enter the safety admin token above and open it again.</span>
        </div>
      )}
      {error && <div className="rounded-lg border border-red-800 bg-red-950/40 p-3 text-sm text-red-300">{error}</div>}

      <div className="grid gap-6 lg:grid-cols-[18rem_1fr]">
        <aside className="rounded-xl border border-gray-800 bg-gray-900/60 p-3">
          <div className="mb-2 flex items-center justify-between">
            <h2 className="text-xs uppercase tracking-wide text-gray-400">Stored verdicts</h2>
            <button onClick={loadRecent} className="text-gray-400 hover:text-gray-200" title="Refresh"><RefreshCw className="h-3.5 w-3.5" /></button>
          </div>
          <ul className="max-h-[70vh] space-y-1 overflow-y-auto">
            {recent.map(v => (
              <li key={v.verdictId}>
                <button onClick={() => { setVerdictId(v.verdictId); open(v.verdictId) }}
                  className={`w-full rounded-lg px-2 py-1.5 text-left text-xs hover:bg-gray-800 ${verdict?.verdictId === v.verdictId ? 'bg-gray-800' : ''}`}>
                  <span className="flex items-center justify-between gap-2"><span className="font-mono text-gray-300">{v.verdictId}</span><ActionBadge action={v.wouldBeAction} /></span>
                  <span className="block truncate text-gray-500">{v.checkpoint}{v.agentId ? ` · ${v.agentId}` : ''} · {v.triggeredPolicyId || '—'}</span>
                </button>
              </li>
            ))}
            {recent.length === 0 && <li className="text-xs text-gray-500">No stored verdicts yet.</li>}
          </ul>
        </aside>
        <main>
          {verdict ? <VerdictView verdict={verdict} /> : <p className="text-sm text-gray-500">Pick a verdict, enter a verdict id, or run a dry run from the Policy Manager.</p>}
        </main>
      </div>
    </div>
  )
}
