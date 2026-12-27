// One return or buyer check for the person who decides (buyer risk B3b-1): what was stated, what the records say, what the agent proposes, the
// decisions so far, and the decision. The facts have no colours: an answer is no verdict.
// Later parts: links between buyers and the review priority (B3) belong between the facts and the proposal, appeals (B4) below the decisions.
import { useCallback, useEffect, useRef, useState } from 'react'
import { RefreshCw, X } from 'lucide-react'
import { hasAdminToken, requestJson } from '../trust-safety/governance/govApi'
import { startLoad } from '../kya/useKyaLoad'
import { useResetOnChange } from '../../hooks/useResetOnChange'
import DecisionForm from './DecisionForm'
import {
  ALREADY, CASE_MISSING, CHARGEBACK_NOTE, FACT_GROUPS, FACT_TITLE, FAIR_NOTE, KIND, LOGIN_TEXT, NOBODY_CHECKED_BUYER, NO_PROPOSAL, PAST, PROPOSAL_NOTE, RUNNING, SPELLINGS_NOTE, STUCK, WITHOUT_DECISION,
  answerText, casesText, decisionLine, gapsText, grouped, loginProblem, noteText, openCaseText, proposalText, refusedText, statedLines, statusText, valueText
} from './reviewFormat'

const Part = ({ title, children }) => <section className="space-y-2"><h3 className="text-sm font-semibold text-white">{title}</h3>{children}</section>
const Note = ({ children }) => <p className="rounded-lg border border-gray-700 bg-gray-800/60 p-3 text-sm text-gray-200">{children}</p>

/** One fact, or several that share answer and cause. */
function Fact({ facts }) {
  const [fact] = facts
  const [value, note] = [valueText(fact), noteText(fact)]
  return (
    <li data-fact={facts.map(x => x.code).join(' ')} className="rounded-lg border border-gray-800 bg-gray-900/60 p-3 text-sm">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3">
        <span className="min-w-0 text-gray-200">{facts.map(x => <span key={x.code} className="block">{FACT_TITLE[x.code] ?? 'Another point'}</span>)}</span>
        <strong className="font-semibold text-gray-100">{answerText(fact)}</strong>
      </div>
      {value && <p className="mt-1 text-gray-200">{value}</p>}
      <p className="mt-1 text-xs text-gray-400">{fact.text}{note && ` ${note}`}</p>
    </li>
  )
}

function Facts({ facts, isSpellingNoted }) {
  const gaps = gapsText(facts)
  return (
    <Part title="What the records say">
      <p className="text-sm text-gray-400">{FAIR_NOTE} {CHARGEBACK_NOTE}{isSpellingNoted && ` ${SPELLINGS_NOTE}`}</p>
      {gaps && <Note>{gaps}</Note>}
      {FACT_GROUPS.filter(([key]) => facts[key]).map(([key, title]) => (
        <div key={key} className="space-y-2">
          <h4 className="pt-2 text-sm font-medium text-gray-300">{title}</h4>
          {key === 'buyer' && <p className="text-xs text-gray-400">{NOBODY_CHECKED_BUYER}</p>}
          <ul className="grid gap-2 xl:grid-cols-2">{grouped(facts[key].facts).map(g => <Fact key={g[0].code} facts={g} />)}</ul>
        </div>
      ))}
    </Part>
  )
}

function Decisions({ decisions }) {
  if (!decisions.length) return null
  return (
    <Part title="Decisions so far">
      <ol className="space-y-2">
        {[...decisions].reverse().map((d, i) => (
          <li key={decisions.length - i} className="rounded-lg border border-gray-800 p-3 text-sm text-gray-200">
            <p>{decisionLine(d)}</p>
            <p className="whitespace-pre-wrap text-gray-300">Reason: {d.reason}</p>
            <p className="text-xs text-gray-400">{d.proposal ? `The agent had proposed: ${proposalText(d.proposal.decision)}` : NO_PROPOSAL}</p>
          </li>
        ))}
      </ol>
    </Part>
  )
}

/** The state of the row in sentences. */
function State({ d }) {
  const { approve, refuse, review } = KIND[d.kind]
  const { status } = d.seen
  const isOpen = ![approve, refuse, 'REJECTED'].includes(status) && d.mayDecide !== 'past'
  const lines = [
    d.mayDecide === 'running' && RUNNING, d.stuck && STUCK, d.caseMissing && CASE_MISSING, d.mayDecide === 'past' && PAST, d.withoutDecision && WITHOUT_DECISION,
    d.mayDecide === 'yes' && !isOpen && status !== review && ALREADY, d.mayDecide !== 'running' && openCaseText(d, isOpen)
  ].filter(Boolean)
  return (
    <div className="space-y-2">
      <p className="text-sm text-gray-300">Status: <strong className="text-white">{statusText(status)}</strong></p>
      {lines.map(line => <Note key={line}>{line}</Note>)}
    </div>
  )
}

function Stated({ d }) {
  return (
    <Part title="What was stated">
      <p className="text-sm text-gray-400">{KIND[d.kind].statedNote}</p>
      <dl className="grid gap-2 text-sm sm:grid-cols-2">
        {statedLines(d).map(({ label, value }) => <div key={label}><dt className="text-xs text-gray-400">{label}</dt><dd className="break-words text-gray-200">{value}</dd></div>)}
      </dl>
    </Part>
  )
}

