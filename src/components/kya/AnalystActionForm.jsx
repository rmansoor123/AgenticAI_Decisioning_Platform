// src/components/kya/AnalystActionForm.jsx — the controls of one analyst action. The reason is a code; suspend and revoke ask
// for a confirmation in the page. The page sends the request (kyaActions.js): `running` names an action in flight for the
// same subject, and the form is then disabled and an open confirmation closed: it would come back after the answer and take
// the focus from it. Nothing is automatic.
// `choices` ([value, text] pairs, default: the analyst reasons) is what must be picked; null: nothing. `confirm(action, choice)` gives
// the content of the confirmation; with it, every action asks.
import { useRef, useState } from 'react'
import { ShieldCheck } from 'lucide-react'
import { useResetOnChange } from '../../hooks/useResetOnChange'
import { ANALYST_REASONS, ACTION_LABELS, CONFIRM_TEXT, needsConfirm } from './kyaFormat'

const REASON_CHOICES = ANALYST_REASONS.map(r => [r, r])
const select = 'rounded border border-gray-700 bg-gray-950 px-2 py-1 text-gray-100'

export default function AnalystActionForm({ actions, subject, confirmText, confirm = null, labels = ACTION_LABELS, choices = REASON_CHOICES, choiceName = 'Reason', placeholder = 'Reason…', missingText = 'Pick a reason.', running = null, disabled = false, onSubmit }) {
  const [action, setAction] = useState(actions[0])
  const [reason, setReason] = useState('')
  const [confirming, setConfirming] = useState(false)
  const [missing, setMissing] = useState(false)
  const submitButton = useRef(null)
  useResetOnChange(running, () => setConfirming(false))
  const label = labels[action] ?? action
  const off = Boolean(running) || disabled
  const send = () => { setConfirming(false); onSubmit(action, reason) }
  const submit = () => {
    if (choices && !reason) { setMissing(true); return }   // nothing is asked of the server
    if (confirm || needsConfirm(action)) setConfirming(true); else send()
  }
  return (
    <div className="flex flex-wrap items-center gap-2 py-1 text-xs">
      <ShieldCheck aria-hidden="true" className="h-4 w-4 text-indigo-300" />
      {actions.length > 1 && <select aria-label={`Action for ${subject}`} value={action} disabled={off} onChange={e => { setAction(e.target.value); setConfirming(false) }} className={select}>{actions.map(a => <option key={a} value={a}>{labels[a] ?? a}</option>)}</select>}
      {choices && <select aria-label={`${choiceName} for ${subject}`} value={reason} disabled={off} onChange={e => { setReason(e.target.value); setMissing(false); setConfirming(false) }} className={select}><option value="">{placeholder}</option>{choices.map(([value, text]) => <option key={value} value={value}>{text}</option>)}</select>}
      <button type="button" ref={submitButton} aria-label={`${label}: ${subject}`} disabled={off} onClick={submit} className="rounded bg-indigo-600 px-3 py-1 font-medium text-white hover:bg-indigo-500 disabled:opacity-50">{label}</button>
      {running && <span className="text-amber-300">{running} is running…</span>}
      {missing && <span role="alert" className="text-red-300">{missingText}</span>}
      {confirming && (
        <div role="group" aria-label={`Confirm: ${label} ${subject}`} className="flex flex-wrap items-center gap-2 rounded-md border border-amber-700/60 bg-amber-900/20 p-2 text-amber-100">
          {confirm ? <div className="max-w-3xl space-y-2">{confirm(action, reason)}</div> : <span>{label} {subject}? {confirmText ?? CONFIRM_TEXT[action]}</span>}
          <button type="button" disabled={off} onClick={send} className="rounded bg-amber-600 px-3 py-1 font-medium text-white hover:bg-amber-500 disabled:opacity-50">Confirm</button>
          <button type="button" autoFocus onClick={() => { setConfirming(false); submitButton.current?.focus() }} className="rounded border border-gray-700 px-3 py-1 text-gray-200">Cancel</button>
        </div>
      )}
    </div>
  )
}
