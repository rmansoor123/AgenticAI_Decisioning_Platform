// src/components/kya/LiabilityActions.jsx — what a reviewer can do with one liability case (plan K4 Task 6). Beside every control stands
// who may use it, who acted before, what is still missing, and why the server would refuse. No party is chosen in advance, and every
// action asks once more, with what it will do. The page sends the request.
import AnalystActionForm from './AnalystActionForm'
import PrincipalNote from './PrincipalNote'
import {
  NO_PARTY_TEXT, PARTIES, REOPEN_REASON_TEXT, REVERSAL_REASON_TEXT, approvalsFor, canReopen, confirmReason, confirmResult, confirmSteps, isOverride, partyText,
  recoverBlocks, recoverResult, recoverSteps, reopenResult, resumes, reverseResult, reverseSteps, usd
} from './liabilityFormat'

const LABELS = Object.freeze({ confirm: 'Confirm', recover: 'Recover', reverse: 'Reverse', reopen: 'Reopen' })

export function ConfirmText({ c, party, evaluation }) {
  return (
    <>
      <p>Confirm that {partyText(party)} carries the loss of case {c.liabilityId}? {isOverride(c, party) ? `This is not what the rules suggest (${partyText(c.proposed.party)}); it is recorded as an override.` : 'This is what the rules suggest; the decision is yours, and your reviewer id is stored with it.'}</p>
      {party === 'principal' && <PrincipalNote evaluation={evaluation} rulesVersion={c.proposal.version} />}
      <p>{confirmSteps(c, party)} No money moves with a confirmation.</p>
    </>
  )
}
export function RecoverText({ c }) {
  const started = resumes(c) ? c.recovery : null
  const amountCents = started?.amountCents ?? c.dispute?.loss?.amountCents
  const balance = c.reserve?.balanceCents
  return (
    <>
      <p>Take {usd(amountCents)} from the reserve of operator <span className="font-mono">{c.operatorId}</span>?</p>
      {started
        ? <p>This recovery was started before. The server finishes what is missing of it; a part that is in the ledger already is not taken again.</p>
        : <p>The reserve holds {Number.isFinite(balance) ? usd(balance) : 'an amount that cannot be read'} now{Number.isFinite(balance) && Number.isFinite(amountCents) ? ` and ${usd(balance - amountCents)} afterwards` : ''}. The whole loss is taken, or nothing.</p>}
    </>
  )
}

function Step({ title, blocks = [], children }) {
  return (
    <div className="border-t border-gray-800 py-2 first:border-t-0">
      <p className="font-semibold text-gray-200">{title}</p>
      {children}
      {blocks.map(b => <p key={b} className="text-amber-300">Not possible now: {b}</p>)}
    </div>
  )
}

function ConfirmStep({ c, evaluation, form, send }) {
  const parties = PARTIES.filter(p => p !== 'operator' || c.operatorId)
  const first = c.pendingApproval
  return (
    <Step title="Confirm who carries the loss">
      {!c.proposed.party && <p className="text-amber-300">{NO_PARTY_TEXT}</p>}
      <ul className="list-disc pl-5 text-gray-400">{parties.map(p => { const { people, why } = approvalsFor(c, p); return <li key={p}>{partyText(p)}: {people === 1 ? 'one reviewer' : `two different reviewers (${why.join(', and ')})`}</li> })}{!c.operatorId && <li>The operator cannot be chosen: the records do not name one for this purchase.</li>}</ul>
      {first && <p className="text-amber-300">First approval for {partyText(first.party)} by {first.reviewerId}. Still missing: a second, different reviewer for the same party, within 24 hours of the first.</p>}
      <AnalystActionForm {...form} actions={['confirm']} choices={parties.map(p => [p, `${partyText(p)}${p === c.proposed.party ? ' (suggested)' : ''}`])} choiceName="Party" placeholder="Choose a party…" missingText="Choose a party."
        confirm={(_action, party) => <ConfirmText c={c} party={party} evaluation={evaluation} />}
        onSubmit={(_action, party) => send('confirm', { party, reasonCode: confirmReason(c, party) }, r => confirmResult(party, r))} />
    </Step>
  )
}

/** `onAction({ action, label, body, describe })`: `body` carries the version on screen. */
export default function LiabilityActions({ c, evaluation = null, running = null, disabled = false, onAction }) {
  const send = (action, body, describe) => onAction({ action, label: LABELS[action], body: { version: c.version, ...body }, describe })
  const form = { subject: `case ${c.liabilityId}`, labels: LABELS, running, disabled }
  const blocks = c.status === 'confirmed' ? recoverBlocks(c) : []
  const reasons = (texts) => ({ choices: Object.entries(texts) })
  return (
    <div>
      {c.status === 'proposed' && <ConfirmStep c={c} evaluation={evaluation} form={form} send={send} />}
      {c.status === 'confirmed' && (
        <Step title="Recover the loss from the operator's reserve" blocks={blocks}>
          {blocks.length === 0 && <p className="text-gray-400">{recoverSteps(c)}</p>}
          <AnalystActionForm {...form} disabled={disabled || blocks.length > 0} actions={['recover']} choices={null} confirm={() => <RecoverText c={c} />} onSubmit={() => send('recover', {}, recoverResult)} />
        </Step>
      )}
      {c.status === 'recovered' && (
        <Step title="Give the recovery back">
          <p className="text-gray-400">{reverseSteps(c)}{c.recovery?.reversal ? ' A reversal was started and is not finished; starting it again completes it.' : ''}</p>
          <AnalystActionForm {...form} actions={['reverse']} {...reasons(REVERSAL_REASON_TEXT)} confirm={() => <p>Give {usd(c.recovery?.amountCents)} back to the reserve of operator <span className="font-mono">{c.operatorId}</span>? The whole recovery is given back, or nothing.</p>} onSubmit={(_a, reasonCode) => send('reverse', { reasonCode }, reverseResult)} />
        </Step>
      )}
      {canReopen(c) && (
        <Step title="Reopen the case">
          <p className="text-gray-400">One reviewer is enough to reopen. The next confirmation then needs two different reviewers.{c.recovery?.status === 'pending' ? ' It is refused if a part of the started recovery is in the ledger already.' : ''}</p>
          <AnalystActionForm {...form} actions={['reopen']} {...reasons(REOPEN_REASON_TEXT)} confirm={() => <p>Reopen this case? The confirmation of {partyText(c.confirmedParty)} by {[c.confirmed?.firstReviewerId, c.confirmed?.reviewerId].filter(Boolean).join(' and ') || 'a reviewer'} no longer counts; it stays in the history.</p>} onSubmit={(_a, reasonCode) => send('reopen', { reasonCode }, reopenResult)} />
        </Step>
      )}
    </div>
  )
}
