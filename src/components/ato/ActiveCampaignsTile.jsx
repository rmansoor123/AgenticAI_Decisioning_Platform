// src/components/ato/ActiveCampaignsTile.jsx — open counts only (spec §11 Overview "active campaigns"; plan ATO-4 ruling 20).
import { useEffect, useState } from 'react'
import { Network } from 'lucide-react'
import { atoRequest } from './atoApi'

export default function ActiveCampaignsTile() {
  const [state, setState] = useState(undefined)
  const [error, setError] = useState(null)
  useEffect(() => {
    let live = true
    // Accepted duplicate (final fix minor 12): like the other Overview cards this tile fetches /overview itself; the API's
    // single-flight cache (OVERVIEW_TTL_MS) answers concurrent identical requests from one computation.
    atoRequest('/overview?hours=24').then(d => { if (live) setState({ c: d.campaigns ?? null, migration: d.campaignsMigrationRequired === true }) }).catch(e => { if (live) setError(e.message) })
    return () => { live = false }
  }, [])
  const c = state?.c
  return (
    <section className="rounded-xl border border-gray-800 bg-gray-900/60 p-4">
      <h2 className="mb-2 flex items-center gap-2 text-sm font-semibold uppercase tracking-wide text-gray-400"><Network className="h-4 w-4" />Active campaigns</h2>
      {error && <p className="text-xs text-red-300">{error}</p>}
      {state && c === null && <p className="text-sm text-gray-500">{state.migration ? 'Apply migration 025 to see campaigns.' : 'No campaign data available.'}</p>}
      {c && (
        <div className="flex flex-wrap gap-6">
          <div><div className="text-3xl font-bold text-white tabular-nums">{c.active}</div><div className="text-xs text-gray-500">active</div></div>
          <div><div className="text-3xl font-bold text-gray-300 tabular-nums">{c.accountsInActive}</div><div className="text-xs text-gray-500">accounts in active campaigns</div></div>
          <div><div className="text-3xl font-bold text-gray-400 tabular-nums">{c.closed24h}</div><div className="text-xs text-gray-500">closed in 24 h</div></div>
        </div>
      )}
      <p className="mt-3 text-xs text-gray-500">Accounts sharing infrastructure (payout account, device, anonymising IP). In shadow the boost only changes would-have records. Details on the Campaigns page (admin).</p>
    </section>
  )
}
