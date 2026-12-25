// src/pages/payments/Losses.jsx — Payment Losses (spec §10, P3): one loss view (chargebacks, write-offs, refunds, ATO funds lost); admin.
import { useState } from 'react'
import { PiggyBank } from 'lucide-react'
import { hasAdminToken } from '../../components/payments/paymentsApi'
import ReviewerBar from '../../components/payments/disputes/ReviewerBar'
import LossesSummaryCard from '../../components/payments/disputes/LossesSummaryCard'
import LossesTable from '../../components/payments/disputes/LossesTable'
import LossActionForm from '../../components/payments/disputes/LossActionForm'

const WINDOWS = [[24, '24 h'], [168, '7 d'], [720, '30 d']]

export default function Losses() {
  const [hours, setHours] = useState(720)
  const [refresh, setRefresh] = useState(0)
  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <PiggyBank className="h-7 w-7 text-rose-400" />
          <div>
            <h1 className="text-2xl font-bold text-white">Payment Losses</h1>
            <p className="text-sm text-gray-400">Lost and accepted chargebacks, analyst write-offs and refunds (each a balanced ledger posting) and ATO funds lost (read-only), attributed by what was observable at checkout.</p>
          </div>
        </div>
        <div className="flex gap-1">{WINDOWS.map(([h, label]) => <button key={h} type="button" onClick={() => setHours(h)} className={`rounded-md px-2 py-1 text-xs ${hours === h ? 'bg-indigo-500/30 text-white' : 'text-gray-400 hover:text-white'}`}>{label}</button>)}</div>
      </div>
      {!hasAdminToken() ? <p className="text-sm text-gray-500">Losses need the admin token. Save it on the Review Queue page first.</p> : (
        <>
          <LossesSummaryCard hours={hours} refresh={refresh} />
          <ReviewerBar />
          <LossActionForm onDone={() => setRefresh(n => n + 1)} />
          <LossesTable hours={hours} refresh={refresh} />
        </>
      )}
    </div>
  )
}
