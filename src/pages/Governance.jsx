// src/pages/Governance.jsx
import { Landmark } from 'lucide-react'
import CoverageCard from '../components/trust-safety/governance/CoverageCard'
import FairnessCard from '../components/trust-safety/governance/FairnessCard'
import AppealsCard from '../components/trust-safety/governance/AppealsCard'
import AuditLogCard from '../components/trust-safety/governance/AuditLogCard'
import CardsCard from '../components/trust-safety/governance/CardsCard'

/** Governance (spec §10, phase e): coverage matrix, fairness, appeals, audit log + verification, policy/model cards. */
export default function Governance() {
  return (
    <div className="space-y-6">
      <div className="flex items-center gap-3">
        <Landmark className="h-7 w-7 text-sky-400" />
        <div>
          <h1 className="text-2xl font-bold text-white">Governance</h1>
          <p className="text-sm text-gray-400">Framework coverage and gaps, fairness audits, seller appeals, the hash-chained audit log and policy/model cards. Nothing on this page changes a policy or containment mode.</p>
        </div>
      </div>
      <CoverageCard />
      <FairnessCard />
      <AppealsCard />
      <AuditLogCard />
      <CardsCard />
    </div>
  )
}
