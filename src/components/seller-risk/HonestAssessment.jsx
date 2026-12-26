// src/components/seller-risk/HonestAssessment.jsx — the honest assessment of one seller beside the decision at onboarding and the status now
// (seller plan S1 Task 6): every outside check with its outcome, what it rests on and why, what was only stated, the checks by outside services (seller
// verification Task 4), and linked sellers (plan S2 Task 6) or, for rows from before, other sellers with the same details.
import { useId } from 'react'
import { Link } from 'react-router-dom'
import { requestJson } from '../trust-safety/governance/govApi'
import KyaLoadError from '../kya/KyaLoadError'
import { useKyaLoad } from '../kya/useKyaLoad'
import { fmtTime } from '../ato/atoFormat'
import Block from './Block'
import LinkedSellers from './LinkedSellers'
import OutsideChecks from './OutsideChecks'
import { hasAnswer } from './linkedSellersFormat'
import ReviewPriority from './ReviewPriority'
import {
  ALL_CONFIRMED, CLAIMS_NOTE, EFFECT_NOTE, NOT_STORED, NO_ASSESSMENT, NO_DECISION, NO_PROOF, OUTCOMES_NOTE, OUTCOME_CLASS, OUTCOME_TEXT, SIMULATED_NOTE, UNREADABLE,
  basisText, checkText, claimLines, companyText, duplicatesText, honestText, presentText, sellerHref, sharedText, sourceText, statusText, whyText
} from './honestAssessmentFormat'

/** A seller that is not stored is an answer, not a failure: asking again would not help. */
const request = (path) => requestJson('/api/onboarding', path).catch(e => { if (e.status === 404) return { notStored: true }; throw e })

const Items = ({ list }) => <ul className="list-disc space-y-1 pl-5">{list.map(x => <li key={x}>{x}</li>)}</ul>

function Decision({ title, text, children }) {
  return (
    <div className="space-y-1 rounded-lg border border-gray-800 bg-gray-950/60 p-3">
      <h4 className="text-xs text-gray-400">{title}</h4>
      <p className="text-base font-semibold text-white">{text}</p>
      {children}
    </div>
  )
}

function ChecksTable({ checks }) {
  return (
    <div className="overflow-x-auto">
      <table className="min-w-full text-left text-gray-200">
        <caption className="sr-only">Every check of this seller</caption>
        <thead className="text-gray-500"><tr>{['Check', 'Outcome', 'Rests on', 'Why', 'When (UTC)'].map(h => <th key={h} scope="col" className="py-1 pr-3 font-medium">{h}</th>)}</tr></thead>
        <tbody>
          {checks.map((c, i) => (
            <tr key={i} className="border-t border-gray-800 align-top">
              <th scope="row" className="py-1.5 pr-3 font-normal">{checkText(c.check)}</th>
              <td className="py-1.5 pr-3"><span className={`rounded px-2 py-0.5 ${OUTCOME_CLASS[c.outcome] ?? ''}`}>{OUTCOME_TEXT[c.outcome] ?? c.outcome}</span></td>
              <td className="py-1.5 pr-3">{basisText(c)}{c.source && <span className="text-gray-500"> · {sourceText(c.source)}</span>}{c.simulated && <span className="text-amber-300"> · simulated</span>}</td>
              <td className="py-1.5 pr-3">{whyText(c)}</td>
              <td className="whitespace-nowrap py-1.5 text-gray-400">{fmtTime(c.checkedAt)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

function Duplicates({ d }) {
  return (
    <Block title="Other sellers with the same details">
      <p className={d.status === 'done' ? '' : 'text-amber-300'}>{duplicatesText(d)}</p>
      {d.sellers.length > 0 && (
        <>
          <ul className="list-disc space-y-1 pl-5">
            {d.sellers.map((s, i) => <li key={i}>{s.sellerId === null ? 'a seller whose id is too long to show' : <Link to={sellerHref(s.sellerId)} className="font-mono text-indigo-300 underline hover:text-indigo-200">{s.sellerId}</Link>}: {sharedText(s)}</li>)}
          </ul>
          <p className="text-amber-200">{NO_PROOF}</p>
        </>
      )}
    </Block>
  )
}

function Details({ honest, linked }) {
  const claims = claimLines(honest.claims)
  return (
    <>
      <Block title="Why">{honest.reasons.length === 0 && <p>{ALL_CONFIRMED}</p>}{honest.sentences.length > 0 && <Items list={honest.sentences} />}</Block>
      <Block title="Checks"><ChecksTable checks={honest.checks} /><p className="text-gray-400">{OUTCOMES_NOTE}</p></Block>
      <Block title="Only stated, not checked">
        {claims.length > 0 ? <><Items list={claims} /><p className="text-gray-400">{CLAIMS_NOTE}</p></> : <p>No verification was stated.</p>}
        <p>{companyText(honest.claims)}</p>
      </Block>
      {/* without an answer about links, what the older search found is still worth showing */}
      {!hasAnswer(linked) && <Duplicates d={honest.duplicates} />}
    </>
  )
}

/** An assessment by the first rules is from before links were compared. */
const knowsLinks = (honest, linked) => Boolean(linked) || honest?.version !== 'seller-honest-v1'

function Assessment({ data: { status, present, honest, unreadable, linked, verification } }) {
  const missing = unreadable ? UNREADABLE : present.decision ? NO_ASSESSMENT : NO_DECISION
  return (
    <>
      {honest?.simulated && <p className="text-amber-300">{SIMULATED_NOTE}</p>}
      <div className="grid gap-3 sm:grid-cols-3">
        <Decision title="Decision at onboarding" text={presentText(present.decision)}>
          {present.decision && <p>{present.riskScore === null ? 'No valid risk score is recorded' : `Risk score ${Math.round(present.riskScore)} of 100`}</p>}
          {present.decision && <p className="text-gray-500">{present.evaluatedAt ? `${fmtTime(present.evaluatedAt)} UTC` : 'No date is recorded'}</p>}
        </Decision>
        <Decision title="Honest decision" text={honest ? honestText(honest.action) : 'None'}>
          {honest && <p className="text-gray-500">{fmtTime(honest.at)} UTC · rules {honest.version}</p>}
          {honest?.renewedAt && <p className="text-gray-500">Made again {fmtTime(honest.renewedAt)} UTC, after an outside check</p>}
        </Decision>
        <Decision title="Status now" text={statusText(status)} />
      </div>
      {honest ? <><p className="text-amber-200">{EFFECT_NOTE}</p><Details honest={honest} linked={linked} /></> : <p className={unreadable ? 'text-amber-300' : 'text-gray-400'}>{missing}</p>}
      <OutsideChecks verification={verification} honest={honest} />
      {knowsLinks(honest, linked) && <LinkedSellers linked={linked} />}
    </>
  )
}

export default function HonestAssessment({ sellerId }) {
  const title = useId()
  const { data, error, loading, reload } = useKyaLoad(`/sellers/${encodeURIComponent(sellerId)}/honest-assessment`, request)
  return (
    <section aria-labelledby={title} className="space-y-4 rounded-xl border border-gray-800 bg-[#12121a] p-6 text-xs text-gray-300">
      <h3 id={title} className="text-base font-semibold text-white">Honest assessment at onboarding</h3>
      <KyaLoadError error={error} stale={Boolean(data)} busy={loading} onRetry={reload} />
      {!data && !error && <p className="text-gray-500">Loading…</p>}
      {data && (data.notStored ? <p className="text-gray-400">{NOT_STORED}</p> : <><ReviewPriority priority={data.priority} status={data.status} /><Assessment data={data} /></>)}
    </section>
  )
}
