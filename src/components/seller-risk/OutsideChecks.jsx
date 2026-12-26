// src/components/seller-risk/OutsideChecks.jsx — what outside services were asked about the seller and what they said (seller verification Task 4).
// Only to read: a check costs money and is started by the command of the operator.
import Block from './Block'
import { checkText } from './honestAssessmentFormat'
import { NOT_READ, SWITCHED_OFF, checkLines, shownChecks, stateText } from './outsideChecksFormat'

const Badge = ({ children, className }) => <span className={`rounded px-2 py-0.5 ${className}`}>{children}</span>

function OutsideCheck({ check, honest }) {
  return (
    <li className="space-y-1 rounded-lg border border-gray-800 bg-gray-950/60 p-3">
      <div className="flex flex-wrap items-center gap-2">
        <h5 className="font-semibold text-white">{checkText(check.check)}</h5>
        <Badge className="bg-gray-700/60 text-gray-300">{stateText(check.state)}</Badge>{' '}
        {check.isTest && <Badge className="bg-amber-500/15 text-amber-300">Test</Badge>}
      </div>
      {checkLines(check, honest).map(({ text, isWarning }) => <p key={text} className={isWarning ? 'text-amber-300' : ''}>{text}</p>)}
    </li>
  )
}

/** @param {{ verification?: object, honest?: object|null }} props verification: verificationView of the backend; without it there is nothing to say */
export default function OutsideChecks({ verification, honest }) {
  if (!verification) return null
  return (
    <Block title="Checks by an outside service">
      {verification.state === 'unavailable' && <p className="text-amber-300">{NOT_READ}</p>}
      {verification.state === 'off' && <p className="text-gray-400">{SWITCHED_OFF}</p>}
      {verification.checks.length > 0 && <ul className="grid gap-3 sm:grid-cols-2">{shownChecks(verification).map(c => <OutsideCheck key={c.check} check={c} honest={honest} />)}</ul>}
    </Block>
  )
}
