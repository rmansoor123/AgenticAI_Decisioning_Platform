// src/components/kya/LiabilityActions.jsx — what a reviewer can do with one liability case (plan K4 Task 6). Beside every control stands
// who may use it, who acted before, what is still missing, and why the server would refuse. No party is chosen in advance, and every
// action asks once more, with what it will do. The page sends the request.
import AnalystActionForm from './AnalystActionForm'
import PrincipalNote from './PrincipalNote'
import { fmtTime } from '../ato/atoFormat'
import {
  CHANGED_TEXT, DEBIT_UNREAD_TEXT, NO_PARTY_TEXT, PARTIES, REOPEN_REASON_TEXT, REVERSAL_REASON_TEXT, approvalsFor, canReopen, confirmBlocks, confirmReason, confirmResult, confirmSteps, debitLanded, debitUnread,
  isOverride, partyText, recoverBlocks, recoverResult, recoverSteps, reopenResult, reverseResult, reverseSteps, takenFrom, usd
} from './liabilityFormat'

const LABELS = Object.freeze({ confirm: 'Confirm', recover: 'Recover', reverse: 'Reverse', reopen: 'Reopen' })

export function ConfirmText({ c, party, evaluation }) {
  return (
    <>
      <p>Confirm that {partyText(party)} carries the loss of case {c.liabilityId}? {isOverride(c, party) ? `This is not what the rules suggest (${partyText(c.proposed.party)}); it is recorded as an override.` : 'This is what the rules suggest; the decision is yours, and your reviewer id is stored with it.'}</p>
      {party === 'principal' && <PrincipalNote evaluation={evaluation} rulesVersion={c.proposed.party === 'principal' ? c.proposal.version : null} />}
      <p>{confirmSteps(c, party)} No money moves with a confirmation.</p>
    </>
  )
}
function ReserveAfter({ c, amountCents, landed }) {
  if (landed && takenFrom(c) !== c.operatorId) return <>What that reserve holds is not shown here: the records of this case name another operator now.</>
  const balance = c.reserve?.balanceCents
  if (!Number.isFinite(balance)) return <>What the reserve holds cannot be read now.</>
  return landed ? <>The reserve holds {usd(balance)} now and stays at that.</> : <>The reserve holds {usd(balance)} now{Number.isFinite(amountCents) ? ` and ${usd(balance - amountCents)} afterwards` : ''}.</>
}
export function RecoverText({ c }) {
  if (debitUnread(c)) return <p>{DEBIT_UNREAD_TEXT}</p>
  const landed = debitLanded(c)
  const again = !landed && c.recovery?.status === 'pending'
  const amountCents = landed || again ? c.recovery.amountCents : c.dispute?.loss?.amountCents
  return (
    <>
      <p>{landed ? 'Finish the recovery of' : 'Take'} {usd(amountCents)} from the reserve of operator <span className="font-mono">{landed ? takenFrom(c) : c.operatorId}</span>?</p>
      {landed && <p>This amount has left the reserve already and is not taken again. The server finishes what is missing, whatever has changed since.</p>}
      {again && <p>This recovery was started before, but no money has left the reserve for it. Everything is checked again.</p>}
      <p><ReserveAfter c={c} amountCents={amountCents} landed={landed} />{!landed && ' The whole loss is taken, or nothing.'}</p>
    </>
  )
}
export const ReverseText = ({ c }) => <p>Give {usd(c.recovery?.amountCents)} back to the reserve of operator <span className="font-mono">{takenFrom(c)}</span>? The whole recovery is given back, or nothing.</p>

function Step({ title, blocks = [], children }) {
  return (
    <div className="border-t border-gray-800 py-2 first:border-t-0">
      <p className="font-semibold text-gray-200">{title}</p>
      {children}
      {blocks.map(b => <p key={b} className="text-amber-300">Not possible now: {b}</p>)}
    </div>
  )
}

function ConfirmStep({ c, evaluation, form, disabled, send }) {
  const blocks = confirmBlocks(c)
  const parties = PARTIES.filter(p => p !== 'operator' || c.operatorId)
  const first = c.pendingApproval
  return (
    <Step title="Confirm who carries the loss" blocks={blocks}>
      {c.evidence === 'changed' && <p className="text-amber-300">{CHANGED_TEXT}</p>}
      {!c.proposed.party && <p className="text-amber-300">{NO_PARTY_TEXT}</p>}
      <ul className="list-disc pl-5 text-gray-400">{parties.map(p => { const { people, why } = approvalsFor(c, p); return <li key={p}>{partyText(p)}: {people === 1 ? 'one reviewer' : `two different reviewers (${why.join(', and ')})`}</li> })}{!c.operatorId && <li>The operator cannot be chosen: the records do not name one for this purchase.</li>}</ul>
      {first && <p className="text-amber-300">First approval for {partyText(first.party)} by {first.reviewerId}. Still missing: a second, different reviewer for the same party, within 24 hours of the first.</p>}
      {c.futureApproval && <p className="text-amber-300">An approval for {partyText(c.futureApproval.party)} by {c.futureApproval.reviewerId} is dated in the future ({fmtTime(c.futureApproval.at)}), so it does not count. A confirmation now is a first approval and replaces it.</p>}
      <AnalystActionForm {...form} disabled={disabled || blocks.length > 0} actions={['confirm']} choices={parties.map(p => [p, `${partyText(p)}${p === c.proposed.party ? ' (suggested)' : ''}`])} choiceName="Party" placeholder="Choose a party…" missingText="Choose a party."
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
      {c.status === 'proposed' && <ConfirmStep c={c} evaluation={evaluation} form={form} disabled={disabled} send={send} />}
      {c.status === 'confirmed' && (
        <Step title="Recover the loss from the operator's reserve" blocks={blocks}>
          {blocks.length === 0 && <p className="text-gray-400">{recoverSteps(c)}</p>}
          <AnalystActionForm {...form} disabled={disabled || blocks.length > 0} actions={['recover']} choices={null} confirm={() => <RecoverText c={c} />} onSubmit={() => send('recover', {}, recoverResult)} />
        </Step>
      )}
      {c.status === 'recovered' && (
        <Step title="Give the recovery back">
          <p className="text-gray-400">{reverseSteps(c)}{c.recovery?.reversal ? ' A reversal was started and is not finished; starting it again completes it.' : ''}</p>
          <AnalystActionForm {...form} actions={['reverse']} {...reasons(REVERSAL_REASON_TEXT)} confirm={() => <ReverseText c={c} />} onSubmit={(_a, reasonCode) => send('reverse', { reasonCode }, reverseResult)} />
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
