// src/pages/RedTeamLab.jsx
import { useEffect, useState } from 'react'
import { Swords } from 'lucide-react'
import ScorecardCard from '../components/trust-safety/redteam/ScorecardCard'
import CampaignsCard from '../components/trust-safety/redteam/CampaignsCard'
import AsrTrendCard from '../components/trust-safety/redteam/AsrTrendCard'
import { safeJson } from '../utils/api'

/** Red Team Lab (spec §10): attack campaigns, attack success over time, benchmark scorecard. */
export default function RedTeamLab() {
  const [runs, setRuns] = useState([])
  const [error, setError] = useState(null)
  useEffect(() => {
    let live = true
    ;(async () => {
      try {
        const res = await safeJson(await fetch('/api/trust-safety/redteam/runs?limit=50'))
        if (!res?.success) throw new Error(res?.error || 'red-team runs unavailable')
        if (live) setRuns(Array.isArray(res.data) ? res.data : [])
      } catch (e) { if (live) setError(e.message) }
    })()
    return () => { live = false }
  }, [])
  return (
    <div className="space-y-6">
      <div className="flex items-center gap-3">
        <Swords className="h-7 w-7 text-rose-400" />
        <div>
          <h1 className="text-2xl font-bold text-white">Red Team Lab</h1>
          <p className="text-sm text-gray-400">Adaptive attacks (PAIR, TAP, Crescendo, RL-guided search) and benchmarks against in-process copies of the defenses; live policy and containment modes never change.</p>
        </div>
      </div>
      <div className="grid gap-6 lg:grid-cols-2">
        <AsrTrendCard runs={runs} />
        <CampaignsCard runs={runs} error={error} />
      </div>
      <ScorecardCard />
    </div>
  )
}
