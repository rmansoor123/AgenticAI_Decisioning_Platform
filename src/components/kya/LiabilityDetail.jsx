// src/components/kya/LiabilityDetail.jsx — one liability case (plan K4 Task 6; admin): what the rules suggest and why, what they do not
// know, what a person decided, and where the money is. A state that is not finished, or could not be read, is said to be so.
import { useEffect, useRef } from 'react'
import { Link } from 'react-router-dom'
import KyaLoadError from './KyaLoadError'
import PrincipalNote from './PrincipalNote'
import LiabilityActions from './LiabilityActions'
import ReserveDepositForm from './ReserveDepositForm'
import { kyaAdmin, kyaPost } from './kyaApi'
import { codeText } from './kyaCodes'
import { useKyaLoad } from './useKyaLoad'
import { fmtCents, plain } from './kyaFormat'
import {
  LATER_CHECK_OPEN_TEXT, LIABILITY_STATUS_CLASS, NO_PARTY_TEXT, POLICY_CHOICE_TEXT, PRESENT_TEXT, RACE_NOTE, STATUS_TEXT, SUPPORTS_NOTE, agentFact, disputeHref, earlierText, findingFact, flagText, hasOpenRace, historyText,
  partyText, recoveryText, reserveText
} from './liabilityFormat'
import { fmtTime } from '../ato/atoFormat'

function Block({ title, children }) {
  return <div className="space-y-1"><h3 className="text-xs font-semibold uppercase tracking-wide text-gray-400">{title}</h3>{children}</div>
}
const Items = ({ list }) => <ul className="list-disc space-y-1 pl-5">{list.map(x => <li key={x}>{x}</li>)}</ul>

function Suggestion({ c, evaluation }) {
  const p = c.proposal
  const flags = c.attentionCodes ?? []
  return (
    <Block title="Suggested by the rules">
      <p className="text-sm text-white">{p.party ? <>Suggested: {partyText(p.party)}</> : NO_PARTY_TEXT}</p>
      <p>{p.text}</p>
      {p.party === 'principal' && <PrincipalNote evaluation={evaluation} rulesVersion={p.version} />}
      {p.party === 'platform' && <p className="text-amber-200">{POLICY_CHOICE_TEXT}</p>}
      {hasOpenRace(c) && <p className="text-amber-200">{RACE_NOTE}</p>}
      {c.laterCheckOpen && <p className="text-amber-300">{LATER_CHECK_OPEN_TEXT}</p>}
      {c.evidence === 'changed' && !flags.includes('inputs_changed') && <p className="text-amber-300">The evidence has changed since this suggestion was made.</p>}
      {c.evidence === 'not_read' && <p className="text-amber-300">The evidence could not be compared with what is stored now: it could not be read.</p>}
      <p className="text-gray-400">Facts the rule looked at:</p>
      <Items list={p.facts.map(findingFact)} />
      {p.codes.length > 0 && <><p className="text-gray-400">Codes, explained:</p><ul className="list-disc space-y-1 pl-5">{p.codes.map(code => <li key={code}>{[...p.limits, ...p.unknown].find(n => n.code === code)?.text ?? codeText(code)} <span className="font-mono text-gray-500">{code}</span></li>)}</ul></>}
      {p.unknown.length > 0 && <><p className="text-gray-400">Not known:</p><Items list={p.unknown.map(n => n.text)} /></>}
      {p.limits.length > 0 && <><p className="text-gray-400">To keep in mind:</p><Items list={p.limits.map(n => n.text)} /></>}
      <p className="text-gray-500">Rules {p.version} · {fmtTime(p.at)}</p>
    </Block>
  )
}

/** What the rules say now, when the evidence is no longer the one this case rests on. */
function Present({ p }) {
  return (
    <Block title="On the evidence as it is now">
      <p className="text-amber-200">{PRESENT_TEXT}</p>
      <p>{p.party ? `Would suggest: ${partyText(p.party)}. ` : 'Would suggest nobody. '}{p.text}</p>
      {p.unknown.length > 0 && <><p className="text-gray-400">Not known:</p><Items list={p.unknown.map(n => n.text)} /></>}
      {p.limits.length > 0 && <><p className="text-gray-400">To keep in mind:</p><Items list={p.limits.map(n => n.text)} /></>}
    </Block>
  )
}

