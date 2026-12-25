// src/components/kya/LiabilityEvaluation.jsx — what the held-out test of the rules says (plan K4 Task 6): the harm first and "nobody" beside
// each rate; counts that the simulation fixes stay counts; gain and harm of the evidence in one table; every limit in full. No overall score.
import KyaLoadError from './KyaLoadError'
import { codeText } from './kyaCodes'
import { LAST_RULES_NAMING_HOLDER, NOT_SUGGESTED_TEXT, countText } from './liabilityFormat'

function Row({ label, cell }) {
  return <tr className="border-t border-gray-800 align-top"><th scope="row" className="py-2 pr-3 font-normal">{label}</th><td className="py-2 pr-3 tabular-nums">{countText(cell)}</td><td className="py-2 tabular-nums">{countText(cell?.nobody)}</td></tr>
}
const wins = (r) => `${r.without.won} → ${r.with.won} of ${r.disputes}`

export function EvaluationBody({ evaluation }) {
  if (!evaluation.available) return <p className="text-xs text-amber-300">The held-out result is not available: {codeText(evaluation.reason)}</p>
  const { report: r, principal } = evaluation
  const harm = r.harmful?.principalWronglyProposed
  const plainFraud = { ...principal.ordinary, nobody: r.proposals?.endByVariant?.['friendly_fraud/plain']?.nobody }
  return (
    <div className="space-y-4 text-xs text-gray-300">
      <p className="font-semibold text-amber-200">{principal.text}</p>
      {r.inputs?.rules === LAST_RULES_NAMING_HOLDER && <p className="text-gray-300">{NOT_SUGGESTED_TEXT}</p>}
      <p className="text-gray-500">{r.disputes} simulated disputes on reserved seeds · rules {r.inputs?.rules ?? 'not named'} · commit {String(r.commit ?? '—').slice(0, 12)} · run {Array.isArray(r.attempts) ? r.attempts.length : r.attempts ?? '—'}</p>
      <div className="overflow-x-auto">
        <table className="min-w-full text-left">
          <thead className="text-gray-500"><tr><th scope="col" className="py-1">What was counted</th><th scope="col">How often</th><th scope="col">Nobody suggested</th></tr></thead>
          <tbody>
            <Row label="Real victims for whom the account holder was suggested" cell={principal.victims} />
            <Row label="Real victims against whom the evidence supports the platform" cell={r.harmful?.victimWronglySupported} />
            <Row label="Ordinary friendly fraud for which the account holder was suggested" cell={plainFraud} />
          </tbody>
        </table>
      </div>
      {[harm?.note, r.harmful?.victimWronglySupported?.note, harm?.pooled?.intake?.note].filter(Boolean).map((n, i) => <p key={i} className="text-gray-400">{n}</p>)}
      <div className="overflow-x-auto">
        <h3 className="font-semibold text-gray-200">If an issuer gave credit for agent evidence: gain and harm together</h3>
        <p className="text-gray-400">How much credit an issuer would give is not known. Each row is an assumption, none is a result.</p>
        <table className="mt-1 min-w-full text-left">
          <thead className="text-gray-500"><tr><th scope="col" className="py-1">Assumed credit</th><th scope="col">Disputes won against friendly fraud (without → with)</th><th scope="col">Disputes won against real victims (without → with)</th></tr></thead>
          <tbody>{r.assumedCredit.map(a => <tr key={a.assumedCredit} className="border-t border-gray-800 tabular-nums"><td className="py-1">{a.assumedCredit}</td><td>{wins(a.friendlyFraud)}</td><td>{wins(a.realVictims)}</td></tr>)}</tbody>
        </table>
      </div>
      <details>
        <summary className="cursor-pointer text-gray-400">Limits and disclosures of this test, in full ({(r.limits?.length ?? 0) + (r.disclosures?.length ?? 0)})</summary>
        <ul className="mt-2 list-disc space-y-1 pl-5 text-gray-400">{[...(r.limits ?? []), ...(r.disclosures ?? [])].map((l, i) => <li key={i}>{l}</li>)}</ul>
      </details>
    </div>
  )
}

export default function LiabilityEvaluation({ load }) {
  return (
    <section aria-label="Held-out test of the rules" className="space-y-2 rounded-xl border border-gray-800 bg-gray-900/60 p-4">
      <h2 className="text-sm font-semibold uppercase tracking-wide text-gray-400">How good are the suggestions?</h2>
      <KyaLoadError error={load.error} stale={Boolean(load.data)} busy={load.loading} onRetry={load.reload} />
      {!load.data && !load.error && <p className="text-xs text-gray-500">Loading…</p>}
      {load.data && <EvaluationBody evaluation={load.data} />}
    </section>
  )
}
