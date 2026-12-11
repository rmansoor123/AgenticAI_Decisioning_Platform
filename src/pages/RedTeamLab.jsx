// src/pages/RedTeamLab.jsx
import { Swords } from 'lucide-react'
import ScorecardCard from '../components/trust-safety/redteam/ScorecardCard'

/** Red Team Lab (spec §10, phase d): the benchmark scorecard (d1); attack campaigns and attack success over time (d2). */
export default function RedTeamLab() {
  return (
    <div className="space-y-6">
      <div className="flex items-center gap-3">
        <Swords className="h-7 w-7 text-rose-400" />
        <div>
          <h1 className="text-2xl font-bold text-white">Red Team Lab</h1>
          <p className="text-sm text-gray-400">Utility, attack success, latency and cost per defense configuration. Benchmarks and campaigns are run by the controller; every configuration is an in-process copy — live policy and containment modes never change.</p>
        </div>
      </div>
      <ScorecardCard />
    </div>
  )
}
