// Rollback picker (spec §8): the case window's changes grouped by session; values are masked server-side. Selecting a
// bank change makes the step a second-reviewer step (the server enforces it). Rollback is all or nothing per field: the
// card selects every change of a field together and the value on file at the window start is restored.
import { fmtChangeValue } from '../atoFormat'

export default function RollbackPicker({ groups, selected, onToggle }) {
  if (!groups) return <p className="text-xs text-gray-500">Loading changes…</p>
  if (groups.length === 0) return <p className="text-xs text-gray-500">No changes in the window: roll back nothing and continue.</p>
  return (
    <div className="space-y-3">
      <p className="text-[11px] text-gray-500">Selecting a change selects every change of the same field: each field goes back to its value at the window start. An MFA change is recorded but MFA stays reset.</p>
      {groups.map(g => (
        <div key={g.sessionId} className="rounded-lg border border-gray-800">
          <div className="border-b border-gray-800 px-3 py-1 font-mono text-[11px] text-gray-400">Session {g.sessionId}</div>
          <ul className="divide-y divide-gray-800">
            {g.entries.map(e => (
              <li key={e.entryId} className="flex items-start gap-2 px-3 py-2 text-xs text-gray-300">
                <input type="checkbox" aria-label={`Roll back ${e.entryId}`} disabled={e.compensated} checked={selected.includes(e.entryId)} onChange={() => onToggle(e.entryId)} className="mt-0.5" />
                <div className="flex-1">
                  <div><span className="font-semibold">{e.field}</span> {fmtChangeValue(e.before)} → {fmtChangeValue(e.after)} <span className="text-gray-500">({e.actor}, {e.ts})</span></div>
                  {e.compensated && <div className="text-emerald-300">already rolled back</div>}
                  {e.funds && e.funds.settledCount > 0 && <div className="text-red-300">{e.funds.settledCount} payout(s) already settled (${e.funds.settledUsd}): funds lost; the bank details are still restored</div>}
                  {e.funds && e.funds.heldCount > 0 && <div className="text-amber-300">{e.funds.heldCount} payout(s) held by this case</div>}
                </div>
              </li>
            ))}
          </ul>
        </div>
      ))}
    </div>
  )
}
