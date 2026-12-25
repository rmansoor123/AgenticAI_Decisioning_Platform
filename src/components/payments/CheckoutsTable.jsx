// src/components/payments/CheckoutsTable.jsx — admin-only, masked checkout list (R8). No request without a saved token.
import { useEffect, useState } from 'react'
import { useResetOnChange } from '../../hooks/useResetOnChange'
import { ListChecks, Lock } from 'lucide-react'
import { paymentsRequest, hasAdminToken } from './paymentsApi'
import { BAND_CLASS, fmtTime, fmtUsd, issuerText, shippingText, checkoutsQuery, factorsText, errorText, THREE_DS_LABELS, actionsText, agentText, agentTrustText } from './paymentsFormat'

const PAGE = 50
const WINDOWS = [[24, '24 h'], [168, '7 d'], [720, '30 d']]

/** The review agent's verdict and, on a checkout made by an AI shopping agent, one line on its trust result. */
export function AgentCell({ c }) {
  const trust = agentTrustText(c.agentTrust, c.score)
  if (!trust) return agentText(c.agent)
  return <>{agentText(c.agent)}<div className="text-gray-400">AI agent: {trust}</div></>
}

export default function CheckoutsTable() {
  const [hours, setHours] = useState(24)
  const [band, setBand] = useState('all')
  const [offset, setOffset] = useState(0)
  const [data, setData] = useState(null)
  const [error, setError] = useState(null)
  const allowed = hasAdminToken()
  useResetOnChange([allowed, hours, band, offset].join('|'), () => setData(null))
  useEffect(() => {
    if (!allowed) return
    let live = true
    paymentsRequest(`/checkouts${checkoutsQuery({ hours, band, limit: PAGE, offset })}`, { admin: true }).then(d => { if (live) { setData(d); setError(null) } }).catch(e => { if (live) setError(errorText(e)) })
    return () => { live = false }
  }, [allowed, hours, band, offset])
  if (!allowed) return <section className="rounded-xl border border-gray-800 bg-gray-900/60 p-4 text-sm text-gray-400"><Lock className="mr-2 inline h-4 w-4" />Checkout details need the admin token. Save it on the Review Queue page, then reload.</section>
  return (
    <section className="rounded-xl border border-gray-800 bg-gray-900/60 p-4">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h2 className="flex items-center gap-2 text-sm font-semibold uppercase tracking-wide text-gray-400"><ListChecks className="h-4 w-4" />Checkouts</h2>
        <div className="flex flex-wrap gap-1">
          {WINDOWS.map(([h, label]) => <button key={h} type="button" onClick={() => { setHours(h); setOffset(0) }} className={`rounded-md px-2 py-1 text-xs ${hours === h ? 'bg-indigo-500/30 text-white' : 'text-gray-400 hover:text-white'}`}>{label}</button>)}
          {['all', 'low', 'grey', 'high', 'critical'].map(b => <button key={b} type="button" onClick={() => { setBand(b); setOffset(0) }} className={`rounded-md px-2 py-1 text-xs ${band === b ? 'bg-indigo-500/30 text-white' : 'text-gray-400 hover:text-white'}`}>{b}</button>)}
        </div>
      </div>
      {error && <p className="text-xs text-red-300">{error}</p>}
      {data && data.checkouts.length === 0 && <p className="text-sm text-gray-500">No checkouts in this window.</p>}
      {data && data.checkouts.length > 0 && (
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="text-gray-500"><tr><th className="py-1">Time</th><th>Checkout</th><th>Merchant</th><th>Buyer</th><th>Card</th><th className="text-right">Amount</th><th>Items</th><th>Shipping</th><th>Network</th><th>Score</th><th>Top factors</th><th>Issuer</th><th>3-D Secure</th><th>Liability</th><th>Actions</th><th>Agent</th></tr></thead>
            <tbody>
              {data.checkouts.map(c => (
                <tr key={c.checkoutId} className="border-t border-gray-800 align-top text-gray-300">
                  <td className="py-1 whitespace-nowrap">{fmtTime(c.ts)}</td>
                  <td className="font-mono">{c.checkoutId}</td>
                  <td className="font-mono">{c.merchantId}</td>
                  <td className="font-mono">{c.buyer ?? '—'}{c.accountAgeDays !== null && <span className="text-gray-500"> · {c.accountAgeDays} d</span>}</td>
                  <td>{c.card.brand} {c.card.type} · {c.card.country} · {c.card.last4}</td>
                  <td className="text-right tabular-nums">{fmtUsd(c.amount)}</td>
                  <td>{c.itemCount} × {c.resaleClass}</td>
                  <td>{shippingText(c)}</td>
                  <td>{c.ipCountry ?? '—'} · {c.networkType ?? '—'}</td>
                  <td>{c.score ? <span className={`rounded px-1.5 ${BAND_CLASS[c.score.band] || ''}`}>{c.score.value} {c.score.band}</span> : '—'}</td>
                  <td className="max-w-xs">{c.score ? factorsText(c.score.factors) : '—'}</td>
                  <td>{issuerText(c.issuer)}</td>
                  <td>{c.issuer ? (THREE_DS_LABELS[c.issuer.threeDS] ?? c.issuer.threeDS) : '—'}</td>
                  <td>{c.issuer ? (c.issuer.liabilityShift ? 'issuer' : 'merchant') : '—'}</td>
                  <td className="max-w-xs">{actionsText(c.actions)}</td>
                  <td className="max-w-xs"><AgentCell c={c} /></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {data && (
        <div className="mt-3 flex items-center gap-2 text-xs text-gray-400">
          <button type="button" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE))} className="rounded-md px-2 py-1 hover:text-white disabled:opacity-40">Previous</button>
          <button type="button" disabled={data.checkouts.length < PAGE} onClick={() => setOffset(offset + PAGE)} className="rounded-md px-2 py-1 hover:text-white disabled:opacity-40">Next</button>
          <span>Masked: no card token, fingerprint, BIN or address is ever sent to this page.</span>
        </div>
      )}
    </section>
  )
}
