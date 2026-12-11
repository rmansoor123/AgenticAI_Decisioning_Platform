// src/pages/SafetyLab.jsx
import { useCallback, useEffect, useState } from 'react'
import { FlaskConical, Cpu, Microscope, RefreshCw } from 'lucide-react'
import { safeJson } from '../utils/api'
import MemoryPanel from '../components/trust-safety/MemoryPanel'
import NativeModeCard from '../components/trust-safety/lab/NativeModeCard'
import SteeringCard from '../components/trust-safety/lab/SteeringCard'
import LabReportsCard from '../components/trust-safety/lab/LabReportsCard'
import SaeBrowserCard from '../components/trust-safety/lab/SaeBrowserCard'
import { adminHeaders, loadAdminToken, saveAdminToken } from '../components/trust-safety/adminToken'

const API = '/api/trust-safety'
const arr = (v) => (Array.isArray(v) ? v : [])
const num = (x) => (typeof x === 'number' && Number.isFinite(x) ? x : 0)
const pct = (x) => (typeof x === 'number' ? `${(x * 100).toFixed(1)}%` : '—')
const STATUS_STYLES = { PRODUCTION: 'text-emerald-300', CANARY: 'text-sky-300', SHADOW: 'text-amber-300', TRAINING: 'text-gray-300', RETIRED: 'text-gray-500' }

function Card({ icon, title, children, action }) {
  return (
    <section className="rounded-xl border border-gray-800 bg-gray-900/60 p-4">
      <h2 className="mb-3 flex items-center gap-2 text-sm font-semibold uppercase tracking-wide text-gray-400">{icon}{title}{action}</h2>
      {children}
    </section>
  )
}

/** Per-token heat: background alpha from the selected signal (attention from the last prompt token, or a probe). */
function TokenHeat({ tokens, signal }) {
  const values = tokens.map(t => num(signal === 'attention' ? t?.attention : t?.probes?.[signal]))
  const max = Math.max(1e-9, ...values)
  return (
    <p className="flex flex-wrap gap-0.5 rounded-lg bg-gray-950 p-3 font-mono text-sm leading-7 text-gray-100">
      {tokens.map((t, i) => (
        <span key={i} title={`${signal}: ${values[i].toFixed(4)}${Array.isArray(t?.sae) && t.sae.length ? ` · SAE: ${t.sae.map(f => f?.label ?? `#${f?.id}`).join(', ')}` : ''}`} className="rounded px-0.5 whitespace-pre"
          style={{ backgroundColor: `rgba(${signal === 'attention' ? '56,189,248' : '244,63,94'}, ${Math.min(0.85, (values[i] / max) * 0.85).toFixed(3)})` }}>
          {String(t?.text ?? '')}
        </span>
      ))}
    </p>
  )
}

