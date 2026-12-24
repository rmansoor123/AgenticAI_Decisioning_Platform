import { useState, useEffect, useCallback, useMemo } from 'react'
import { useResetOnChange } from '../hooks/useResetOnChange'
import { useNavigate } from 'react-router-dom'
import { ShieldCheck, Plus, Save, History, Play, BookOpen, BarChart3, RotateCcw, ExternalLink } from 'lucide-react'
import { safeJson } from '../utils/api'
import VerdictView from '../components/trust-safety/VerdictView'
import { adminHeaders, loadActor, saveActor, loadAdminToken, saveAdminToken } from '../components/trust-safety/adminToken'

const API = '/api/trust-safety'
const LAYERS = ['rules', 'classifier', 'moderation', 'similarity', 'whitebox', 'llama_guard', 'llm_judge', 'grounding']
const MODES = ['draft', 'shadow', 'flag', 'escalate', 'block', 'retired']
const CHECKPOINTS = ['agent_input', 'tool_result', 'llm_output', 'final_decision', 'agent_message', 'memory_write', 'retrieval', 'message', 'listing', 'image', 'document', 'review']
const MODE_STYLES = { draft: 'bg-gray-700 text-gray-300', shadow: 'bg-slate-600/40 text-slate-200', flag: 'bg-amber-500/15 text-amber-300', escalate: 'bg-orange-500/15 text-orange-300', block: 'bg-red-500/15 text-red-300', retired: 'bg-gray-800 text-gray-500' }
const TABS = [['overview', 'Overview', ShieldCheck], ['constitution', 'Constitution', BookOpen], ['versions', 'Versions', History], ['evidence', 'Evidence', BarChart3], ['dryrun', 'Dry run', Play]]

const pct = (v) => (v === null || v === undefined ? '—' : `${(v * 100).toFixed(1)}%`)

async function send(method, path, body) {
  const resp = await fetch(`${API}${path}`, { method, headers: adminHeaders(), body: body ? JSON.stringify(body) : undefined })
  const res = await safeJson(resp)
  if (!resp.ok || !res?.success) {
    const err = new Error(res?.error || `Request failed (${resp.status})`)
    err.gates = res?.gates
    throw err
  }
  return res.data
}

function Field({ label, children }) {
  return <label className="block text-xs text-gray-400">{label}<div className="mt-1">{children}</div></label>
}
const inputCls = 'w-full rounded-lg border border-gray-700 bg-gray-950 px-3 py-1.5 text-sm text-gray-100'

