// src/components/seller-risk/ReviewPriority.jsx — whom to look at first, on the page of one seller (seller plan S3 Task 4): the priority, what speaks for
// and against an earlier look, what was not known, and that it is a suggestion only.
import Block from './Block'
import {
  NOT_MADE, NOT_WAITING, NO_REASONS, ORIGIN, SIMULATED_SELLER, STRONGEST_ONLY, SUGGESTION, UNAVAILABLE, UNREADABLE, answeredText, madeText, noteLines, outdatedLines, pointsText, priorityText, reasonGroups, reasonText
} from './reviewPriorityFormat'

function Reasons({ reasons }) {
  const groups = reasonGroups(reasons)
  return (
    <>
      {!reasons.some(r => r.points > 0) && <p>{NO_REASONS}</p>}
      {groups.map(({ title, list }) => (
        <div key={title} className="space-y-1">
          <h5 className="text-xs font-semibold uppercase tracking-wide text-gray-400">{title}</h5>
          <ul className="list-disc space-y-1 pl-5">{list.map(r => <li key={r.code}>{reasonText(r.code)} <span className="text-gray-400">({pointsText(r)})</span></li>)}</ul>
        </div>
      ))}
      {reasons.length > 0 && <p className="text-gray-400">{STRONGEST_ONLY}</p>}
    </>
  )
}

function Made({ priority, isWaiting }) {
  const notes = noteLines(priority.notes)
  return (
    <>
      <p className="text-base font-semibold text-white">{priorityText(priority.priority)}</p>
      {!isWaiting && <p>{NOT_WAITING}</p>}
      {priority.simulated && <p className="text-amber-300">{SIMULATED_SELLER}</p>}
      {priority.state === 'outdated' && outdatedLines(priority).map(line => <p key={line} className="text-amber-300">{line}</p>)}
      {notes.length > 0 && <ul className="list-disc space-y-1 pl-5 text-amber-300">{notes.map(n => <li key={n}>{n}</li>)}</ul>}
      <Reasons reasons={priority.reasons} />
      <p>{answeredText(priority)}</p>
      <p className="text-amber-200">{SUGGESTION} {ORIGIN}</p>
      <p className="text-gray-500">{madeText(priority)}</p>
    </>
  )
}

const WITHOUT = { unreadable: UNREADABLE, unavailable: UNAVAILABLE }

/** @param {{ priority?: object, status?: string }} props priority: reviewPriorityView of the backend, nothing when none was made; status: of the seller now */
export default function ReviewPriority({ priority, status }) {
  const isMade = ['current', 'outdated'].includes(priority?.state)
  return (
    <Block title="Review priority">
      <div className="space-y-2">
        {isMade ? <Made priority={priority} isWaiting={status === 'UNDER_REVIEW'} /> : <p className={priority ? 'text-amber-300' : 'text-gray-400'}>{priority ? WITHOUT[priority.state] ?? UNREADABLE : NOT_MADE}</p>}
      </div>
    </Block>
  )
}
