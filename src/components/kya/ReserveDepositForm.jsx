// src/components/kya/ReserveDepositForm.jsx — a deposit to an operator's reserve. The reviewer types the reference of the deposit: the same
// reference is booked once, so a request without an answer can be sent again as it is.
import { useState } from 'react'
import AnalystActionForm from './AnalystActionForm'
import { DEPOSIT_REFUSALS_TEXT, depositResult, parseDeposit, usd } from './liabilityFormat'

const field = 'rounded border border-gray-700 bg-gray-950 px-2 py-1 text-xs text-gray-100'

export default function ReserveDepositForm({ operatorId, running = null, disabled = false, onAction }) {
  const [amount, setAmount] = useState('')
  const [reference, setReference] = useState('')
  const { body, error } = parseDeposit(amount, reference)
  const off = Boolean(running) || disabled
  return (
    <div className="border-t border-gray-800 py-2">
      <p className="font-semibold text-gray-200">Book a deposit to this operator&apos;s reserve</p>
      <p className="text-gray-400">One reviewer is enough. The same reference is booked once: after a request without an answer, send it again unchanged. {DEPOSIT_REFUSALS_TEXT}</p>
      <div className="flex flex-wrap items-center gap-2 pt-1">
        <input aria-label="Deposit in USD" inputMode="decimal" autoComplete="off" placeholder="Amount in USD" value={amount} disabled={off} onChange={e => setAmount(e.target.value)} className={field} />
        <input aria-label="Reference of the deposit" autoComplete="off" placeholder="Reference, 8 to 64 characters" value={reference} disabled={off} onChange={e => setReference(e.target.value)} className={`${field} w-64`} />
      </div>
      {error && amount && reference && <p className="text-amber-300">{error}</p>}
      <AnalystActionForm key={`${amount}|${reference}`} subject={`operator ${operatorId}`} actions={['deposit']} labels={{ deposit: 'Deposit' }} choices={null} running={running} disabled={disabled || !body}
        confirm={() => <p>Book {usd(Math.round((body?.amountUsd ?? NaN) * 100))} to the reserve of operator <span className="font-mono">{operatorId}</span> under the reference <span className="font-mono">{body?.depositRef}</span>?</p>}
        onSubmit={() => onAction({ action: 'deposit', label: 'Deposit', body, describe: depositResult })} />
    </div>
  )
}
