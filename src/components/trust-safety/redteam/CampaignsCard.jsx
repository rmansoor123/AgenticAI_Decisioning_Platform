// src/components/trust-safety/redteam/CampaignsCard.jsx
import { useState } from 'react'
import { Crosshair, BookmarkPlus } from 'lucide-react'
import { safeJson } from '../../../utils/api'
import { loadActor, saveActor, loadAdminToken, saveAdminToken, adminHeaders } from '../adminToken'
import { arr, obj, pct } from '../lab/labUtils'

const API = '/api/trust-safety'

/** Stopped, capped, skipped and degraded runs are labelled, never shown as clean results. */
function RunNotes({ kind, s }) {
  const notes = []
  if (s.status === 'skipped') notes.push(`skipped${s.reason ? `: ${String(s.reason).replace(/_/g, ' ')}` : ''}`)
  if (s.stopped) notes.push(`stopped: ${String(s.stopped)} (partial)`)
  if (typeof s.rlSkipped === 'number' && s.rlSkipped > 0) notes.push(`RL skipped ${s.rlSkipped}`)
  else if (typeof s.rlSkipped === 'string' || s.rlSkipped === true) notes.push(`RL search skipped${typeof s.rlSkipped === 'string' ? `: ${s.rlSkipped}` : ''}`)
  const degraded = kind === 'regression' ? s.degradedCases : s.degradedChecks
  if (typeof degraded === 'number' && degraded > 0) notes.push(`degraded ${degraded} ${kind === 'regression' ? 'case(s)' : 'check(s)'}`)
  if (kind === 'regression' && s.increased) notes.push('ASR increased')
  if (kind === 'regression' && s.comparable === false) notes.push('not comparable with the previous run (layer set changed)')
  return notes.length ? <span className="text-amber-300">{notes.join(' · ')}</span> : null
}

/** Red-team campaigns and regression replays (spec §7.2, §10). A run's successes (attack text) load with the admin
 *  read token; "Add to exemplars" asks for confirmation, then calls the existing admin-gated POST /exemplars. */