function Proposal({ proposal }) {
  return (
    <Part title="What the agent proposes">
      {!proposal && <p className="text-sm text-gray-300">{NO_PROPOSAL}</p>}
      {proposal && (
        <>
          <p className="text-sm text-gray-200"><strong>{proposalText(proposal.decision)}</strong></p>
          <p className="whitespace-pre-wrap break-words text-sm text-gray-300">Its reason: {proposal.reasoning || 'none was given'}</p>
          <p className="text-xs text-gray-400">{PROPOSAL_NOTE}</p>
        </>
      )}
    </Part>
  )
}

/** Reads the review again when `tick` or the login changes; what was read stays on the page until the next answer. */
function useReview(path, login) {
  const isAllowed = hasAdminToken()
  const [state, setState] = useState({ data: null, error: null, loading: true })
  const [tick, setTick] = useState(0)
  useResetOnChange(login, () => setState(s => ({ ...s, loading: true })))
  useEffect(() => {
    if (!isAllowed) return undefined
    const leaving = new AbortController()   // the server stops reading for a page that is gone
    const stop = startLoad(() => requestJson(path, '', { admin: true, signal: leaving.signal }), data => setState({ data, error: null, loading: false }), error => setState(s => ({ data: loginProblem(error) ? null : s.data, error, loading: false })))
    return () => { stop(); leaving.abort() }
  }, [path, tick, login, isAllowed])
  const reload = useCallback(() => { setState(s => ({ ...s, loading: true })); setTick(t => t + 1) }, [])
  return isAllowed ? { ...state, reload } : { data: null, error: null, loading: false, isLocked: true, reload }
}

/** Give it a key of kind and id. login: a number that grows when the token changed; onChanged: a decision was stored. */
export default function ReviewDetail({ kind, id, name, login, onClose, onChanged }) {
  const { base, title, noun, labels } = KIND[kind]
  const path = `${base}/${encodeURIComponent(id)}`
  const { data: d, error, loading, isLocked, reload } = useReview(`${path}/review`, login)
  const [reason, setReason] = useState('')
  const [saving, setSaving] = useState(false)
  const [notice, setNotice] = useState(null)   // of the last decision; it stays while the page is read again
  const isSending = useRef(false)              // a second click comes before the button is drawn as locked
  const heading = useRef(null)
  useEffect(() => { heading.current?.focus() }, [])

  const decide = async (status) => {
    if (isSending.current) return
    isSending.current = true
    setSaving(true); setNotice(null)
    try {
      const { cases } = await requestJson(path, '/status', { method: 'PATCH', admin: true, body: { status, reason: reason.trim(), reviewer: name.trim(), seen: d.seen } })
      setNotice({ isSaved: true, text: `Saved. ${labels[status]}. ${casesText(cases, status === KIND[kind].review)}` })
      setReason('')
    } catch (e) {
      setNotice({ isSaved: false, text: refusedText(e, noun) })
    }
    isSending.current = false
    setSaving(false); reload(); onChanged?.()
  }

  const problem = isLocked ? 'none' : loginProblem(error)
  return (
    <section aria-label={`${title} ${id}`} aria-busy={loading || saving} className="space-y-5 rounded-xl border border-gray-700 bg-[#1a1f2e] p-4">
      <div className="flex items-start justify-between gap-2">
        <h2 ref={heading} tabIndex={-1} className="min-w-0 break-words text-base font-semibold text-white">{title} <span className="break-all font-mono text-sm">{id}</span></h2>
        <div className="flex shrink-0 gap-1">
          <button type="button" aria-label="Read again" disabled={loading || saving || isLocked} onClick={reload} className="rounded-md p-2 text-gray-300 hover:text-white disabled:opacity-50"><RefreshCw aria-hidden="true" className="h-4 w-4" /></button>
          <button type="button" aria-label="Close details" onClick={onClose} className="rounded-md p-2 text-gray-300 hover:text-white"><X aria-hidden="true" className="h-4 w-4" /></button>
        </div>
      </div>
      {notice && <p role={notice.isSaved ? 'status' : 'alert'} className="rounded-lg border border-indigo-700 bg-indigo-950/40 p-3 text-sm text-gray-100">{notice.text}</p>}
      {problem && <Note>{LOGIN_TEXT[problem]}</Note>}
      {!problem && error && <Note>{error.status === 404 ? `This ${noun} is not stored.` : `The details could not be loaded.${d ? ' What stands below may be out of date.' : ''} Use "Read again" above.`}</Note>}
      {loading && <p className="text-sm text-gray-400">Loading…</p>}
      {d && (
        <>
          <State d={d} />
          <Stated d={d} />
          <Facts facts={d.facts} isSpellingNoted={d.otherSpellingsUnread} />
          <Proposal proposal={d.proposal} />
          <Decisions decisions={d.decisions} />
          {d.mayDecide === 'yes' && <DecisionForm kind={kind} name={name} reason={reason} onReason={setReason} saving={saving} locked={saving || loading} onDecide={decide} />}
        </>
      )}
    </section>
  )
}
