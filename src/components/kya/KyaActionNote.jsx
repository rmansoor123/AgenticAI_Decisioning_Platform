// src/components/kya/KyaActionNote.jsx — the page's analyst actions, running and answered (a live region, always present).
// A starting action takes the focus to its line (the form that sent it is disabled or gone), where the answer then appears.
import { useEffect, useRef } from 'react'

function Note({ record, onDismiss }) {
  const line = useRef(null)
  useEffect(() => { line.current?.focus() }, [record.started])
  const { running, note, subject } = record
  const colour = running ? 'border-gray-700 text-gray-300' : note.ok ? 'border-emerald-800 text-emerald-300' : 'border-red-800 text-red-300'
  return (
    <div className={`flex flex-wrap items-center gap-2 rounded-md border px-3 py-2 ${colour}`}>
      <span ref={line} tabIndex={-1}>{running ? `${subject}: ${running} is running…` : note.text}</span>
      {!running && <button type="button" aria-label={`Dismiss: ${subject}`} onClick={onDismiss} className="ml-auto rounded border border-gray-700 px-2 py-0.5 text-gray-300 hover:bg-gray-800">Dismiss</button>}
    </div>
  )
}

export default function KyaActionNotes({ records, onDismiss }) {
  const region = useRef(null)
  const dismiss = (key) => { onDismiss(key); region.current?.focus() }
  return (
    <div ref={region} role="status" tabIndex={-1} className="space-y-1 text-xs">
      {Object.entries(records).filter(([, r]) => r.running || r.note).map(([key, r]) => <Note key={key} record={r} onDismiss={() => dismiss(key)} />)}
    </div>
  )
}