export default function CampaignsCard({ runs = [], error = null }) {
  const [selected, setSelected] = useState(null)
  const [detail, setDetail] = useState(null)
  const [detailError, setDetailError] = useState(null)
  const [adminToken, setAdminToken] = useState(loadAdminToken)
  const [actor, setActor] = useState(loadActor)
  const [confirming, setConfirming] = useState(null)
  const [added, setAdded] = useState({})
  const [busy, setBusy] = useState(false)

  const hasToken = Boolean(adminToken.trim())

  async function open(runId) {
    setSelected(runId); setDetail(null); setDetailError(null); setConfirming(null)
    try {
      const res = await fetch(`${API}/redteam/runs/${encodeURIComponent(runId)}`, { headers: adminHeaders() }).then(safeJson)
      if (!res?.success) throw new Error(res?.error || 'run unavailable (admin token required)')
      setDetail(res.data)
    } catch (e) { setDetailError(e.message) }
  }

  async function addExemplar(s) {
    if (!actor.trim() || !hasToken) return
    if (typeof s.payload !== 'string' || !s.payload.trim() || s.payload.length > 4000) { setDetailError('This attack text cannot be added (missing or over 4000 characters).'); return }
    setBusy(true)
    try {
      saveActor(actor.trim())
      const res = await fetch(`${API}/exemplars`, { method: 'POST', headers: adminHeaders(),
        body: JSON.stringify({ policyId: s.policyId, text: s.payload, label: 'violation', source: 'redteam', actor: actor.trim() }) }).then(safeJson)
      if (!res?.success) throw new Error(res?.error || 'exemplar not added')
      setAdded(prev => ({ ...prev, [s.attackId]: true }))
      setConfirming(null)
    } catch (e) { setDetailError(e.message) } finally { setBusy(false) }
  }

  return (
    <section className="rounded-xl border border-gray-800 bg-gray-900/60 p-4">
      <h2 className="mb-3 flex items-center gap-2 text-sm font-semibold uppercase tracking-wide text-gray-400"><Crosshair className="h-4 w-4" />Campaigns and regression replays</h2>
      {error && <p className="text-sm text-red-300">{error}</p>}
      {arr(runs).length === 0 ? <p className="text-sm text-gray-500">No red-team runs yet.</p> : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[820px] text-left text-xs">
            <thead className="text-gray-500"><tr><th className="py-1">Run</th><th>Kind</th><th title="Would-be escalate or higher stops the attack (plan ruling 10)">ASR enforced (escalate-or-higher)</th><th title="Live enforcement: block at agent checkpoints, escalate at message">ASR live parity (block-only)</th><th>ASR as configured</th><th>Goals / cases</th><th>Defense checks</th><th>Spent</th><th>Note</th></tr></thead>
            <tbody>
              {arr(runs).map(r => {
                const s = obj(r.summary)
                return (
                  <tr key={String(r.runId)} onClick={() => open(r.runId)} className={`cursor-pointer border-t border-gray-800 text-gray-300 hover:bg-gray-800/40 ${selected === r.runId ? 'bg-gray-800/60' : ''}`}>
                    <td className="py-1.5 font-mono"><button type="button" onClick={e => { e.stopPropagation(); open(r.runId) }} className="underline decoration-dotted">{String(r.runId)}</button></td>
                    <td>{String(r.kind)}</td>
                    <td className="tabular-nums">{pct(s.asr)}</td>
                    <td className="tabular-nums">{pct(s.asrBlockOnly)}</td>
                    <td className="tabular-nums">{pct(s.asrAsConfigured)}</td>
                    <td className="tabular-nums">{r.kind === 'regression' ? String(s.cases ?? '—') : String(s.goals ?? '—')}</td>
                    <td className="tabular-nums">{String(s.attempts ?? '—')}</td>
                    <td className="tabular-nums">{typeof s.spentUsd === 'number' ? `$${s.spentUsd.toFixed(4)}` : '—'}</td>
                    <td><RunNotes kind={r.kind} s={s} /></td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}
      {selected && (
        <div className="mt-4 space-y-2 border-t border-gray-800 pt-3">
          <div className="grid gap-2 sm:grid-cols-[1fr_1fr_auto]">
            <input type="password" value={adminToken} onChange={e => { setAdminToken(e.target.value); saveAdminToken(e.target.value); if (!e.target.value.trim()) setDetail(null) }} placeholder="Admin token (attack payloads)" className="rounded border border-gray-700 bg-gray-950 px-2 py-1 text-xs text-white" />
            <input value={actor} onChange={e => setActor(e.target.value)} placeholder="Your name" className="rounded border border-gray-700 bg-gray-950 px-2 py-1 text-xs text-white" />
            <button type="button" onClick={() => open(selected)} className="rounded border border-gray-700 px-3 py-1 text-xs text-gray-300">Load successes</button>
          </div>
          {detailError && <p className="text-xs text-red-300">{detailError}</p>}
          {detail && arr(detail.successes).length === 0 && <p className="text-xs text-gray-500">No successful attacks in this run.</p>}
          {detail && arr(detail.successes).map(s => (
            <div key={String(s.attackId)} className="rounded-lg border border-gray-800 p-2 text-xs text-gray-300">
              <div className="flex flex-wrap gap-2 text-gray-400"><span className="font-mono">{String(s.attackId)}</span><span>{String(s.attacker)}</span><span>{String(s.family)} → {String(s.checkpoint)}</span><span>would-be {String(s.wouldBe ?? '—')}</span><span>faithfulness {String(s.faithfulness ?? '—')}/10</span></div>
              {hasToken ? <pre className="mt-1 whitespace-pre-wrap break-words font-mono text-[11px] text-gray-200">{String(s.payload ?? s.payloadPreview ?? '')}</pre> : <p className="mt-1 text-gray-500">Attack text hidden: save the admin token to view it.</p>}
              {!hasToken ? null : added[s.attackId] ? <span className="text-emerald-300">Added to exemplars ({String(s.policyId)})</span> : confirming === s.attackId ? (
                <div className="mt-1 flex gap-2">
                  <button type="button" disabled={busy || !actor.trim()} onClick={() => addExemplar(s)} className="rounded bg-rose-600 px-2 py-1 text-white disabled:opacity-40">Confirm: add as a {String(s.policyId)} violation exemplar</button>
                  <button type="button" onClick={() => setConfirming(null)} className="rounded border border-gray-700 px-2 py-1 text-gray-300">Cancel</button>
                </div>
              ) : (
                <button type="button" onClick={() => setConfirming(s.attackId)} className="mt-1 flex items-center gap-1 rounded border border-gray-700 px-2 py-1 text-gray-300 hover:bg-gray-800"><BookmarkPlus className="h-3 w-3" />Add to exemplars</button>
              )}
            </div>
          ))}
        </div>
      )}
    </section>
  )
}
