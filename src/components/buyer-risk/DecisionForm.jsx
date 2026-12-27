// The three buttons of a person and the reason they need. What follows from a decision stands above the buttons.
import { KIND, NAME_MAX, NAME_NOTE, NAME_TOO_LONG, NEEDED, REASON_MAX } from './reviewFormat'

const BUTTON = 'w-full rounded-lg border border-gray-600 bg-gray-800 px-4 py-2 text-sm font-medium text-white hover:bg-gray-700 disabled:cursor-not-allowed disabled:opacity-50 sm:w-auto'

export default function DecisionForm({ kind, name, reason, onReason, saving, locked, onDecide }) {
  const { approve, refuse, review, labels, follows } = KIND[kind]
  const isTooLong = name.trim().length > NAME_MAX   // a name that another page saved
  const isReady = name.trim() !== '' && !isTooLong && reason.trim() !== ''
  return (
    <div className="space-y-3">
      <div>
        <h3 className="text-sm font-semibold text-white">What happens when you decide</h3>
        <ul className="mt-1 list-disc space-y-1 pl-5 text-sm text-gray-300">{follows.map(line => <li key={line}>{line}</li>)}</ul>
      </div>
      <label className="block text-sm text-gray-300">
        Reason (needed)
        <textarea aria-label="Reason (needed)" aria-describedby="decision-note" rows={3} maxLength={REASON_MAX} disabled={saving} value={reason} onChange={e => onReason(e.target.value)}
          placeholder="What did you look at, and what decided it?" className="mt-1 w-full rounded-lg border border-gray-700 bg-gray-950 px-3 py-2 text-sm text-gray-100" />
      </label>
      <p id="decision-note" className="text-xs text-gray-400">{NAME_NOTE}</p>
      <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap">
        {[approve, refuse, review].map(status => <button key={status} type="button" disabled={locked || !isReady} aria-describedby="decision-needs" onClick={() => onDecide(status)} className={BUTTON}>{labels[status]}</button>)}
      </div>
      <p id="decision-needs" className="text-xs text-gray-400">{saving ? 'Saving…' : isTooLong ? NAME_TOO_LONG : isReady ? '' : NEEDED}</p>
    </div>
  )
}
