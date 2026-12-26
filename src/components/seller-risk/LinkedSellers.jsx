// src/components/seller-risk/LinkedSellers.jsx — the sellers who share details with this one (seller plan S2 Task 6): the result in one sentence,
// what was not compared, each linked seller with its status now, details that many share, and the group around.
import { Link } from 'react-router-dom'
import Block from './Block'
import { sellerHref } from './honestAssessmentFormat'
import {
  LINK_IS_NO_PROOF, NOT_ASSESSED, SIMULATED_LINKS, badgeText, changeText, countText, crowdText, currentText, groupText, harmlessText, hasSellers, momentText, notComparedLines,
  resultText, sellerStatusText, sharedText, stepText, storedStatusText, strengthText
} from './linkedSellersFormat'

const BADGE = 'inline-block rounded px-2 py-0.5'

function SellerLink({ id }) {
  if (id === null) return 'A seller whose id is too long to show'
  return <Link to={sellerHref(id)} className="break-all font-mono text-indigo-300 underline hover:text-indigo-200">{id}</Link>
}

/** The words carry the meaning; the colours are those of the checks. */
function LinkedSeller({ seller, linked }) {
  const harmless = harmlessText(seller)
  return (
    <li className="space-y-1 rounded-lg border border-gray-800 bg-gray-950/60 p-3">
      <div className="flex flex-wrap items-center gap-2">
        <SellerLink id={seller.sellerId} />{' '}
        <span className={`${BADGE} bg-gray-700/60 text-gray-300`}>{strengthText(seller)}</span>{' '}
        {seller.blocked && <span className={`${BADGE} bg-amber-500/15 text-amber-300`}>{badgeText(seller)}</span>}
      </div>
      <p>{sharedText(seller)}</p>
      {harmless && <p className="text-gray-400">{harmless}</p>}
      <p>{sellerStatusText(seller, linked)}</p>
      <p className="text-gray-400">{currentText(seller)}</p>
    </li>
  )
}

function Group({ linked }) {
  const { group } = linked
  return (
    <div className="space-y-1">
      <h5 className="text-xs font-semibold uppercase tracking-wide text-gray-400">Group over strong links</h5>
      <p className={group.tooLarge ? 'text-amber-300' : ''}>{groupText(linked)}</p>
      {group.blocked.length > 0 && (
        <ul className="list-disc space-y-1 pl-5">
          {group.blocked.map((m, i) => <li key={i}><SellerLink id={m.sellerId} />: {stepText(m)}{m.via && <>, over <SellerLink id={m.via} /></>}</li>)}
        </ul>
      )}
    </div>
  )
}

function Found({ linked }) {
  const { sellers, crowds, group, live, count } = linked
  const unread = notComparedLines(linked)
  const changed = changeText(linked)
  return (
    <>
      {changed && <p className="text-amber-300">{changed}</p>}
      {unread.length > 0 && <ul className="list-disc space-y-1 pl-5 text-amber-300">{unread.map(x => <li key={x}>{x}</li>)}</ul>}
      {!live && <p className="text-amber-300">{storedStatusText(linked)}</p>}
      {count > 0 && <p>{countText(linked)}</p>}
      {sellers.length > 0 && <ul className="space-y-2">{sellers.map((s, i) => <LinkedSeller key={i} seller={s} linked={linked} />)}</ul>}
      {crowds.length > 0 && <ul className="list-disc space-y-1 pl-5">{crowds.map(c => <li key={c.kind}>{crowdText(c)}</li>)}</ul>}
      {group && (group.count > 0 || group.tooLarge) && <Group linked={linked} />}
    </>
  )
}

/** @param {{ linked?: object }} props linkedSellersView of the backend; without it the links have not been assessed yet */
export default function LinkedSellers({ linked }) {
  if (!linked) return <Block title="Linked sellers"><p className="text-gray-400">{NOT_ASSESSED}</p></Block>
  return (
    <Block title="Linked sellers">
      <div className="space-y-2">
        {linked.simulated && <p className="text-amber-300">{SIMULATED_LINKS}</p>}
        <p className={linked.state === 'none' ? '' : 'text-amber-300'}>{resultText(linked)}</p>
        {linked.at && <p className="text-gray-500">{momentText(linked)}</p>}
        {hasSellers(linked) && <Found linked={linked} />}
        <p className="text-amber-200">{LINK_IS_NO_PROOF}</p>
      </div>
    </Block>
  )
}
