// src/pages/payments/Checkouts.jsx — Payment Checkouts (spec §10, P1): admin token, masked.
import { ListChecks } from 'lucide-react'
import CheckoutsTable from '../../components/payments/CheckoutsTable'

export default function Checkouts() {
  return (
    <div className="space-y-6">
      <div className="flex items-center gap-3">
        <ListChecks className="h-7 w-7 text-rose-400" />
        <div>
          <h1 className="text-2xl font-bold text-white">Payment Checkouts</h1>
          <p className="text-sm text-gray-400">Scored checkouts with the issuer's simulated result. Buyer ids are shortened and card details masked; ground truth is never shown here.</p>
        </div>
      </div>
      <CheckoutsTable />
    </div>
  )
}
