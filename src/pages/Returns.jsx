import { RotateCcw, AlertTriangle, DollarSign, XCircle } from 'lucide-react'
import { useSearchParams } from 'react-router-dom'
import ReviewSection from '../components/buyer-risk/ReviewSection'
import { ListHead, OpenButton, RowStatus } from '../components/buyer-risk/ReviewList'
import { useRows } from '../components/buyer-risk/useRows'

const FILTERS = ['UNDER_INVESTIGATION', 'UNDER_REVIEW', 'REQUESTED', 'EVALUATING', 'APPROVED', 'RECEIVED', 'REFUNDED', 'DENIED', 'REJECTED']

export default function Returns() {
  const [params, setParams] = useSearchParams()   // ?return=<id>: one return can be linked to
  const { rows: records, total, stats, error, status, setStatus, reload } = useRows('/api/returns')
  const selected = params.get('return')
  const open = (id) => setParams(id ? { return: id } : {})

  return (
    <div className="space-y-6">
      {/* Header */}
      <div>
        <h1 className="text-2xl font-bold text-white flex items-center gap-3">
          <div className="p-2 bg-gradient-to-br from-pink-500 to-pink-600 rounded-xl">
            <RotateCcw className="w-6 h-6 text-white" />
          </div>
          Returns
        </h1>
        <p className="text-gray-400 mt-1">Return/refund processing, abuse detection</p>
      </div>

      {/* Stats Cards */}
      {stats && (
        <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
          <div className="bg-[#1a1f2e] rounded-xl border border-gray-800 p-4">
            <div className="flex items-center gap-2 mb-2">
              <RotateCcw className="w-4 h-4 text-pink-400" />
              <span className="text-sm text-gray-400">Total Returns</span>
            </div>
            <div className="text-2xl font-bold text-white">{stats.total || 0}</div>
          </div>
          <div className="bg-[#1a1f2e] rounded-xl border border-gray-800 p-4">
            <div className="flex items-center gap-2 mb-2">
              <DollarSign className="w-4 h-4 text-pink-400" />
              <span className="text-sm text-gray-400">Refunds asked for, all returns</span>
            </div>
            <div className="text-2xl font-bold text-pink-400">${stats.totalRefunds?.toLocaleString() || '0'}</div>
          </div>
          <div className="bg-[#1a1f2e] rounded-xl border border-gray-800 p-4">
            <div className="flex items-center gap-2 mb-2">
              <XCircle className="w-4 h-4 text-gray-400" />
              <span className="text-sm text-gray-400">Refused</span>
            </div>
            <div className="text-2xl font-bold text-white">{(stats.byStatus?.REJECTED || 0) + (stats.byStatus?.DENIED || 0)}</div>
          </div>
          <div className="bg-[#1a1f2e] rounded-xl border border-gray-800 p-4">
            <div className="flex items-center gap-2 mb-2">
              <AlertTriangle className="w-4 h-4 text-gray-400" />
              <span className="text-sm text-gray-400">Stored score above 0 (agent or sample data)</span>
            </div>
            <div className="text-2xl font-bold text-white">{stats.flagged || 0}</div>
          </div>
        </div>
      )}

      <ReviewSection kind="return" selected={selected} onClose={() => open(null)} onChanged={reload} />

      {/* Records Table */}
      <div className="bg-[#1a1f2e] rounded-xl border border-gray-800 overflow-hidden">
        <ListHead title="Recent Returns" count={records.length} total={total} error={error} filters={FILTERS} status={status} onStatus={setStatus} />
        <div className="overflow-auto max-h-[500px]">
          <table className="w-full">
            <thead className="bg-[#141824] sticky top-0">
              <tr className="text-xs text-gray-500">
                <th className="px-4 py-3 text-left">Details</th>
                <th className="px-4 py-3 text-left">Return ID</th>
                <th className="px-4 py-3 text-left">Reason</th>
                <th className="px-4 py-3 text-left">Purchase</th>
                <th className="px-4 py-3 text-left">Refund</th>
                <th className="px-4 py-3 text-left">Paid By</th>
                <th className="px-4 py-3 text-left">Status</th>
                <th className="px-4 py-3 text-left">Stored score</th>
              </tr>
            </thead>
            <tbody>
              {records.map((r, i) => (
                <tr key={r.returnId ?? r.return_id ?? i} className="border-t border-gray-800/50 hover:bg-gray-800/30">
                  <td className="px-4 py-3"><OpenButton id={r.returnId ?? r.return_id} selected={selected} onOpen={open} /></td>
                  <td className="px-4 py-3">
                    <span className="font-mono text-xs text-pink-400">{r.returnId ?? r.return_id}</span>
                  </td>
                  <td className="px-4 py-3 text-xs text-gray-400">
                    {r.reason?.replace(/_/g, ' ')}
                  </td>
                  <td className="px-4 py-3 text-sm text-gray-300">{r.purchaseAmount == null ? '—' : `$${r.purchaseAmount.toFixed(2)}`}</td>
                  <td className="px-4 py-3 text-sm text-gray-300">{r.refundAmount == null ? '—' : `$${r.refundAmount.toFixed(2)}`}</td>
                  <td className="px-4 py-3 text-xs text-gray-400">{r.returnShippingPaid || r.refundMethod || '—'}</td>
                  <td className="px-4 py-3">
                    <RowStatus row={r} />
                  </td>
                  <td className="px-4 py-3 text-sm text-gray-300">{r.riskScore ?? '—'}</td>
                </tr>
              ))}
              {records.length === 0 && (
                <tr>
                  <td colSpan={8} className="px-4 py-8 text-center text-gray-500 text-sm">
                    {error ? 'The returns could not be loaded.' : 'No return records found'}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  )
}