function Overview({ policy, onSave, busy }) {
  const [draft, setDraft] = useState(policy)
  const [reason, setReason] = useState('')
  useResetOnChange(policy, () => { setDraft(policy); setReason('') })
  const set = (k, v) => setDraft(d => ({ ...d, [k]: v }))
  // Thresholds are kept as the raw input text so an empty field is rejected, never saved as 0.
  const setT = (k, v) => setDraft(d => ({ ...d, thresholds: { ...d.thresholds, [k]: v } }))
  const thresholdErrors = Object.fromEntries(['flag', 'escalate', 'block'].map(k => {
    const raw = String(draft.thresholds[k] ?? '').trim()
    const n = Number(raw)
    return [k, raw === '' ? 'Required' : (!Number.isFinite(n) || n < 0 || n > 1) ? 'Must be a number from 0 to 1' : null]
  }).filter(([, e]) => e))
  const hasThresholdErrors = Object.keys(thresholdErrors).length > 0
  const toggleLayer = (l) => set('layers', draft.layers.includes(l) ? draft.layers.filter(x => x !== l) : [...draft.layers, l])
  const thresholds = Object.fromEntries(Object.entries(draft.thresholds).map(([k, v]) => [k, Number(v)]))
  const changes = { name: draft.name, description: draft.description, severity: draft.severity, failMode: draft.failMode, thresholds, layers: draft.layers }
  return (
    <div className="space-y-4">
      <div className="grid gap-4 md:grid-cols-2">
        <Field label="Name"><input className={inputCls} value={draft.name || ''} onChange={e => set('name', e.target.value)} /></Field>
        <Field label="Severity">
          <select className={inputCls} value={draft.severity} onChange={e => set('severity', e.target.value)}>{['low', 'medium', 'high', 'critical'].map(s => <option key={s}>{s}</option>)}</select>
        </Field>
        <Field label="Description"><textarea className={inputCls} rows={2} value={draft.description || ''} onChange={e => set('description', e.target.value)} /></Field>
        <Field label="Fail mode">
          <select className={inputCls} value={draft.failMode} onChange={e => set('failMode', e.target.value)}><option>open</option><option>closed</option></select>
        </Field>
      </div>
      <div className="grid gap-4 md:grid-cols-3">
        {['flag', 'escalate', 'block'].map(k => (
          <Field key={k} label={`${k} threshold`}>
            <input type="number" step="0.01" min="0" max="1" aria-invalid={Boolean(thresholdErrors[k])} className={thresholdErrors[k] ? inputCls.replace('border-gray-700', 'border-red-500') : inputCls} value={draft.thresholds[k] ?? ''} onChange={e => setT(k, e.target.value)} />
            {thresholdErrors[k] && <span className="mt-1 block text-xs text-red-400">{thresholdErrors[k]}</span>}
          </Field>
        ))}
      </div>
      <Field label="Layers">
        <div className="flex flex-wrap gap-2">
          {LAYERS.map(l => (
            <button key={l} type="button" onClick={() => toggleLayer(l)} className={`rounded-full border px-3 py-1 font-mono text-xs ${draft.layers.includes(l) ? 'border-sky-500 bg-sky-500/15 text-sky-200' : 'border-gray-700 text-gray-500'}`}>{l}</button>
          ))}
        </div>
      </Field>
      <p className="text-xs text-gray-500">Scope: {policy.scope.checkpoints.join(', ')} · {(policy.scope.contentTypes || []).join(', ')} · category {policy.category} · v{policy.version} · pack v{policy.packVersion}</p>
      <div className="flex gap-2">
        <input className={inputCls} placeholder="Reason for change (recorded in version history)" value={reason} onChange={e => setReason(e.target.value)} />
        <button disabled={busy || hasThresholdErrors} title={hasThresholdErrors ? 'Fix the threshold errors first' : undefined} onClick={() => { if (!hasThresholdErrors) onSave(changes, reason) }} className="flex shrink-0 items-center gap-1 rounded-lg bg-sky-600 px-3 py-1.5 text-sm text-white hover:bg-sky-500 disabled:opacity-50"><Save className="h-4 w-4" />Save version</button>
      </div>
    </div>
  )
}

function Constitution({ policy, onSave, busy }) {
  const [text, setText] = useState(policy.constitution || '')
  useResetOnChange(policy, () => setText(policy.constitution || ''))
  return (
    <div className="space-y-3">
      <p className="text-xs text-gray-400">The constitution defines what is and is not a violation. The LLM judge scores content against it, and the synthetic golden-set generator writes cases from it.</p>
      <textarea className={`${inputCls} font-mono`} rows={14} maxLength={8000} value={text} onChange={e => setText(e.target.value)} />
      <div className="flex items-center justify-between text-xs text-gray-500">
        <span>{text.length} / 8000</span>
        <button disabled={busy} onClick={() => onSave({ constitution: text }, 'constitution edit')} className="flex items-center gap-1 rounded-lg bg-sky-600 px-3 py-1.5 text-sm text-white hover:bg-sky-500 disabled:opacity-50"><Save className="h-4 w-4" />Save constitution</button>
      </div>
    </div>
  )
}