export function CaseFacts({ c, evaluation }) {
  const d = c.dispute
  const flags = c.attentionCodes ?? []
  return (
    <div className="space-y-4">
      {flags.length > 0 && <div role="alert" className="space-y-1 rounded-lg border border-red-700/60 bg-red-900/20 p-3 text-red-200">{flags.map(f => <p key={f}>{flagText(f, c.status)}</p>)}</div>}
      <Suggestion c={c} evaluation={evaluation} />
      {c.present && <Present p={c.present} />}
      <Block title="Decided by a person">
        {c.confirmed
          ? <p className="text-sm text-white">Confirmed: {partyText(c.confirmed.party)}, by {[c.confirmed.firstReviewerId, c.confirmed.reviewerId].filter(Boolean).join(' and ')} at {fmtTime(c.confirmed.at)}{c.confirmed.override ? ` (override: the rules suggested ${partyText(c.proposed.party)})` : ''}</p>
          : <p>Nobody has confirmed anything yet{c.reopened ? '; the case was reopened' : ''}.</p>}
      </Block>
      <Block title="Dispute and money">
        {d
          ? <p>Dispute {plain(d.state)}, {plain(d.reasonCategory)}, {fmtCents(d.amountCents, d.currency)} · {d.settled ? 'settled' : 'not settled'} · {d.loss ? `loss of ${fmtCents(d.loss.amountCents, d.currency)} ${d.loss.posted ? 'booked' : 'not booked yet'}` : 'no loss booked'}{d.attention ? ` · flagged in Payments: ${plain(d.attention)}` : ''}</p>
          : <p className="text-amber-300">The dispute could not be found in Payments, so its state and amount are not shown.</p>}
        <p><Link to={disputeHref(c.disputeId)} className="text-indigo-300 underline hover:text-indigo-200">Open dispute {c.disputeId}</Link></p>
        <p>{recoveryText(c.recovery)}</p>
        {(c.recovery?.earlier ?? []).map(e => <p key={e.seq} className={e.late === 'taken' ? 'text-amber-300' : 'text-gray-400'}>{earlierText(e)}</p>)}
        <p className={Number.isFinite(c.reserve?.balanceCents) && c.reserve.balanceCents >= 0 ? '' : 'text-amber-300'}>Reserve of operator <span className="font-mono">{c.operatorId ?? '—'}</span>: {reserveText(c.reserve)}</p>
      </Block>
      <Block title="Agent evidence as Payments gets it">
        {c.agentFacts ? <Items list={c.agentFacts.map(agentFact)} /> : <p className="text-amber-300">The agent evidence could not be read. That says nothing for or against anybody.</p>}
        <p className="text-amber-200">{SUPPORTS_NOTE}</p>
      </Block>
      <Block title="History"><ul className="space-y-1">{c.history.map((h, i) => <li key={i} className="font-mono text-gray-400">{historyText(h)}</li>)}</ul></Block>
      <Block title="Limits"><Items list={c.limits.map(l => l.text)} /></Block>
    </div>
  )
}

/** A new `version` reads the case again: after every answer to an action, a refusal too, and after a refresh of the page. */
export default function LiabilityDetail({ liabilityId, version, running, evaluation, onAction, onClose }) {
  const { data: c, error, loading, reload } = useKyaLoad(`/liability/${encodeURIComponent(liabilityId)}`, kyaAdmin, version)
  const panel = useRef(null)
  useEffect(() => { panel.current?.focus() }, [])
  const act = ({ action, label, body, describe }) => onAction(liabilityId, {
    label, subject: `case ${liabilityId}`, describe,
    request: () => kyaPost(`/liability/${encodeURIComponent(liabilityId)}/${action}`, body)
  })
  const deposit = ({ label, body, describe }) => onAction(`${liabilityId}/deposit`, {
    group: liabilityId, label, subject: `operator ${c.operatorId}`, describe,
    request: () => kyaPost(`/operators/${encodeURIComponent(c.operatorId)}/reserve-deposits`, body)
  })
  const off = loading || Boolean(error)   // nobody decides on what may be out of date
  return (
    <section ref={panel} tabIndex={-1} aria-label={`Liability case ${liabilityId}`} className="space-y-4 rounded-xl border border-indigo-800/60 bg-gray-950/60 p-4 text-xs text-gray-300">
      <div className="flex items-center justify-between gap-2">
        <h2 className="font-mono text-sm text-white">{liabilityId} {c && <span className={`rounded px-2 py-0.5 font-sans text-xs ${LIABILITY_STATUS_CLASS[c.status] ?? ''}`}>{STATUS_TEXT[c.status] ?? plain(c.status)}</span>}{c?.simulated && <span className="ml-2 font-sans text-xs text-gray-400">simulated</span>}</h2>
        <button type="button" onClick={onClose} className="rounded-lg border border-gray-700 px-3 py-1 hover:bg-gray-800">Close</button>
      </div>
      <KyaLoadError error={error} stale={Boolean(c)} busy={loading} onRetry={reload} />
      {!c && !error && <p className="text-gray-500">Loading…</p>}
      {c && <CaseFacts c={c} evaluation={evaluation} />}
      {c && (
        <Block title="What a reviewer can do">
          <LiabilityActions key={`${c.status}/${c.version}`} c={c} evaluation={evaluation} running={running} disabled={off} onAction={act} />
          {c.operatorId && <ReserveDepositForm operatorId={c.operatorId} running={running} disabled={off} onAction={deposit} />}
        </Block>
      )}
    </section>
  )
}
