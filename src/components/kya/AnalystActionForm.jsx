// src/components/kya/AnalystActionForm.jsx — one analyst action (admin token + reviewer token). The reason is a code; suspend
// and revoke ask for a confirmation in the page. The result (including "waiting for a second reviewer") goes to the parent
// through `onResult` (null when a request starts), which keeps it on screen after this form is replaced by the refreshed data. Nothing is automatic.
import { useEffect, useRef, useState } from 'react'
import { ShieldCheck } from 'lucide-react'
import { kyaAnalystAction } from './kyaApi'
import { createFlight } from './useKyaLoad'
import { ANALYST_REASONS, ACTION_LABELS, CONFIRM_TEXT, needsConfirm, actionResultText, actionErrorNote } from './kyaFormat'

const select = 'rounded border border-gray-700 bg-gray-950 px-2 py-1 text-gray-100'

export default function AnalystActionForm({ actions, subject, pathFor, disabled = false, onResult }) {
  const [action, setAction] = useState(actions[0])
  const [reason, setReason] = useState('')
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  const [missing, setMissing] = useState(false)
  const [flight] = useState(createFlight)
  const submitButton = useRef(null)
  const alive = useRef(true)
  useEffect(() => { alive.current = true; return () => { alive.current = false } }, [])
  const label = ACTION_LABELS[action] ?? action
  const send = () => flight(async () => {
    setBusy(true); onResult(null)
    let note
    try {
      note = { ok: true, text: `${subject}: ${actionResultText(action, await kyaAnalystAction(pathFor(action), reason))}` }
    } catch (e) { note = { ok: false, text: `${subject}: ${actionErrorNote(label, e)}` } }
    if (alive.current) { setBusy(false); setConfirming(false) }
    onResult(note)
  })
  const submit = () => {
    if (!reason) { setMissing(true); return }   // nothing was asked of the server: no result, no reload
    if (needsConfirm(action)) setConfirming(true); else send()
  }
  const off = busy || disabled
  return (
    <div className="flex flex-wrap items-center gap-2 py-1 text-xs">
      <ShieldCheck aria-hidden="true" className="h-4 w-4 text-indigo-300" />
      {actions.length > 1 && <select aria-label={`Action for ${subject}`} value={action} disabled={off} onChange={e => { setAction(e.target.value); setConfirming(false) }} className={select}>{actions.map(a => <option key={a} value={a}>{ACTION_LABELS[a] ?? a}</option>)}</select>}
      <select aria-label={`Reason for ${subject}`} value={reason} disabled={off} onChange={e => { setReason(e.target.value); setMissing(false); setConfirming(false) }} className={select}><option value="">Reason…</option>{ANALYST_REASONS.map(r => <option key={r} value={r}>{r}</option>)}</select>
      <button type="button" ref={submitButton} aria-label={`${label}: ${subject}`} disabled={off} onClick={submit} className="rounded bg-indigo-600 px-3 py-1 font-medium text-white hover:bg-indigo-500 disabled:opacity-50">{busy ? 'Working…' : label}</button>
      {missing && <span role="alert" className="text-red-300">Pick a reason.</span>}
      {confirming && (
        <div role="group" aria-label={`Confirm: ${label} ${subject}`} className="flex flex-wrap items-center gap-2 rounded-md border border-amber-700/60 bg-amber-900/20 p-2 text-amber-100">
          <span>{label} {subject}? {CONFIRM_TEXT[action]}</span>
          <button type="button" disabled={off} onClick={send} className="rounded bg-amber-600 px-3 py-1 font-medium text-white hover:bg-amber-500 disabled:opacity-50">Confirm</button>
          <button type="button" autoFocus disabled={busy} onClick={() => { setConfirming(false); submitButton.current?.focus() }} className="rounded border border-gray-700 px-3 py-1 text-gray-200">Cancel</button>
        </div>
      )}
    </div>
  )
}
