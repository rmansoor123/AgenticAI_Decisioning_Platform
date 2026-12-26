// src/components/seller-risk/SellersToReview.jsx — the sellers that wait for a person (seller plan S3 Task 4). The order is that of sign-up; whoever reviews can
// sort them by the review priority instead. The choice holds for this visit only and changes nothing for anybody else.
import { useEffect, useId, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { requestJson } from '../trust-safety/governance/govApi'
import KyaLoadError from '../kya/KyaLoadError'
import { useKyaLoad } from '../kya/useKyaLoad'
import { sellerHref } from './honestAssessmentFormat'
import { GROUP_NOTE, ORDERS, ORIGIN, SUGGESTION, badgeText, countText, failedText, groupsOf, orderText, signedUpText, whyLine } from './reviewPriorityFormat'

const STEP = 25
const FOCUS = 'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-400'
const BUTTON = `min-h-11 rounded-lg border px-3 py-2 disabled:opacity-50 ${FOCUS}`
const request = (path) => requestJson('/api/onboarding', path)

function WaitingSeller({ seller, linkId }) {
  const why = whyLine(seller)
  return (
    <li className="space-y-1 rounded-lg border border-gray-800 bg-gray-950/60 p-3">
      <div className="flex flex-wrap items-center gap-2">
        <Link id={linkId} to={sellerHref(seller.sellerId)} className={`break-all font-mono text-indigo-300 underline hover:text-indigo-200 ${FOCUS}`}>{seller.sellerId}</Link>{' '}
        <span className={`rounded px-2 py-0.5 ${seller.group === 'high' ? 'bg-amber-500/15 text-amber-300' : 'bg-gray-700/60 text-gray-300'}`}>{badgeText(seller)}</span>{' '}
        {seller.simulated && <span className="rounded bg-gray-700/60 px-2 py-0.5 text-gray-300">Simulated</span>}
      </div>
      {seller.businessName && <p className="break-words text-gray-200">{seller.businessName}</p>}
      {why && <p>{why}</p>}
      <p className="text-gray-400">{signedUpText(seller)}</p>
    </li>
  )
}

function List({ data }) {
  const [order, setOrder] = useState(ORDERS[0][0])
  const [shown, setShown] = useState(STEP)
  const ids = useId()
  const next = useRef(null)
  const { sellers } = data
  const linkIdOf = ({ sellerId }) => `${ids}-${sellerId}`
  // the button that was pressed may be gone, and stands below the new ones otherwise: the keyboard goes on at the first new seller
  useEffect(() => {
    if (next.current === null) return
    document.getElementById(next.current)?.focus()
    next.current = null
  }, [shown])
  const showMore = () => {
    next.current = linkIdOf(groupsOf(sellers, order, shown + STEP).flatMap(g => g.list)[shown])
    setShown(shown + STEP)
  }
  if (sellers.length === 0) return <p className="text-gray-400">No seller waits for a review.</p>
  return (
    <>
      <p className={data.more ? 'text-amber-300' : ''}>{countText(data)}</p>
      <div role="group" aria-label="Order of the list" className="flex flex-wrap gap-2">
        {ORDERS.map(([value, label]) => (
          <button key={value} type="button" aria-pressed={order === value} onClick={() => { setOrder(value); setShown(STEP) }} className={`${BUTTON} ${order === value ? 'border-indigo-500 bg-indigo-500/30 text-white' : 'border-gray-700 text-gray-300 hover:text-white'}`}>{label}</button>
        ))}
      </div>
      <p role="status" className="text-gray-400">{orderText(order)}</p>
      <p className="text-amber-200">{SUGGESTION} {ORIGIN}</p>
      {groupsOf(sellers, order, shown).map(({ key, title, count, list }) => (
        <div key={key} className="space-y-2">
          {title && <h4 className="text-sm font-semibold text-white">{title} ({count})</h4>}
          {title && GROUP_NOTE[key] && <p className="text-gray-400">{GROUP_NOTE[key]}</p>}
          <ol className="space-y-2">{list.map(s => <WaitingSeller key={s.sellerId} seller={s} linkId={linkIdOf(s)} />)}</ol>
        </div>
      ))}
      {sellers.length > shown && <button type="button" onClick={showMore} className={`${BUTTON} border-gray-700 text-gray-200 hover:bg-gray-800`}>Show more ({sellers.length - shown} not shown)</button>}
    </>
  )
}

export default function SellersToReview() {
  const title = useId()
  const { data, error, loading, reload } = useKyaLoad('/sellers-to-review', request)
  return (
    <section aria-labelledby={title} className="space-y-4 rounded-xl border border-gray-800 bg-[#12121a] p-4 text-xs text-gray-300 sm:p-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 id={title} className="text-base font-semibold text-white">Sellers waiting for review</h3>
        {data && !error && <button type="button" disabled={loading} onClick={reload} className={`${BUTTON} border-gray-700 text-gray-200 hover:bg-gray-800`}>{loading ? 'Refreshing…' : 'Refresh the list'}</button>}
      </div>
      <KyaLoadError error={error} stale={Boolean(data)} busy={loading} onRetry={reload} />
      {!data && !error && <p className="text-gray-500">Loading…</p>}
      {data && failedText(data) && <p className="text-amber-300">{failedText(data)}</p>}
      {data && <List data={data} />}
    </section>
  )
}
