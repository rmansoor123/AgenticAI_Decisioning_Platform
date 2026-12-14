// src/pages/ato/AtoOverview.jsx — ATO Overview (spec §11, ATO-1: scores). Replaces src/pages/ATO.jsx.
import { ShieldAlert } from 'lucide-react'
import IngestionStatusCard from '../../components/ato/IngestionStatusCard'
import ScoreOverviewCard from '../../components/ato/ScoreOverviewCard'
import RiskySellersCard from '../../components/ato/RiskySellersCard'
import ActionsByModeCard from '../../components/ato/ActionsByModeCard'
import KillChainFunnelCard from '../../components/ato/KillChainFunnelCard'
import ActiveCampaignsTile from '../../components/ato/ActiveCampaignsTile'
import LegacyEvaluationsCard from '../../components/ato/LegacyEvaluationsCard'

export default function AtoOverview() {
  return (
    <div className="space-y-6">
      <div className="flex items-center gap-3">
        <ShieldAlert className="h-7 w-7 text-red-400" />
        <div>
          <h1 className="text-2xl font-bold text-white">Account Takeover — Overview</h1>
          <p className="text-sm text-gray-400">Every simulated login and sensitive action is scored deterministically and tracked in a per-seller kill chain. ATO action policies start in shadow: actions are recorded as would-have until promoted. Ground truth is never shown here.</p>
        </div>
      </div>
      <IngestionStatusCard />
      <ScoreOverviewCard />
      <div className="grid gap-6 xl:grid-cols-2">
        <ActionsByModeCard />
        <KillChainFunnelCard />
        <ActiveCampaignsTile />
      </div>
      <RiskySellersCard />
      <LegacyEvaluationsCard />
    </div>
  )
}
