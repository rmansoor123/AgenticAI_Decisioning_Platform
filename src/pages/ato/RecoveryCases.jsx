// src/pages/ato/RecoveryCases.jsx — Recovery Cases (spec §11, ATO-3): analyst recovery of taken-over seller accounts.
import { useState } from 'react'
import { LifeBuoy } from 'lucide-react'
import { hasAdminToken } from '../../components/ato/atoApi'
import ReviewerTokenBar from '../../components/ato/recovery/ReviewerTokenBar'
import RecoveryQueueCard from '../../components/ato/recovery/RecoveryQueueCard'
import RecoveryCaseCard from '../../components/ato/recovery/RecoveryCaseCard'

export default function RecoveryCases() {
  const [selected, setSelected] = useState(null)
  const [refresh, setRefresh] = useState(0)
  const admin = hasAdminToken()
  return (
    <div className="space-y-6">
      <div className="flex items-center gap-3">
        <LifeBuoy className="h-7 w-7 text-emerald-400" />
        <div>
          <h1 className="text-2xl font-bold text-white">Recovery Cases</h1>
          <p className="text-sm text-gray-400">Return a taken-over account to its owner: freeze, re-verify, reset, roll back, release, unlock. Every step is audited; unlock and bank rollback need a second reviewer. Recovery is an analyst action and never automatic.</p>
        </div>
      </div>
      {!admin ? <p className="text-sm text-gray-500">Recovery cases need the admin token. Save it on the Review Queue page first.</p> : (
        <>
          <ReviewerTokenBar />
          <div className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
            <RecoveryQueueCard refresh={refresh} selected={selected} onSelect={setSelected} onOpened={(id) => { setSelected(id); setRefresh(n => n + 1) }} />
            {selected ? <RecoveryCaseCard caseId={selected} onChanged={() => setRefresh(n => n + 1)} /> : <section className="rounded-xl border border-gray-800 bg-gray-900/60 p-4 text-sm text-gray-500">Select a case, or open one for a seller.</section>}
          </div>
        </>
      )}
    </div>
  )
}
