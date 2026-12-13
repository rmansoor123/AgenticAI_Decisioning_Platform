// One recovery case (admin): guarded checklist, the next step's form, the second-reviewer gate (a one-time token field,
// never stored), case holds, notification log (masked recipients) and history. All text from the server is rendered as
// React children only.
import { useCallback, useEffect, useRef, useState } from 'react'
import { ShieldCheck, CheckCircle2, Circle, ArrowRightCircle, Mail } from 'lucide-react'
import { recoveryRequest } from '../atoApi'
import { loadReviewerToken } from '../../trust-safety/adminToken'
import { checklistRows, secondReviewerNeeded, recoveryErrorText, fmtTime, canCloseFalsePositive, toggleFieldSelection } from '../atoFormat'
import RollbackPicker from './RollbackPicker'

const ATTEST = ['', 'id_document_checked', 'support_callback_verified', 'kyc_provider_verified']
const CLOSE_REASONS = ['no_takeover_found', 'owner_confirmed_activity', 'duplicate_case', 'owner_unreachable', 'verification_failed', 'other']
const ICON = { done: CheckCircle2, next: ArrowRightCircle, pending: Circle }

export default function RecoveryCaseCard({ caseId, onChanged }) {
  const [detail, setDetail] = useState(null)
  const [groups, setGroups] = useState(null)
  const [selected, setSelected] = useState([])
  const [bankSelected, setBankSelected] = useState(false)
  const [claimant, setClaimant] = useState('')
  const [attestation, setAttestation] = useState('')
  const [second, setSecond] = useState('')
  const [closeOutcome, setCloseOutcome] = useState('false_positive')
  const [closeReason, setCloseReason] = useState(CLOSE_REASONS[0])
  const [error, setError] = useState(null)
  const [busy, setBusy] = useState(false)
  const adminText = (e) => (e.adminRequired ? 'The admin token was rejected (set it on the Review Queue page).' : recoveryErrorText(e.message))
  const current = useRef(caseId)
  current.current = caseId
  const load = useCallback((id = caseId) => recoveryRequest(`/cases/${encodeURIComponent(id)}`, { admin: true }).then(d => { if (current.current === id) setDetail(d) }).catch(e => { if (current.current === id) setError(adminText(e)) }), [caseId])
  useEffect(() => { setDetail(null); setGroups(null); setSelected([]); setBankSelected(false); setSecond(''); setError(null); load() }, [caseId, load])
  const step = detail?.case.step
  useEffect(() => {
    if (step !== 'RESET') return
    let live = true
    recoveryRequest(`/cases/${encodeURIComponent(caseId)}/rollback-candidates`, { admin: true }).then(d => { if (live) setGroups(d.groups) }).catch(e => { if (live) setError(adminText(e)) })
    return () => { live = false }
  }, [caseId, step])
  if (!detail) return <section className="rounded-xl border border-gray-800 bg-gray-900/60 p-4 text-sm text-gray-500">{error || 'Loading case…'}</section>
  const c = detail.case
  const rows = checklistRows(c.step, c.history, c.status)
  const next = rows.find(r => r.state === 'next')?.action ?? null
  const recovering = c.step === 'OPENED' && detail.identity?.state === 'RECOVERING'   // a partial freeze (final fix Minor 1)
  const fpAllowed = canCloseFalsePositive(c.step)
  const outcome = fpAllowed ? closeOutcome : 'aborted'
  const needSecond = (action) => secondReviewerNeeded(action, { step: c.step, bankSelected, recovering })
  const run = async (action, body = {}) => {
    const gate = needSecond(action === 'close' && body.outcome === 'false_positive' ? 'close_false_positive' : action)
    if (gate && !second.trim()) { setError(recoveryErrorText('second_reviewer_required')); return }
    setBusy(true); setError(null)
    try {
      await recoveryRequest(`/cases/${encodeURIComponent(caseId)}/${action}`, { method: 'POST', admin: true, headers: { 'X-Safety-Reviewer-Token': gate ? second.trim() : loadReviewerToken() }, body })
      setSecond(''); setSelected([]); setBankSelected(false)
      await load(); onChanged()
    } catch (e) { setError(e.reviewerRequired ? recoveryErrorText('reviewer_required') : recoveryErrorText(e.message)) } finally { setBusy(false) }
  }
  const toggle = (entryId) => {
    const nextSel = toggleFieldSelection(groups, selected, entryId)
    setSelected(nextSel)
    setBankSelected(nextSel.some(id => groups?.some(g => g.entries.some(e => e.entryId === id && e.field === 'bank'))))
  }
  const terminal = c.status === 'RESOLVED'
  const gateFor = next === 'rollback' ? needSecond('rollback') : next === 'unlock'
  const closeGate = outcome === 'false_positive' && needSecond('close_false_positive')
  return (
    <section className="space-y-4 rounded-xl border border-gray-800 bg-gray-900/60 p-4">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="flex items-center gap-2 text-sm font-semibold text-gray-200"><ShieldCheck className="h-4 w-4 text-emerald-300" /><span className="font-mono">{c.caseId}</span></h2>
        <span className="text-xs text-gray-400">{c.status} · first reviewer <span className="font-mono">{c.firstReviewer}</span> · seller <span className="font-mono">{c.sellerId}</span> · {detail.identity?.state} · email {detail.identity?.email ?? '—'}</span>
      </div>
      {c.fundsLost && <p className="rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs text-red-200">Funds lost: ${c.fundsLost.amountUsd} across {c.fundsLost.payouts} settled payout(s); risk event {c.fundsLost.riskEventId} recorded for Payments Risk.</p>}
      <ol className="grid gap-1 sm:grid-cols-2">
        {rows.map(r => { const Icon = ICON[r.state]; return <li key={r.action} className={`flex items-center gap-2 text-xs ${r.state === 'done' ? 'text-emerald-300' : r.state === 'next' ? 'text-indigo-300' : 'text-gray-500'}`}><Icon className="h-4 w-4" />{r.label}</li> })}
      </ol>
      {!terminal && next && (
        <div className="space-y-2 rounded-lg border border-gray-800 p-3 text-xs text-gray-300">
          {next === 'reverify' && (
            <div className="flex flex-wrap gap-2">
              <input aria-label="Claimant device prefix" value={claimant} onChange={e => setClaimant(e.target.value)} placeholder="claimant device (12-char prefix, optional)" className="rounded-lg border border-gray-700 bg-gray-950 px-2 py-1 font-mono" />
              <select aria-label="Attestation" value={attestation} onChange={e => setAttestation(e.target.value)} className="rounded-lg border border-gray-700 bg-gray-950 px-2 py-1">{ATTEST.map(a => <option key={a} value={a}>{a || 'no attestation (simulated verifier)'}</option>)}</select>
              <span className="text-gray-500">Attempts so far: {c.reverify?.attempts ?? 0}{c.reverify?.outcome ? ` (last: ${c.reverify.outcome})` : ''}</span>
            </div>
          )}
          {next === 'rollback' && <RollbackPicker groups={groups} selected={selected} onToggle={toggle} />}
          {gateFor && (
            <input aria-label="Second reviewer token" type="password" autoComplete="off" value={second} onChange={e => setSecond(e.target.value)} placeholder="Second reviewer's token (not the first reviewer; never stored)" className="w-full rounded-lg border border-amber-600/60 bg-gray-950 px-2 py-1" />
          )}
          <button type="button" disabled={busy} onClick={() => run(next, next === 'reverify' ? { claimantDevice: claimant.trim() || null, attestation: attestation ? { reasonCode: attestation } : null } : next === 'rollback' ? { entryIds: selected } : {})} className="rounded-lg bg-indigo-600 px-3 py-1 font-medium text-white hover:bg-indigo-500 disabled:opacity-40">
            {rows.find(r => r.action === next)?.label}
          </button>
        </div>
      )}
      {!terminal && (
        <div className="flex flex-wrap items-center gap-2 text-xs text-gray-400">
          <select aria-label="Close outcome" value={outcome} onChange={e => setCloseOutcome(e.target.value)} className="rounded-lg border border-gray-700 bg-gray-950 px-2 py-1">
            {fpAllowed && <option value="false_positive">False positive</option>}
            <option value="aborted">Abort (account stays protected)</option>
          </select>
          <select aria-label="Close reason" value={closeReason} onChange={e => setCloseReason(e.target.value)} className="rounded-lg border border-gray-700 bg-gray-950 px-2 py-1">{CLOSE_REASONS.map(r => <option key={r} value={r}>{r}</option>)}</select>
          {closeGate && !gateFor && <input aria-label="Second reviewer token for close" type="password" autoComplete="off" value={second} onChange={e => setSecond(e.target.value)} placeholder="Second reviewer's token" className="rounded-lg border border-amber-600/60 bg-gray-950 px-2 py-1" />}
          <button type="button" disabled={busy} onClick={() => run('close', { outcome, reasonCode: closeReason })} className="rounded-lg border border-gray-700 px-3 py-1 hover:bg-gray-800">Close case</button>
        </div>
      )}
      {error && <p className="text-xs text-red-300">{error}</p>}
      <div className="grid gap-4 lg:grid-cols-2">
        <div>
          <h3 className="mb-1 text-xs font-semibold uppercase text-gray-500">Payout holds (by case)</h3>
          {detail.holds.length === 0 ? <p className="text-xs text-gray-500">None.</p> : (
            <ul className="space-y-1 text-xs text-gray-300">{detail.holds.map(h => <li key={h.holdId} className="font-mono">{h.holdId} · ${h.amount ?? '—'} · {h.status}{h.caseBound ? ' · until the case closes' : ''}{h.releasedToLast4 ? ` · to ****${h.releasedToLast4}` : ''}</li>)}</ul>
          )}
        </div>
        <div>
          <h3 className="mb-1 flex items-center gap-1 text-xs font-semibold uppercase text-gray-500"><Mail className="h-3 w-3" />Notifications</h3>
          {detail.notifications.length === 0 ? <p className="text-xs text-gray-500">None.</p> : (
            <ul className="space-y-1 text-xs text-gray-300">{detail.notifications.map(n => <li key={n.notificationId}>{fmtTime(n.createdAt)} · {n.kind} → {n.recipient} · <span className={n.status === 'SENT' ? 'text-emerald-300' : n.status === 'FAILED' || n.status === 'REJECTED' ? 'text-red-300' : 'text-gray-400'}>{n.status}</span>{n.lastErrorCode ? ` (${n.lastErrorCode})` : ''}</li>)}</ul>
          )}
        </div>
      </div>
      <details className="text-xs text-gray-400">
        <summary className="cursor-pointer">History ({c.history.length})</summary>
        <ul className="mt-1 space-y-0.5">{c.history.map((h, i) => <li key={i} className="font-mono">{fmtTime(h.at)} {h.action} {h.from ?? '—'}→{h.to} by {h.reviewer}{h.secondReviewer ? ' (second reviewer)' : ''}{h.codes.length ? ` [${h.codes.join(', ')}]` : ''}</li>)}</ul>
      </details>
    </section>
  )
}
