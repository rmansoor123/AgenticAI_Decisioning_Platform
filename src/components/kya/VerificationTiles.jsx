// src/components/kya/VerificationTiles.jsx — the agent checkouts of a window in four counts, what became of them
// and the money held without an outcome (open: /overview; no id, no amount).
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
  const { results, hijackLevels, outcomes: settled } = v
  const stale = settled?.staleHolds
  const outcomes = Object.keys(OUTCOME_TEXT).map(k => `${OUTCOME_TEXT[k]} ${Object.values(a.byPolicy).reduce((n, p) => n + (p[k] ?? 0), 0)}`)
  return (
    <div className="space-y-2">
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <Tile label="Agent checkouts" value={v.total}>{`verified ${results.verified} · unverified ${results.unverified} · invalid ${results.invalid}`}</Tile>
        <Tile label="Outside the mandate" value={v.mandateChecks.out_of_scope}>agent answered invalid; still handed to Payments while the policies only record</Tile>
        <Tile label="Hijack level 2 or 3" value={hijackLevels[2] + hijackLevels[3]}>{`of ${results.verified} checkouts, by the higher of both checks · ${v.raisedLater} of these reached level 2 or 3 only in the second check · ${v.notFullyChecked} still not fully checked · ${v.withoutClassifier} without the page classifier · Payments saw the level of the first check · the earlier kya-hijack-v2 found 0 of 24 in its held-out test`}</Tile>
        <Tile label="Policy records" value={a.total}>{outcomes.join(' · ')}</Tile>
      </div>
      {settled && <p className="text-xs text-gray-400">{`Payment outcomes: settled ${settled.settled} · released ${settled.released} · conflict ${settled.conflict} · open ${settled.open} · outcome not recorded ${settled.outcomeMissing} · duplicate ${settled.duplicate}`}</p>}
      {stale?.total > 0 && <p className="text-xs text-amber-300">{`${stale.total} reservations older than 15 minutes have no outcome (all active mandates, whatever the window): ${stale.withVerification} with a verification · ${stale.withoutVerification} without one · ${stale.notChecked} made before this window or not checked. Each holds its amount until its mandate ends.`}</p>}
      {(v.truncated || a.truncated) && <p className="text-xs text-amber-300">Only the newest 20,000 rows of this window were counted (truncated).</p>}
    </div>
  )
}
