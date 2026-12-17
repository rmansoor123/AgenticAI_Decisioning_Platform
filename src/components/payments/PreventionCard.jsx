// src/components/payments/PreventionCard.jsx — checkout-friction policies (open counts only; all policies start in shadow).
import { useEffect, useState } from 'react'
import { ShieldCheck } from 'lucide-react'
import { paymentsRequest } from './paymentsApi'
import { POLICY_LABELS, OUTCOME_LABELS, CARRIER_LABELS, HOLD_KIND_LABELS, fmtUsd, platformAtRisk, carrierAmountsText } from './paymentsFormat'

const Tile = ({ label, value }) => <div className="rounded-lg bg-gray-800/60 p-3"><div className="text-xs text-gray-500">{label}</div><div className="text-lg font-semibold tabular-nums text-white">{value}</div></div>
const OUTCOMES = ['would_have', 'flagged', 'review_queued', 'executed']
const n = (v) => (Number.isFinite(v) ? v : 0)
const ms = (v) => (Number.isFinite(v) ? `${Math.round(v)} ms` : '—')
const pairs = (o, labels) => Object.entries(o && typeof o === 'object' ? o : {}).map(([k, v]) => `${labels[k] ?? k} ${n(v)}`)

export default function PreventionCard({ data, error }) {
  const [live, setLive] = useState(null)
  useEffect(() => {
    let on = true
    paymentsRequest('/status').then(d => { if (on) setLive(d?.prevention ?? null) }).catch(() => { if (on) setLive(null) })
    return () => { on = false }
  }, [])
  const p = data?.prevention
  const agent = data?.scores?.agent
  return (
    <section className="rounded-xl border border-gray-800 bg-gray-900/60 p-4">
      <h2 className="mb-3 flex items-center gap-2 text-sm font-semibold uppercase tracking-wide text-gray-400"><ShieldCheck className="h-4 w-4" />Prevention (shadow until promoted)</h2>
      {!data && (error ? <p className="text-sm text-red-300">Could not load: {error}</p> : <p className="text-sm text-gray-500">Loading…</p>)}
      {data && !p && <p className="text-sm text-gray-400">{data.preventionMigrationRequired ? 'Prevention tables missing: apply migration 027.' : 'Prevention data unavailable.'}</p>}
      {p && (
        <div className="space-y-3">
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <Tile label="Action records" value={n(p.actions)} />
            <Tile label="Checkouts with an action" value={n(p.checkouts)} />
            <Tile label="Platform-carried amount at risk" value={platformAtRisk(p.amountAtRiskByCarrierUsd)} />
            <Tile label="Holds placed" value={n(p.holds?.placed)} />
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="text-gray-500"><tr><th className="py-1">Policy</th><th>Mode</th>{OUTCOMES.map(o => <th key={o} className="text-right">{OUTCOME_LABELS[o]}</th>)}</tr></thead>
              <tbody>{Object.entries(p.byPolicy || {}).map(([id, c]) => (
                <tr key={id} className="border-t border-gray-800 text-gray-300">
                  <td className="py-1">{POLICY_LABELS[id] ?? id}</td>
                  <td>{p.policyModes?.[id] ?? '—'}</td>
                  {OUTCOMES.map(o => <td key={o} className="text-right tabular-nums">{n(c?.[o])}</td>)}
                </tr>
              ))}</tbody>
            </table>
          </div>
          <p className="text-xs text-gray-400">
            Amount at risk by liability carrier (per checkout): {carrierAmountsText(p.amountAtRiskByCarrierUsd)} · all carriers {fmtUsd(p.amountAtRiskUsd)}
          </p>
          <p className="text-xs text-gray-400">
            Liability (records): {pairs(p.liability, CARRIER_LABELS).join(' · ') || 'none'}
            {' · '}holds by kind: {pairs(p.holds?.byKind, HOLD_KIND_LABELS).join(', ') || 'none'}
            {agent ? ` · grey-zone agent: ${n(agent.reviewed)} reviewed, ${n(agent.raised)} raised to high, ${n(agent.skipped)} skipped` : ''}
            {p.truncated ? ' · window truncated' : ''}
          </p>
        </div>
      )}
      {live && (
        <p className="mt-3 text-xs text-gray-500">
          Pipeline: {live.enabled ? 'on' : `off${live.reason ? ` (${live.reason})` : ''}`} · queue {n(live.queueDepth)} · hold failures {n(live.holdFailed)} · breaker {live.breakerState ?? '—'} ({n(live.consecutiveFailures)} consecutive failures, {n(live.breakerTrips)} trips) · skipped: breaker {n(live.skippedBreaker)}, queue full {n(live.skippedQueueFull)}, issuers {n(live.issuersSkipped)} · step latency p50 {ms(live.stepLatencyMs?.p50)} / p95 {ms(live.stepLatencyMs?.p95)} · settle sweep {n(live.settleSwept)} settled
        </p>
      )}
    </section>
  )
}
