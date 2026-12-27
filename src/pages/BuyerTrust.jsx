// The buyer checks that were made, and the place where a person decides about one (buyer risk B3b-1). New checks are made on /buyer-trust/live.
import { Link, useSearchParams } from 'react-router-dom'
import { Plus, Users } from 'lucide-react'
import ReviewSection from '../components/buyer-risk/ReviewSection'
import { ListHead, OpenButton, RowStatus } from '../components/buyer-risk/ReviewList'
import { proposalText } from '../components/buyer-risk/reviewFormat'
import { useRows } from '../components/buyer-risk/useRows'
import { fmtTime } from '../components/ato/atoFormat'

const FILTERS = ['FLAG', 'EVALUATING', 'APPROVE', 'RESTRICT']
const HEAD = ['Details', 'Check', 'Buyer', 'Seller', 'Made (UTC)', 'The agent proposed', 'Status']   // the button first: on a phone the table is wider than the page

export default function BuyerTrust() {
  const [params, setParams] = useSearchParams()   // ?check=<id>: one check can be linked to
  const { rows, total, error, status, setStatus, reload } = useRows('/api/buyer-trust')
  const selected = params.get('check')
  const open = (id) => setParams(id ? { check: id } : {})
  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="flex items-center gap-3 text-2xl font-bold text-white"><Users aria-hidden="true" className="h-6 w-6 text-sky-400" />Buyer Trust</h1>
          <p className="mt-1 text-gray-400">Checks of buyers, the facts on record, and the decision of a person</p>
        </div>
        <Link to="/buyer-trust/live" className="flex items-center gap-2 rounded-lg border border-gray-700 px-4 py-2 text-sm text-gray-200 hover:bg-gray-800"><Plus aria-hidden="true" className="h-4 w-4" />New check</Link>
      </div>
      <ReviewSection kind="buyer" selected={selected} onClose={() => open(null)} onChanged={reload} />
      <div className="overflow-hidden rounded-xl border border-gray-800 bg-[#1a1f2e]">
        <ListHead title="Recent Buyer Checks" count={rows.length} total={total} error={error} filters={FILTERS} status={status} onStatus={setStatus} />
        <div className="max-h-[500px] overflow-auto">
          <table className="w-full">
            <thead className="sticky top-0 bg-[#141824]"><tr className="text-xs text-gray-400">{HEAD.map(h => <th key={h} className="px-4 py-3 text-left">{h}</th>)}</tr></thead>
            <tbody>
              {rows.map(r => (
                <tr key={r.check_id} className="border-t border-gray-800/50 text-xs text-gray-300">
                  <td className="px-4 py-3"><OpenButton id={r.check_id} selected={selected} onOpen={open} /></td>
                  <td className="px-4 py-3 font-mono">{r.check_id}</td>
                  <td className="px-4 py-3 font-mono">{r.buyerId ?? 'not named'}</td>
                  <td className="px-4 py-3 font-mono">{r.sellerId ?? '—'}</td>
                  <td className="whitespace-nowrap px-4 py-3">{fmtTime(r.createdAt)}</td>
                  <td className="px-4 py-3">{r.riskAssessment?.decision ? proposalText(r.riskAssessment.decision) : '—'}</td>
                  <td className="px-4 py-3"><RowStatus row={r} /></td>
                </tr>
              ))}
              {rows.length === 0 && <tr><td colSpan={HEAD.length} className="px-4 py-8 text-center text-sm text-gray-400">{error ? 'The checks could not be loaded.' : 'No buyer checks found'}</td></tr>}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  )
}
