// src/components/kya/LiabilitySummary.jsx — the sums and the queues of the Liability page, each sum with what it means.
import PrincipalNote from './PrincipalNote'
import { partyText, usd } from './liabilityFormat'

function Tile({ label, value, note, alert = false }) {
  return (
    <div className="rounded-xl border border-gray-800 bg-gray-900/60 p-4">
      <p className="text-xs text-gray-400">{label}</p>
      <p className={`text-xl font-semibold tabular-nums ${alert ? 'text-amber-300' : 'text-white'}`}>{value}</p>
      {note && <p className="mt-1 text-xs text-gray-500">{note}</p>}
    </div>
  )
}

export default function LiabilitySummary({ data, evaluation = null }) {
  const { cases, reservesBelowZero: below } = data
  const suggested = Object.entries(data.byProposedParty ?? {}).map(([party, g]) => `${partyText(party)} ${g.cases}`).join(' · ')
  return (
    <section aria-label="Summary" className="space-y-3">
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Tile label="Gross loss" value={usd(data.grossCents)} note="Booked losses of lost and accepted disputes on agent purchases." />
        <Tile label="Taken from reserves" value={usd(data.recoveredCents)} note="Finished recoveries, and late postings of recoveries that had been given up." />
        <Tile label="Given back" value={usd(data.reversedCents)} note="Finished reversals only." />
        <Tile label="Net loss" value={usd(data.netCents)} note="Gross, less taken, plus given back." />
      </div>
      <div className="grid gap-3 sm:grid-cols-3">
        <Tile label="Waiting for a confirmation" value={cases.proposed} note={`of ${cases.total} cases`} />
        <Tile label="Waiting for a second reviewer" value={data.waitingForSecondReviewer} note="A first approval counts for 24 hours." />
        <Tile label="Flagged" value={data.attention} alert={data.attention > 0} note="Something changed or did not finish: somebody should look." />
      </div>
      {below.cases > 0 && <p role="alert" className="text-sm text-red-300">{below.operators} {below.operators === 1 ? 'operator has' : 'operators have'} a reserve below zero ({below.cases} {below.cases === 1 ? 'case' : 'cases'}).</p>}
      {suggested && <p className="text-xs text-gray-400">Suggested by the rules, all cases: {suggested}. Confirmed: {cases.confirmed + cases.recovered + cases.reversed} of {cases.total}.{cases.simulated > 0 && ` Simulated: ${cases.simulated}.`}</p>}
      {data.byProposedParty?.principal?.cases > 0 && <PrincipalNote evaluation={evaluation} />}
      <ul className="list-disc space-y-1 pl-5 text-xs text-gray-400">{data.limits.map(l => <li key={l.code}>{l.text}</li>)}</ul>
    </section>
  )
}
