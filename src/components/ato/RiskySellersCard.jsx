// src/components/ato/RiskySellersCard.jsx — sellers ranked by their riskiest scored event (admin token; masked contact data).
import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { UserX } from 'lucide-react'
import { atoRequest, hasAdminToken, BAND_CLASS } from './atoApi'

export default function RiskySellersCard() {
  const [rows, setRows] = useState(null)
  const [error, setError] = useState(null)
  const admin = hasAdminToken()
  useEffect(() => {
    if (!admin) return
    let live = true
    atoRequest('/sellers?hours=720&limit=25', { admin: true }).then(d => { if (live) setRows(d.sellers) }).catch(e => { if (live) setError(e.adminRequired ? 'The admin token was rejected (set it on the Review Queue page).' : e.message) })
    return () => { live = false }
  }, [admin])
  return (
    <section className="rounded-xl border border-gray-800 bg-gray-900/60 p-4">
      <h2 className="mb-2 flex items-center gap-2 text-sm font-semibold uppercase tracking-wide text-gray-400"><UserX className="h-4 w-4" />Riskiest sellers (30 d)</h2>
      {!admin && <p className="text-sm text-gray-500">Seller-level data needs the admin token. Save it on the Review Queue page first.</p>}
      {error && <p className="text-xs text-red-300">{error}</p>}
      {rows && rows.length === 0 && <p className="text-sm text-gray-500">No scored events yet.</p>}
      {rows && rows.length > 0 && (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[640px] text-left text-xs">
            <thead className="text-gray-500"><tr><th className="py-1">Seller</th><th>Email</th><th>MFA</th><th className="text-right">Max score</th><th>Band</th><th className="text-right">High / scored</th><th>Last event</th></tr></thead>
            <tbody>
              {rows.map(r => (
                <tr key={r.sellerId} className="border-t border-gray-800 text-gray-300">
                  <td className="py-1 font-mono"><Link to={`/ato/sellers/${encodeURIComponent(r.sellerId)}`} className="text-indigo-300 hover:underline">{r.sellerId}</Link></td>
                  <td>{r.email ?? '—'}</td>
                  <td>{r.mfa?.enabled ? r.mfa.method : 'none'}</td>
                  <td className="text-right tabular-nums">{r.maxScore}</td>
                  <td><span className={`rounded px-1.5 py-0.5 ${BAND_CLASS[r.maxBand] || ''}`}>{r.maxBand}</span></td>
                  <td className="text-right tabular-nums">{r.high} / {r.scored}</td>
                  <td className="whitespace-nowrap">{r.lastEventAt}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  )
}
