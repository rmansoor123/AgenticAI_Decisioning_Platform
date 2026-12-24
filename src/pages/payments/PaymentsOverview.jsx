// src/pages/payments/PaymentsOverview.jsx — Payments Overview (spec §10, P1): open counts only.
import { useEffect, useState } from 'react'
import { useResetOnChange } from '../../hooks/useResetOnChange'
import { CreditCard } from 'lucide-react'
import PaymentsStatusCard from '../../components/payments/PaymentsStatusCard'
import PaymentsScoresCard from '../../components/payments/PaymentsScoresCard'
import IssuerOutcomesCard from '../../components/payments/IssuerOutcomesCard'
import PreventionCard from '../../components/payments/PreventionCard'
import DisputesOverviewCard from '../../components/payments/disputes/DisputesOverviewCard'
import IntelligenceCard from '../../components/payments/intelligence/IntelligenceCard'
import { paymentsRequest } from '../../components/payments/paymentsApi'
import { errorText } from '../../components/payments/paymentsFormat'

// The API snaps the requested window up to one of exactly these and reports the value it used.
const WINDOWS = [[1, '1 h'], [6, '6 h'], [24, '24 h'], [168, '7 d'], [720, '30 d']]

export default function PaymentsOverview() {
  const [hours, setHours] = useState(24)
  const [data, setData] = useState(null)
  const [error, setError] = useState(null)
  useResetOnChange(hours, () => setData(null))
  useEffect(() => {
    let live = true
    paymentsRequest(`/overview?hours=${hours}`).then(d => { if (live) { setData(d); setError(null) } }).catch(e => { if (live) setError(errorText(e)) })
    return () => { live = false }
  }, [hours])
  const shown = Number.isFinite(data?.hours) ? data.hours : hours
  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <CreditCard className="h-7 w-7 text-rose-400" />
          <div>
            <h1 className="text-2xl font-bold text-white">Payments — Overview</h1>
            <p className="text-sm text-gray-400">Every simulated checkout is scored deterministically (low, grey, high, critical). P2 adds checkout-friction policies in shadow: would-have records only. No card number exists anywhere; cards are tokens and keyed fingerprints. P3 adds chargeback disputes and losses (counts here; details on the admin pages).</p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-1">
          {WINDOWS.map(([h, label]) => <button key={h} type="button" onClick={() => setHours(h)} className={`rounded-md px-2 py-1 text-xs ${shown === h ? 'bg-indigo-500/30 text-white' : 'text-gray-400 hover:text-white'}`}>{label}</button>)}
          <span className="ml-2 text-xs text-gray-500">Window: last {shown} h</span>
        </div>
      </div>
      {error && <p className="text-sm text-red-300">{error}</p>}
      <PaymentsStatusCard />
      <PaymentsScoresCard data={data} error={error} />
      <IssuerOutcomesCard data={data} error={error} />
      <PreventionCard data={data} error={error} />
      <DisputesOverviewCard data={data} error={error} />
      <IntelligenceCard intelligence={data?.intelligence} migrationRequired={data?.intelligenceMigrationRequired === true} />
    </div>
  )
}
