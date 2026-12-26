// src/components/kya/AgentChecks.jsx — the checks for manipulation of the recent checkouts, per agent on the page (admin; plan K5 Task 6). It
// reads the list that the Verifications page reads, once and only when asked, because that list covers all agents.
import { useState } from 'react'
import KyaLoadError from './KyaLoadError'
import { kyaAdmin } from './kyaApi'
import { useKyaLoad } from './useKyaLoad'
import { checksByAgent, flaggedByText } from './detectorFormat'

const PATH = '/verifications?hours=24&limit=200'
const HEAD = ['Agent', 'Checkouts', 'Fully checked', 'Not fully checked', 'Without the page classifier', 'Hijack level 2 or 3', 'Checked again', 'Second check open', 'Pages flagged by']

export function AgentChecksTable({ agentIds, data }) {
  const { verifications: rows, total } = data
  return (
    <>
      <p className="px-3 pt-2 text-xs text-gray-400">{`By the latest assessment of each checkout, the level by the higher one. Read: the newest ${rows.length} of ${total} agent checkouts of the last 24 h, all agents together.`}</p>
      <table className="min-w-full text-left text-xs text-gray-300">
        <thead className="text-gray-500"><tr>{HEAD.map(h => <th key={h} scope="col" className="px-3 py-2">{h}</th>)}</tr></thead>
        <tbody>
          {checksByAgent(rows, agentIds).map(a => (
            <tr key={a.agentId} className="border-t border-gray-800">
              <td className="px-3 py-2 font-mono">{a.agentId}</td>
              {a.checkouts === 0 ? <td colSpan={HEAD.length - 1} className="px-3 py-2 text-gray-500">no checkout among those read</td> : (
                <>
                  <td className="px-3 py-2 tabular-nums">{a.checkouts}</td>
                  <td className="px-3 py-2 tabular-nums">{a.complete}</td>
                  <td className={`px-3 py-2 tabular-nums ${a.incomplete > 0 ? 'text-amber-300' : ''}`}>{a.incomplete}</td>
                  <td className="px-3 py-2 tabular-nums">{a.without}</td>
                  <td className={`px-3 py-2 tabular-nums ${a.high > 0 ? 'text-orange-300' : ''}`}>{a.high}</td>
                  <td className="px-3 py-2 tabular-nums">{a.later}</td>
                  <td className="px-3 py-2 tabular-nums">{a.open}</td>
                  <td className="px-3 py-2">{flaggedByText(a)}</td>
                </>
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </>
  )
}

export default function AgentChecks({ agentIds }) {
  const [asked, setAsked] = useState(false)
  const { data, error, loading, reload } = useKyaLoad(asked ? PATH : null, kyaAdmin)
  return (
    <section aria-label="Checks for manipulation" className="space-y-2">
      <button type="button" disabled={asked && loading} onClick={() => (asked ? reload() : setAsked(true))} className="rounded-md border border-gray-700 px-2 py-1 text-xs text-gray-300 hover:bg-gray-800 disabled:opacity-50">{asked ? 'Refresh checks for manipulation' : 'Show checks for manipulation'}</button>
      <KyaLoadError error={error} stale={Boolean(data)} busy={loading} onRetry={reload} />
      {asked && !data && !error && <p className="text-sm text-gray-500">Loading checks…</p>}
      {data && <div className="overflow-x-auto rounded-xl border border-gray-800 bg-gray-900/60"><AgentChecksTable agentIds={agentIds} data={data} /></div>}
    </section>
  )
}
