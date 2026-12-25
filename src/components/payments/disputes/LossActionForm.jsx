// Analyst-only write-off or refund of a checkout (never automatic): admin token + reviewer token, in-page confirmation.
import { useState } from 'react'
import { HandCoins } from 'lucide-react'
import { paymentsRequest } from '../paymentsApi'
import { reviewerHeaders } from '../../trust-safety/adminToken'
import { fmtUsd } from '../paymentsFormat'
import { LOSS_REASON_LABELS, amountUsdOk, actionErrorText } from './disputesFormat'

export default function LossActionForm({ onDone }) {
  const [kind, setKind] = useState('write-off')
  const [checkoutId, setCheckoutId] = useState('')
  const [amount, setAmount] = useState('')
  const [reasonCode, setReasonCode] = useState('confirmed_fraud')
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState(null)
  const valid = /^CHK-[A-Za-z0-9-]{1,64}$/.test(checkoutId.trim()) && amountUsdOk(amount)
  const submit = async () => {
    setBusy(true)
    try {
      const r = await paymentsRequest(`/losses/${kind}`, { method: 'POST', admin: true, headers: reviewerHeaders(), body: { checkoutId: checkoutId.trim(), amountUsd: Number(amount), reasonCode } })
      setMsg(`${r.status === 'exists' ? 'Already recorded' : 'Recorded'}: ${fmtUsd(r.loss.amountUsd)} (${r.loss.postingStatus ?? r.loss.posting?.status ?? 'posted'})`)
      setConfirming(false); onDone?.()
    } catch (e) { setMsg(actionErrorText(e)) } finally { setBusy(false) }
  }
  return (
    <section className="space-y-3 rounded-xl border border-gray-800 bg-gray-900/60 p-4 text-xs">
      <h2 className="flex items-center gap-2 text-sm font-semibold uppercase tracking-wide text-gray-400"><HandCoins className="h-4 w-4" />Write-off or refund (analyst only)</h2>
      <div className="flex flex-wrap items-center gap-2">
        <select aria-label="Kind" value={kind} onChange={e => setKind(e.target.value)} className="rounded-md border border-gray-700 bg-gray-950 px-2 py-1 text-gray-200"><option value="write-off">Write-off</option><option value="refund">Refund</option></select>
        <input aria-label="Checkout id" value={checkoutId} onChange={e => setCheckoutId(e.target.value)} placeholder="CHK-…" className="w-56 rounded-md border border-gray-700 bg-gray-950 px-2 py-1 font-mono text-gray-100" />
        <input aria-label="Amount (USD)" value={amount} onChange={e => setAmount(e.target.value)} placeholder="Amount USD" className="w-28 rounded-md border border-gray-700 bg-gray-950 px-2 py-1 text-gray-100" />
        <select aria-label="Reason" value={reasonCode} onChange={e => setReasonCode(e.target.value)} className="rounded-md border border-gray-700 bg-gray-950 px-2 py-1 text-gray-200">{Object.entries(LOSS_REASON_LABELS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select>
        <button type="button" disabled={!valid || busy} onClick={() => setConfirming(true)} className="rounded-md bg-indigo-600 px-3 py-1 font-medium text-white hover:bg-indigo-500 disabled:opacity-50">Review</button>
      </div>
      {confirming && (
        <div className="flex flex-wrap items-center gap-2 rounded-md border border-amber-700/60 bg-amber-900/20 p-2 text-amber-100">
          <span>{kind === 'refund' ? 'Refund' : 'Write off'} {fmtUsd(Number(amount))} on {checkoutId.trim()}? This posts a balanced loss to the ledger and cannot be undone here.</span>
          <button type="button" disabled={busy} onClick={submit} className="rounded-md bg-amber-600 px-3 py-1 font-medium text-white hover:bg-amber-500 disabled:opacity-50">Confirm</button>
          <button type="button" onClick={() => setConfirming(false)} className="rounded-md border border-gray-700 px-3 py-1 text-gray-200">Cancel</button>
        </div>
      )}
      {msg && <p className="text-gray-300">{msg}</p>}
    </section>
  )
}
