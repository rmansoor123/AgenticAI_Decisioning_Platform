// src/pages/payments/Disputes.jsx — Payment Disputes (spec §10, P3): queue + representment editor; admin token, reviewer token for actions.
import { useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { Scale } from 'lucide-react'
import { hasAdminToken } from '../../components/payments/paymentsApi'
import ReviewerBar from '../../components/payments/disputes/ReviewerBar'
import DisputesQueue from '../../components/payments/disputes/DisputesQueue'
import DisputeDetail from '../../components/payments/disputes/DisputeDetail'
import { disputeFromSearch } from '../../components/payments/disputes/agentPacket'

export default function Disputes() {
  const [params] = useSearchParams()   // a KYA liability case links to its dispute
  const [selected, setSelected] = useState(() => disputeFromSearch(params))
  const [refresh, setRefresh] = useState(0)
  return (
    <div className="space-y-6">
      <div className="flex items-center gap-3">
        <Scale className="h-7 w-7 text-rose-400" />
        <div>
          <h1 className="text-2xl font-bold text-white">Payment Disputes</h1>
          <p className="text-sm text-gray-400">Chargebacks with their reason code and deadline. Every representment claim must cite a stored fact; an analyst approves, edits or declines the packet and submits it. Nothing is submitted, accepted or refunded automatically.</p>
        </div>
      </div>
      {!hasAdminToken() ? <p className="text-sm text-gray-500">Disputes need the admin token. Save it on the Review Queue page first.</p> : (
        <>
          <ReviewerBar />
          <div className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
            <DisputesQueue selected={selected} onSelect={setSelected} refresh={refresh} />
            {selected ? <DisputeDetail key={selected} disputeId={selected} onChanged={() => setRefresh(n => n + 1)} /> : <section className="rounded-xl border border-gray-800 bg-gray-900/60 p-4 text-sm text-gray-500">Select a dispute.</section>}
          </div>
        </>
      )}
    </div>
  )
}
