// src/components/payments/IssuerOutcomesCard.jsx — issuer decisions, 3-D Secure outcomes and liability shift (open counts).
import { CreditCard } from 'lucide-react'
import { THREE_DS_LABELS, fmtUsd } from './paymentsFormat'

const Tile = ({ label, value }) => <div className="rounded-lg bg-gray-800/60 p-3"><div className="text-xs text-gray-500">{label}</div><div className="text-lg font-semibold tabular-nums text-white">{value}</div></div>

export default function IssuerOutcomesCard({ data, error }) {
  const c = data?.checkouts
  return (
    <section className="rounded-xl border border-gray-800 bg-gray-900/60 p-4">
      <h2 className="mb-3 flex items-center gap-2 text-sm font-semibold uppercase tracking-wide text-gray-400"><CreditCard className="h-4 w-4" />Issuer and 3-D Secure (simulated)</h2>
      {!c && (error ? <p className="text-sm text-red-300">Could not load: {error}</p> : <p className="text-sm text-gray-500">Loading…</p>)}
      {c && (
        <div className="space-y-3">
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <Tile label="Approved" value={c.issuer.approved} />
            <Tile label="Declined" value={c.issuer.declined} />
            <Tile label="Not authorized (3-D Secure)" value={c.issuer.not_authorized} />
            <Tile label="Awaiting issuer" value={c.issuer.pending} />
          </div>
          <table className="w-full text-left text-xs">
            <thead className="text-gray-500"><tr><th className="py-1">3-D Secure outcome</th><th className="text-right">Checkouts</th></tr></thead>
            <tbody>{Object.entries(c.threeDS).map(([k, n]) => <tr key={k} className="border-t border-gray-800 text-gray-300"><td className="py-1">{THREE_DS_LABELS[k] ?? k}</td><td className="text-right tabular-nums">{n}</td></tr>)}</tbody>
          </table>
          <p className="text-xs text-gray-400">Liability shifted to the issuer on {c.liabilityShift.shifted} checkouts ({c.liabilityShift.notShifted} not shifted) · cross-border shipping {c.crossBorder} · volume {fmtUsd(c.amountUsd)}{c.truncated ? ' · window truncated' : ''}</p>
        </div>
      )}
    </section>
  )
}
