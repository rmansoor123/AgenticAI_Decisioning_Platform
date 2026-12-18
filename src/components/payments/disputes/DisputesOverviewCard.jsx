// Overview disputes card (open route, counts only; spec §10).
import { Scale } from 'lucide-react'
import { STATE_LABELS, DECIDED_BY_LABELS, SOURCE_LABELS, DISCLOSURE_TEXT } from './disputesFormat'

export default function DisputesOverviewCard({ data, error }) {
  const d = data?.disputes
  return (
    <section className="rounded-xl border border-gray-800 bg-gray-900/60 p-4">
      <h2 className="mb-3 flex items-center gap-2 text-sm font-semibold uppercase tracking-wide text-gray-400"><Scale className="h-4 w-4" />Disputes and losses</h2>
      {!data && !error && <p className="text-sm text-gray-500">Loading…</p>}
      {data && !d && <p className="text-sm text-gray-500">{data.disputesMigrationRequired ? 'Apply migration 028 to see disputes.' : 'Dispute counts are unavailable right now.'}</p>}
      {d && (
        <div className="space-y-3 text-xs text-gray-300">
          <div className="flex flex-wrap gap-4">
            <div><p className="text-gray-500">Disputes</p><p className="text-xl font-semibold text-white">{d.total}</p></div>
            <div><p className="text-gray-500">Deadline near</p><p className="text-lg text-amber-300">{d.deadline.near}</p></div>
            <div><p className="text-gray-500">Overdue (sweep pending)</p><p className="text-lg text-red-300">{d.deadline.overdue}</p></div>
            <div><p className="text-gray-500">Simulated win rate</p><p className="text-lg text-gray-100">{d.simulatedWinRate === null ? '—' : `${Math.round(d.simulatedWinRate * 100)}%`}</p></div>
            <div><p className="text-gray-500">Need attention</p><p className="text-lg text-gray-100">{d.attention}</p></div>
          </div>
          <p>By state: {Object.entries(d.byState).filter(([, n]) => n).map(([k, n]) => `${STATE_LABELS[k] ?? k} ${n}`).join(' · ') || 'none'}</p>
          <p>Decided by: {Object.entries(d.decidedBy).filter(([, n]) => n).map(([k, n]) => `${DECIDED_BY_LABELS[k] ?? k} ${n}`).join(' · ') || 'none yet'}</p>
          <p>Loss records: {d.losses.count}{d.losses.count ? ` (${Object.entries(d.losses.bySource).filter(([, n]) => n).map(([k, n]) => `${SOURCE_LABELS[k] ?? k} ${n}`).join(' · ')})` : ''}</p>
          <p className="text-gray-500">{d.disclosures.map(k => DISCLOSURE_TEXT[k] ?? k).join(' ')}</p>
        </div>
      )}
    </section>
  )
}
