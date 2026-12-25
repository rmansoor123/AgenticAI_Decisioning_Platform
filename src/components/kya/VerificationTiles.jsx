// src/components/kya/VerificationTiles.jsx — the agent checkouts of a window in four counts (open: /overview; no id, no amount).
import { CODE_TEXT, OUTCOME_TEXT } from './kyaFormat'

const Tile = ({ label, value, children }) => (
  <div data-tile className="rounded-xl border border-gray-800 bg-gray-900/60 p-4">
    <div className="text-xs text-gray-400">{label}</div>
    <div className="mt-1 text-2xl font-semibold tabular-nums text-white">{value}</div>
    <div className="mt-1 text-xs text-gray-400">{children}</div>
  </div>
)

export default function VerificationTiles({ data }) {
  const { verifications: v, policyActions: a } = data
  if (!v || !a) return data.verificationMigrationRequired ? <p className="text-sm text-amber-300">{CODE_TEXT.migration_031_missing}</p> : null
  const { results, hijackLevels } = v
  const outcomes = Object.keys(OUTCOME_TEXT).map(k => `${OUTCOME_TEXT[k]} ${Object.values(a.byPolicy).reduce((n, p) => n + (p[k] ?? 0), 0)}`)
  return (
    <div className="space-y-2">
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <Tile label="Agent checkouts" value={v.total}>{`verified ${results.verified} · unverified ${results.unverified} · invalid ${results.invalid}`}</Tile>
        <Tile label="Outside the mandate" value={v.mandateChecks.out_of_scope}>refused by the signed scope or cap</Tile>
        <Tile label="Hijack level 2 or 3" value={hijackLevels[2] + hijackLevels[3]}>{`of ${results.verified} checked · ${v.hijackDegraded} checks incomplete · found 0 of 24 in its evaluation`}</Tile>
        <Tile label="Policy records" value={a.total}>{outcomes.join(' · ')}</Tile>
      </div>
      {(v.truncated || a.truncated) && <p className="text-xs text-amber-300">Only the newest 20,000 rows of this window were counted (truncated).</p>}
    </div>
  )
}