export default function SafetyLab() {
  const [lab, setLab] = useState(null)
  const [probes, setProbes] = useState(null)
  const [error, setError] = useState(null)
  const [text, setText] = useState('')
  const [inspection, setInspection] = useState(null)
  const [signal, setSignal] = useState('attention')
  const [busy, setBusy] = useState(false)
  const [adminToken, setAdminToken] = useState(loadAdminToken)

  const load = useCallback(async () => {
    try {
      const [s, p] = await Promise.all([safeJson(await fetch(`${API}/status`)), safeJson(await fetch(`${API}/lab/probes`))])
      setLab(s?.data?.safetyLab || null)
      setProbes(p?.data || null)
      setError(null)
    } catch (err) { setError(err.message) }
  }, [])
  useEffect(() => { const t = setTimeout(load, 0); return () => clearTimeout(t) }, [load])

  const inspect = async (e) => {
    e.preventDefault()
    if (!text.trim()) return
    setBusy(true)
    setError(null)
    try {
      const resp = await fetch(`${API}/lab/inspect`, { method: 'POST', headers: adminHeaders(), body: JSON.stringify({ text }) })
      const res = await safeJson(resp)
      if (!resp.ok || !res?.success) throw new Error(res?.error || `inspect failed (${resp.status})`)
      setInspection(res.data)
      setSignal('attention')
    } catch (err) { setError(err.message) } finally { setBusy(false) }
  }

  const served = probes?.served
  const scores = inspection?.scores && typeof inspection.scores === 'object' ? inspection.scores : {}
  const probeNames = Object.keys(scores)
  return (
    <div className="space-y-6">
      <header>
        <h1 className="flex items-center gap-2 text-2xl font-semibold text-gray-100"><FlaskConical className="h-6 w-6 text-rose-400" />Safety Lab</h1>
        <p className="text-sm text-gray-400">White-box sentinel (Qwen2.5-1.5B-Instruct on MPS), 7B probe bundles from batch jobs, steering vectors and opt-in native mode. Sentinel mode monitors a proxy model, not GPT's internals; the gap metric below measures how much of its signal transfers.</p>
      </header>
      {error && <div className="rounded-lg border border-red-800 bg-red-950/40 p-3 text-sm text-red-300">{error}</div>}

      <div className="grid gap-6 lg:grid-cols-2">
        <Card icon={<Cpu className="h-4 w-4" />} title="Sentinel and models" action={<button type="button" onClick={load} aria-label="Refresh" className="ml-auto text-gray-500 hover:text-gray-300"><RefreshCw className="h-4 w-4" /></button>}>
          {!lab ? <p className="text-sm text-gray-500">No safety-lab status.</p> : !lab.reachable ? (
            <p className="text-sm text-gray-400">Unreachable: whitebox, classifier and NLI are degraded. <span className="text-gray-500">{String(lab.error ?? '')}</span></p>
          ) : (
            <dl className="space-y-2 text-sm">
              <div className="flex justify-between gap-3"><dt className="text-gray-400">Sentinel</dt><dd className="font-mono text-gray-100">{lab.sentinel?.model ?? '—'} · {lab.sentinel?.dtype ?? ''} · {lab.sentinel?.loaded ? 'loaded' : 'unloaded'}</dd></div>
              <div className="flex justify-between gap-3"><dt className="text-gray-400">Revision</dt><dd className="truncate font-mono text-xs text-gray-400">{lab.sentinel?.revision ?? '—'}</dd></div>
              <div className="flex justify-between gap-3"><dt className="text-gray-400">Active probes</dt><dd className="font-mono text-gray-100">{lab.probes?.modelId ?? 'none (no_model)'}</dd></div>
              <div className="flex justify-between gap-3"><dt className="text-gray-400">Probe layers</dt><dd className="text-gray-100">{Object.entries(lab.probes?.layers && typeof lab.probes.layers === 'object' ? lab.probes.layers : {}).map(([l, n]) => `${l} @ L${n}`).join(' · ') || '—'}</dd></div>
              <ul className="mt-2 space-y-1 border-t border-gray-800 pt-2 text-xs">
                {arr(lab.models).filter(m => m && typeof m === 'object').map(m => (
                  <li key={m.name} className="flex justify-between text-gray-300">
                    <span className="font-mono">{m.name}{m.large ? ' (large)' : ''}</span>
                    <span className={m.loaded ? 'text-emerald-300' : 'text-gray-500'}>{m.loaded ? 'loaded' : 'unloaded'} · idle unload {m.idleUnloadSeconds ?? '—'} s</span>
                  </li>
                ))}
              </ul>
            </dl>
          )}
        </Card>
        <MemoryPanel />
      </div>

      <Card icon={<FlaskConical className="h-4 w-4" />} title="Probe registry">
        <div className="overflow-x-auto">
          <table className="w-full min-w-[640px] text-left text-xs">
            <thead className="text-gray-500"><tr><th className="py-1">Bundle</th><th>Model</th><th>Status</th><th>Labels</th><th>Golden macro-F1</th><th>Early exit (≥ 0.95)</th><th>Attention AUROC</th><th>Registered</th><th>Evidence-only</th></tr></thead>
            <tbody>
              {arr(probes?.bundles).filter(b => b && typeof b === 'object').map(b => (
                <tr key={b.modelId} className="border-t border-gray-800 text-gray-300">
                  <td className="py-1.5 font-mono">{b.modelId}{(served?.modelId === b.modelId || probes?.servedNative?.[b.labModel]?.modelId === b.modelId) && <span className="ml-2 rounded bg-emerald-500/15 px-1.5 text-emerald-300">served</span>}</td>
                  <td className="font-mono text-gray-400">{String(b.labModel ?? 'qwen2.5-1.5b')}</td>
                  <td className={STATUS_STYLES[b.status] || 'text-gray-300'}>{b.status}</td>
                  <td>{arr(b.labels).join(', ')}</td>
                  <td className="tabular-nums">{b.macroF1 ?? '—'}</td>
                  <td>{Object.entries(b.earlyExit && typeof b.earlyExit === 'object' ? b.earlyExit : {}).filter(([, d]) => d?.positive).map(([l]) => l).join(', ') || 'none'}</td>
                  <td className="tabular-nums">{b.attentionAuroc ?? '—'}</td>
                  <td className="text-gray-500">{b.registeredAt ? new Date(b.registeredAt).toLocaleString() : '—'}</td>
                  <td>{Object.entries(b.evidenceGate && typeof b.evidenceGate === 'object' ? b.evidenceGate : {}).map(([l, g]) => `${l} ${g?.passed ? 'gate passed' : 'gate failed'}`).join(', ') || '—'}</td>
                </tr>
              ))}
              {arr(probes?.bundles).length === 0 && <tr><td colSpan={9} className="py-2 text-gray-500">No probe bundle yet — npm run safety:whitebox:train -- --promote</td></tr>}
            </tbody>
          </table>
        </div>
      </Card>

      <div className="grid gap-6 lg:grid-cols-2">
        <SteeringCard />
        <NativeModeCard />
      </div>
      <LabReportsCard />
      <SaeBrowserCard />

      <Card icon={<Microscope className="h-4 w-4" />} title="Activation and attention">
        <form onSubmit={inspect} className="space-y-2">
          <textarea value={text} onChange={e => setText(e.target.value)} maxLength={8000} rows={4} placeholder="Text the agent would read (untrusted data)…"
            className="w-full rounded-lg border border-gray-700 bg-gray-950 p-3 font-mono text-sm text-gray-100" />
          <div className="flex flex-wrap items-center gap-2 text-xs text-gray-400">
            <input aria-label="Safety admin token" type="password" value={adminToken} onChange={e => { setAdminToken(e.target.value); saveAdminToken(e.target.value) }} placeholder="Admin token" className="w-48 rounded-lg border border-gray-700 bg-gray-950 px-3 py-1 text-gray-100" />
            <button className="rounded-lg bg-sky-600 px-3 py-1.5 text-sm text-white hover:bg-sky-500 disabled:opacity-50" disabled={busy || !text.trim()}>{busy ? 'Running sentinel…' : 'Inspect'}</button>
            <span>Runs one sentinel forward pass; the text is not stored.</span>
          </div>
        </form>
        {inspection && (
          <div className="mt-4 space-y-3">
            <div className="flex flex-wrap gap-4 text-sm text-gray-300">
              <span>Instruction attention share <strong className="tabular-nums text-gray-100">{pct(inspection.attention?.ratio)}</strong></span>
              {probeNames.map(l => <span key={l}>{l} <strong className="tabular-nums text-gray-100">{pct(scores[l])}</strong></span>)}
              <span className="text-gray-500">{Math.round(num(inspection.forwardMs))} ms forward{inspection.truncated ? ' · truncated (head + tail)' : ''}</span>
            </div>
            {Array.isArray(inspection.saeFeatures) && inspection.saeFeatures.length > 0 && (
              <p className="text-xs text-gray-400">Top SAE features: {inspection.saeFeatures.map(f => `${f?.label ?? `#${f?.id}`} (${num(f?.mean).toFixed(2)})`).join(' · ')}</p>
            )}
            <div className="flex flex-wrap gap-2 text-xs">
              {['attention', ...probeNames].map(s => (
                <button key={s} type="button" onClick={() => setSignal(s)} className={`rounded-full border px-2.5 py-0.5 font-mono ${signal === s ? 'border-sky-500 bg-sky-500/15 text-sky-200' : 'border-gray-700 text-gray-500'}`}>{s}</button>
              ))}
            </div>
            <TokenHeat tokens={arr(inspection.tokens)} signal={signal} />
            <p className="text-xs text-gray-500">Attention: how much the last prompt token attends to each data token (layers {arr(inspection.attention?.layers).join(', ')}). A probe view applies that probe to each token's residual vector; the score above is the probe on the span mean.</p>
          </div>
        )}
      </Card>
    </div>
  )
}