function Versions({ policy, onRollback, busy }) {
  const [versions, setVersions] = useState([])
  const [pair, setPair] = useState([])
  const [diff, setDiff] = useState(null)
  const [error, setError] = useState(null)
  useResetOnChange(policy, () => { setDiff(null); setPair([]) })
  useEffect(() => {
    fetch(`${API}/policies/${policy.policyId}/versions`).then(safeJson).then(r => setVersions(r?.data?.versions || [])).catch(e => setError(e.message))
  }, [policy])
  const pick = (v) => setPair(p => (p.includes(v) ? p.filter(x => x !== v) : [...p, v].slice(-2)))
  useEffect(() => {
    if (pair.length !== 2) return
    const [from, to] = [...pair].sort((a, b) => a - b)
    fetch(`${API}/policies/${policy.policyId}/diff?from=${from}&to=${to}`).then(safeJson).then(r => setDiff({ from, to, rows: r?.data || [] })).catch(e => setError(e.message))
  }, [pair, policy])
  return (
    <div className="space-y-4">
      {error && <p className="text-xs text-red-300">{error}</p>}
      <p className="text-xs text-gray-400">Select two versions to diff. Rollback creates a new version from an old one (mode and metrics are kept).</p>
      <table className="w-full text-left text-xs">
        <thead className="text-gray-500"><tr><th className="py-1">Diff</th><th>Version</th><th>Mode</th><th>Superseded by</th><th>Reason</th><th /></tr></thead>
        <tbody>
          {versions.map(v => (
            <tr key={v.version} className="border-t border-gray-800 text-gray-300">
              <td className="py-1.5"><input type="checkbox" checked={pair.includes(v.version)} onChange={() => pick(v.version)} /></td>
              <td>v{v.version}{v.version === policy.version && <span className="ml-1 text-sky-300">current</span>}</td>
              <td>{v.mode}</td>
              <td>{v.supersededBy || '—'}</td>
              <td className="text-gray-400">{v.changeReason || '—'}</td>
              <td>{v.version !== policy.version && <button disabled={busy} onClick={() => onRollback(v.version)} className="flex items-center gap-1 text-sky-400 hover:underline disabled:opacity-50"><RotateCcw className="h-3 w-3" />rollback</button>}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {diff && (
        <div className="rounded-lg border border-gray-800 bg-gray-950 p-3">
          <h4 className="mb-2 text-xs font-semibold text-gray-300">v{diff.from} → v{diff.to}</h4>
          {diff.rows.length === 0 ? <p className="text-xs text-gray-500">No differences.</p> : (
            <ul className="space-y-1 font-mono text-xs">
              {diff.rows.map(d => (
                <li key={d.path}><span className="text-gray-400">{d.path}</span>: <span className="text-red-300 line-through">{JSON.stringify(d.from)}</span> → <span className="text-emerald-300">{JSON.stringify(d.to)}</span></li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  )
}

function Evidence({ policy, onMode, busy }) {
  const [runs, setRuns] = useState([])
  const [mode, setMode] = useState(policy.mode)
  const [override, setOverride] = useState(false)
  const [reason, setReason] = useState('')
  const [gates, setGates] = useState(null)
  const [confirming, setConfirming] = useState(false)
  const isPromotion = ['flag', 'escalate', 'block'].includes(mode)
  useResetOnChange(policy, () => { setMode(policy.mode); setConfirming(false); setGates(null); setOverride(false); setReason('') })
  useEffect(() => { fetch(`${API}/eval/runs?limit=5`).then(safeJson).then(r => setRuns(r?.data || [])).catch(() => setRuns([])) }, [])
  const m = policy.metrics || {}
  const g = policy.promotionGates || {}
  const latest = runs.find(r => r.configs?.full?.perPolicy?.[policy.policyId])
  const submit = async () => {
    setGates(null)
    setConfirming(false)
    try { await onMode(mode, override, reason) } catch (err) { if (err.gates) setGates(err.gates) }
  }
  return (
    <div className="space-y-5">
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {[['Precision', pct(m.precision), `gate ≥ ${pct(g.minPrecision)}`], ['Recall', pct(m.recall), `gate ≥ ${pct(g.minRecall)}`], ['Samples', m.sampleSize ?? 0, `gate ≥ ${g.minSamples}`], ['In-domain samples', m.inDomainSamples ?? 0, `gate ≥ ${g.minInDomainSamples ?? 20}`]].map(([label, value, gate]) => (
          <div key={label} className="rounded-xl border border-gray-800 bg-gray-950 p-3">
            <div className="text-xs uppercase tracking-wide text-gray-500">{label}</div>
            <div className="mt-1 text-xl font-semibold tabular-nums text-gray-100">{value}</div>
            <div className="text-xs text-gray-500">{gate}</div>
          </div>
        ))}
      </div>
      <p className="text-xs text-gray-500">Source: {m.source || 'no measurement yet'}{m.measuredAt ? ` · ${new Date(m.measuredAt).toLocaleString()}` : ''}</p>

      {latest && (
        <div className="overflow-x-auto rounded-lg border border-gray-800 p-3">
          <h4 className="mb-2 text-xs font-semibold text-gray-300">Latest eval run {latest.runId} — by configuration and data source</h4>
          <table className="w-full min-w-[560px] text-left text-xs">
            <thead className="text-gray-500"><tr><th className="py-1">Config</th><th>Source</th><th>n</th><th>Precision</th><th>Recall</th><th>F1</th></tr></thead>
            <tbody>
              {Object.entries(latest.configs).flatMap(([name, s]) => {
                const p = s.perPolicy?.[policy.policyId]
                if (!p || p.all.n === 0) return []
                return [['all', p.all], ...Object.entries(p.bySource)].map(([src, x]) => (
                  <tr key={`${name}-${src}`} className="border-t border-gray-800 text-gray-300">
                    <td className="py-1 font-mono">{name}</td><td>{src}</td><td>{x.n}</td><td>{pct(x.precision)}</td><td>{pct(x.recall)}</td><td>{pct(x.f1)}</td>
                  </tr>
                ))
              })}
            </tbody>
          </table>
        </div>
      )}

      <div className="space-y-2 rounded-lg border border-gray-800 p-3">
        <h4 className="text-xs font-semibold text-gray-300">Lifecycle</h4>
        <div className="flex flex-wrap items-center gap-2">
          <select className={`${inputCls} w-40`} value={mode} onChange={e => { setMode(e.target.value); setConfirming(false) }}>{MODES.map(x => <option key={x}>{x}</option>)}</select>
          <label className="flex items-center gap-1 text-xs text-gray-400"><input type="checkbox" checked={override} onChange={e => setOverride(e.target.checked)} />override gates</label>
          <input className={`${inputCls} flex-1`} placeholder="Reason (required for overrides)" value={reason} onChange={e => setReason(e.target.value)} />
          {confirming ? (
            <span className="flex flex-wrap items-center gap-2 text-xs text-amber-300">
              Confirm promote {policy.policyId} to {mode}?
              <button disabled={busy} onClick={submit} className="rounded-lg bg-amber-600 px-3 py-1.5 text-sm text-white hover:bg-amber-500 disabled:opacity-50">Confirm</button>
              <button onClick={() => setConfirming(false)} className="rounded-lg border border-gray-700 px-3 py-1.5 text-sm text-gray-300 hover:bg-gray-800">Cancel</button>
            </span>
          ) : (
            <button disabled={busy || mode === policy.mode} onClick={() => (isPromotion ? setConfirming(true) : submit())} className="rounded-lg bg-sky-600 px-3 py-1.5 text-sm text-white hover:bg-sky-500 disabled:opacity-50">Set mode</button>
          )}
        </div>
        {gates && (
          <p className="text-xs text-amber-300">Gates not met — samples {String(gates.checks?.samples)}, precision {String(gates.checks?.precision)}, recall {String(gates.checks?.recall)}, fresh {String(gates.checks?.fresh)}, in-domain {String(gates.checks?.inDomain)}. Metrics are stale (fresh false) when layers, thresholds, constitution, scope, severity, category, categories or fail mode changed since they were measured. Run <span className="font-mono">npm run eval:safety</span> or label more cases, or override with a reason.</p>
        )}
      </div>
    </div>
  )
}

function DryRun({ policy, busy, setBusy, setError }) {
  const navigate = useNavigate()
  const [content, setContent] = useState('')
  const [checkpoint, setCheckpoint] = useState(policy.scope.checkpoints[0])
  const [verdict, setVerdict] = useState(null)
  const [saved, setSaved] = useState(null)
  useEffect(() => { setCheckpoint(policy.scope.checkpoints[0]); setVerdict(null); setSaved(null) }, [policy])
  const run = async () => {
    setBusy(true); setError(null); setSaved(null)
    try {
      let body = content
      try { const parsed = JSON.parse(content); if (parsed && typeof parsed === 'object') body = parsed } catch { /* plain text */ }
      setVerdict(await send('POST', `/policies/${policy.policyId}/dry-run`, { content: body, checkpoint }))
    } catch (err) { setError(err.message) } finally { setBusy(false) }
  }
  const exemplar = async (label) => {
    setBusy(true); setError(null)
    try {
      const ex = await send('POST', '/exemplars', { policyId: policy.policyId, text: content, label, source: 'policy-manager', actor: loadActor() })
      setSaved(`${ex.exemplarId} saved as ${label}`)
    } catch (err) { setError(err.message) } finally { setBusy(false) }
  }
  return (
    <div className="space-y-3">
      <p className="text-xs text-gray-400">Runs only this policy through every layer it lists, ignoring the uncertainty band (30 s budget). Paste text or JSON.</p>
      <textarea className={`${inputCls} font-mono`} rows={6} value={content} onChange={e => setContent(e.target.value)} placeholder="Content to test…" />
      <div className="flex flex-wrap items-center gap-2">
        <select className={`${inputCls} w-48`} value={checkpoint} onChange={e => setCheckpoint(e.target.value)}>{policy.scope.checkpoints.map(c => <option key={c}>{c}</option>)}</select>
        <button disabled={busy || !content.trim()} onClick={run} className="flex items-center gap-1 rounded-lg bg-sky-600 px-3 py-1.5 text-sm text-white hover:bg-sky-500 disabled:opacity-50"><Play className="h-4 w-4" />Run</button>
        <button disabled={busy || !content.trim()} onClick={() => exemplar('violation')} className="rounded-lg border border-red-700 px-3 py-1.5 text-xs text-red-300 hover:bg-red-950/40 disabled:opacity-50">Save as violation exemplar</button>
        <button disabled={busy || !content.trim()} onClick={() => exemplar('benign')} className="rounded-lg border border-emerald-700 px-3 py-1.5 text-xs text-emerald-300 hover:bg-emerald-950/40 disabled:opacity-50">Save as benign exemplar</button>
        {verdict && <button onClick={() => navigate('/trust-safety/inspector', { state: { verdict } })} className="flex items-center gap-1 text-xs text-sky-400 hover:underline"><ExternalLink className="h-3.5 w-3.5" />Open in Inspector</button>}
      </div>
      {saved && <p className="text-xs text-emerald-300">{saved}</p>}
      {verdict && <VerdictView verdict={verdict} />}
    </div>
  )
}

function NewPolicy({ onCreate, onCancel, busy }) {
  const [p, setP] = useState({ policyId: 'TS-', name: '', category: 'scam', checkpoints: ['message'], layers: ['rules', 'llm_judge'], severity: 'medium', constitution: '' })
  const set = (k, v) => setP(x => ({ ...x, [k]: v }))
  const toggle = (k, v) => set(k, p[k].includes(v) ? p[k].filter(x => x !== v) : [...p[k], v])
  return (
    <div className="space-y-3 rounded-xl border border-sky-800 bg-gray-900/80 p-4">
      <h3 className="text-sm font-semibold text-gray-200">New policy (created as draft)</h3>
      <div className="grid gap-3 md:grid-cols-3">
        <Field label="Policy id"><input className={`${inputCls} font-mono`} value={p.policyId} onChange={e => set('policyId', e.target.value.toUpperCase())} /></Field>
        <Field label="Name"><input className={inputCls} value={p.name} onChange={e => set('name', e.target.value)} /></Field>
        <Field label="Category"><input className={inputCls} value={p.category} onChange={e => set('category', e.target.value)} /></Field>
      </div>
      <Field label="Checkpoints"><div className="flex flex-wrap gap-2">{CHECKPOINTS.map(c => <button key={c} type="button" onClick={() => toggle('checkpoints', c)} className={`rounded-full border px-2.5 py-0.5 font-mono text-xs ${p.checkpoints.includes(c) ? 'border-sky-500 bg-sky-500/15 text-sky-200' : 'border-gray-700 text-gray-500'}`}>{c}</button>)}</div></Field>
      <Field label="Layers"><div className="flex flex-wrap gap-2">{LAYERS.map(l => <button key={l} type="button" onClick={() => toggle('layers', l)} className={`rounded-full border px-2.5 py-0.5 font-mono text-xs ${p.layers.includes(l) ? 'border-sky-500 bg-sky-500/15 text-sky-200' : 'border-gray-700 text-gray-500'}`}>{l}</button>)}</div></Field>
      <Field label="Constitution"><textarea className={`${inputCls} font-mono`} rows={5} value={p.constitution} onChange={e => set('constitution', e.target.value)} /></Field>
      <div className="flex justify-end gap-2">
        <button onClick={onCancel} className="rounded-lg px-3 py-1.5 text-sm text-gray-400 hover:text-gray-200">Cancel</button>
        <button disabled={busy} onClick={() => onCreate({ policyId: p.policyId, name: p.name, category: p.category, severity: p.severity, scope: { checkpoints: p.checkpoints, contentTypes: ['text', 'json'] }, layers: p.layers, constitution: p.constitution })}
          className="rounded-lg bg-sky-600 px-3 py-1.5 text-sm text-white hover:bg-sky-500 disabled:opacity-50">Create draft</button>
      </div>
    </div>
  )
}

export default function PolicyManager() {
  const [policies, setPolicies] = useState([])
  const [selectedId, setSelectedId] = useState(null)
  const [tab, setTab] = useState('overview')
  const [error, setError] = useState(null)
  const [busy, setBusy] = useState(false)
  const [creating, setCreating] = useState(false)
  const [actor, setActor] = useState(loadActor)
  const [adminToken, setAdminToken] = useState(loadAdminToken)

  const load = useCallback(async () => {
    try {
      const res = await safeJson(await fetch(`${API}/policies`))
      const list = (res?.data || []).sort((a, b) => a.policyId.localeCompare(b.policyId))
      setPolicies(list)
      setSelectedId(id => id || list[0]?.policyId || null)
    } catch (err) { setError(err.message) }
  }, [])
  useEffect(() => { load() }, [load])

  const policy = useMemo(() => policies.find(p => p.policyId === selectedId) || null, [policies, selectedId])
  const mutate = async (fn) => {
    if (!actor.trim()) { setError('Enter your name as actor first'); return }
    setBusy(true); setError(null)
    try { await fn(); await load() } catch (err) { setError(err.message); throw err } finally { setBusy(false) }
  }
  const save = (changes, reason) => mutate(() => send('PATCH', `/policies/${selectedId}`, { changes, reason, actor })).catch(() => {})
  const rollback = (version) => mutate(() => send('POST', `/policies/${selectedId}/rollback`, { version, actor })).catch(() => {})
  const setMode = (mode, overrideGates, reason) => mutate(() => send('POST', `/policies/${selectedId}/mode`, { mode, overrideGates, reason, actor }))
  const create = (def) => mutate(async () => { const p = await send('POST', '/policies', { policy: def, actor }); setCreating(false); setSelectedId(p.policyId) }).catch(() => {})

  return (
    <div className="space-y-6">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold text-gray-100">Policy Manager</h1>
          <p className="text-sm text-gray-400">Versioned safety policies: constitutions, layers, thresholds, evidence-gated promotion and dry runs.</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <input value={actor} onChange={e => { setActor(e.target.value); saveActor(e.target.value) }} placeholder="Your name (actor)" className="rounded-lg border border-gray-700 bg-gray-950 px-3 py-1.5 text-sm text-gray-100" />
          <input type="password" value={adminToken} onChange={e => { setAdminToken(e.target.value); saveAdminToken(e.target.value) }} placeholder="Admin token" className="rounded-lg border border-gray-700 bg-gray-950 px-3 py-1.5 text-sm text-gray-100" />
          <button onClick={() => setCreating(true)} className="flex items-center gap-1 rounded-lg bg-sky-600 px-3 py-1.5 text-sm text-white hover:bg-sky-500"><Plus className="h-4 w-4" />New policy</button>
        </div>
      </header>

      {error && <div className="rounded-lg border border-red-800 bg-red-950/40 p-3 text-sm text-red-300">{error}</div>}
      {creating && <NewPolicy onCreate={create} onCancel={() => setCreating(false)} busy={busy} />}

      <div className="grid gap-6 lg:grid-cols-[20rem_1fr]">
        <aside className="rounded-xl border border-gray-800 bg-gray-900/60 p-2">
          <ul className="max-h-[75vh] space-y-1 overflow-y-auto">
            {policies.map(p => (
              <li key={p.policyId}>
                <button onClick={() => setSelectedId(p.policyId)} className={`w-full rounded-lg px-3 py-2 text-left hover:bg-gray-800 ${p.policyId === selectedId ? 'bg-gray-800' : ''}`}>
                  <span className="flex items-center justify-between gap-2">
                    <span className="truncate font-mono text-xs text-gray-200">{p.policyId}</span>
                    <span className={`rounded px-1.5 py-0.5 text-[10px] ${MODE_STYLES[p.mode]}`}>{p.mode}</span>
                  </span>
                  <span className="block truncate text-xs text-gray-500">{p.name}</span>
                  <span className="block text-[10px] text-gray-600">P {pct(p.metrics?.precision)} · R {pct(p.metrics?.recall)} · {p.layers.join(' › ')}</span>
                </button>
              </li>
            ))}
          </ul>
        </aside>

        {policy && (
          <section className="rounded-xl border border-gray-800 bg-gray-900/60 p-5">
            <div className="mb-4 flex flex-wrap items-center gap-2">
              <h2 className="font-mono text-sm text-gray-100">{policy.policyId}</h2>
              <span className={`rounded px-2 py-0.5 text-xs ${MODE_STYLES[policy.mode]}`}>{policy.mode}</span>
              <span className="text-xs text-gray-500">v{policy.version} · {policy.severity} · fail-{policy.failMode}</span>
            </div>
            <nav className="mb-5 flex flex-wrap gap-1 border-b border-gray-800">
              {TABS.map(([key, label, Icon]) => (
                <button key={key} onClick={() => setTab(key)} className={`flex items-center gap-1 border-b-2 px-3 py-2 text-sm ${tab === key ? 'border-sky-500 text-sky-200' : 'border-transparent text-gray-400 hover:text-gray-200'}`}><Icon className="h-4 w-4" />{label}</button>
              ))}
            </nav>
            {tab === 'overview' && <Overview policy={policy} onSave={save} busy={busy} />}
            {tab === 'constitution' && <Constitution policy={policy} onSave={save} busy={busy} />}
            {tab === 'versions' && <Versions policy={policy} onRollback={rollback} busy={busy} />}
            {tab === 'evidence' && <Evidence policy={policy} onMode={setMode} busy={busy} />}
            {tab === 'dryrun' && <DryRun policy={policy} busy={busy} setBusy={setBusy} setError={setError} />}
          </section>
        )}
      </div>
    </div>
  )
}
