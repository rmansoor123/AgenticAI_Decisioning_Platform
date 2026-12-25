// src/components/kya/ReputationCard.jsx — an operator's reputation on its panel (plan K3 Task 8a; admin): the reason beside the
// score, Unrated as its own state, and recommendations only: nothing here restricts anybody.
import KyaLoadError from './KyaLoadError'
import { kyaAdmin } from './kyaApi'
import { useKyaLoad } from './useKyaLoad'
import { reasonName, plain, OUTCOME_TEXT } from './kyaFormat'
import { fmtTime } from '../ato/atoFormat'

function Recommendation({ r }) {
  const { latest, heldBack, below } = r.recommendation
  if (!latest) return <p>{below ? (r.status === 'active' ? 'The score is under the limit; a recommendation is written at the next check.' : `The score is under the limit; none is recommended while the operator is ${r.status}.`) : 'No restriction has been recommended.'}</p>
  const why = latest.reasonCodes.map(reasonName).join(', ') || '—'
  return (
    <div className="space-y-1">
      <p>Latest restriction recommendation, {fmtTime(latest.ts)}: from {latest.from === 'reputation' ? 'the reputation score' : 'repeated failed checks'} · reasons: {why} · policy {latest.mode}, {OUTCOME_TEXT[latest.outcome] ?? plain(latest.outcome)}.</p>
      {heldBack && <p className="text-amber-300">The reputation score also asks for a restriction. That second recommendation is held back, because one was made in the last 24 h.</p>}
    </div>
  )
}

export function ReputationFacts({ r }) {
  const rated = r.state === 'rated'
  return (
    <div className="space-y-2">
      <p><span className="font-semibold text-amber-300">Recommendation only.</span> A low score restricts nobody: an analyst decides.</p>
      {rated
        ? <p>Score <span className="text-lg font-semibold tabular-nums text-white">{r.score}</span> of 100 (higher is better; under {r.recommendBelow} a restriction is recommended) · computed {fmtTime(r.computedAt)}</p>
        : <p><span className="rounded bg-gray-700/60 px-2 py-0.5 text-gray-200">Unrated</span> There is no score: {r.computed ? `it has fewer than ${r.minAttributable} checkouts in ${r.windowDays} days` : `none has been computed yet (one needs ${r.minAttributable} checkouts in ${r.windowDays} days, and with fewer than ${r.minAttributable} it stays unrated)`}.</p>}
      {rated && (r.reasons.length === 0
        ? <p>Nothing counts against this operator.</p>
        : <ul>{r.reasons.map(x => <li key={x.code}>{reasonName(x.code)}: <span className="tabular-nums text-white">{x.points}</span> points off, from {x.count} {x.count === 1 ? 'event' : 'events'}</li>)}</ul>)}
      <Recommendation r={r} />
      {r.events.length === 0 ? <p className="text-gray-500">No events recorded.</p> : (
        <details>
          <summary className="cursor-pointer text-gray-400">Events ({r.events.length}{r.truncated ? ', the latest only' : ''})</summary>
          <p className="text-gray-500">Points now: the weight of each event after ageing. The daily limit and the scaling by checkouts come on top; the reasons above say what counted.</p>
          <ul className="space-y-1">{r.events.map((e, i) => <li key={i} className="font-mono text-gray-400">{fmtTime(e.ts)} · {reasonName(e.code)} · {e.points} points now</li>)}</ul>
        </details>
      )}
    </div>
  )
}

export default function ReputationCard({ operatorId, version = 0 }) {
  const { data, error, loading, reload } = useKyaLoad(`/operators/${encodeURIComponent(operatorId)}/reputation`, kyaAdmin, version)
  return (
    <section aria-label="Reputation" className="rounded-lg border border-gray-800 p-3">
      <h3 className="mb-2 text-sm font-semibold uppercase tracking-wide text-gray-400">Reputation</h3>
      <KyaLoadError error={error} stale={Boolean(data)} busy={loading} onRetry={reload} />
      {!data && !error && <p className="text-gray-500">Loading…</p>}
      {data && <ReputationFacts r={data} />}
    </section>
  )
}
