// src/components/buyer-risk/reviewFormat.js — the words of the review of a return or a buyer check (buyer risk B3b-1; pure, tested from
// backend/services/buyer-risk/review/__tests__). No word here blames a person: what is not known says nothing about anybody.
import { fmtTime } from '../ato/atoFormat'

/** Mirror backend/services/business/buyer-decisions.js. */
export const REASON_MAX = 1000
export const NAME_MAX = 100
const REVIEW_LABEL = 'Keep in review'
export const KIND = Object.freeze({
  return: {
    base: '/api/returns', noun: 'return', title: 'Return', approve: 'APPROVED', refuse: 'DENIED', review: 'UNDER_REVIEW',
    statedNote: 'These are statements of whoever filed this, and nobody checked them. What is ticked counts neither for nor against the buyer. The refund asked for and the numbers are compared with the records, and so is the reason when the goods are said to be late or missing.',
    labels: { APPROVED: 'Approve the return', DENIED: 'Refuse the return', UNDER_REVIEW: REVIEW_LABEL },
    follows: [
      'The status of the return changes in this platform.',
      'No money moves. An approval pays nothing back; a refund is a separate step outside this page.',
      'Nobody is told automatically, neither the buyer nor the seller.',
      'Later checks read the status: an approved return counts as paid back when another return of the same order is checked, a refused one does not.',
      'Approving or refusing closes the open case. Keeping it in review leaves the case open, or opens it again if a decision had closed it.'
    ]
  },
  buyer: {
    base: '/api/buyer-trust', noun: 'buyer check', title: 'Buyer check', approve: 'APPROVE', refuse: 'RESTRICT', review: 'FLAG',
    statedNote: 'These are statements of whoever filed this, and nobody checked them. The agent reads them too. What the records say stands below.',
    labels: { APPROVE: 'Approve the buyer', RESTRICT: 'Mark as restricted', FLAG: REVIEW_LABEL },
    follows: [
      'The status of this check changes in this platform.',
      'Nothing else in the platform reads it yet: a buyer who is marked as restricted can still buy and send things back.',
      'No money moves.',
      'Nobody is told automatically, neither the buyer nor the seller.',
      'Approving or marking as restricted closes the open case. Keeping it in review leaves the case open, or opens it again if a decision had closed it.'
    ]
  }
})

const STATUS_TEXT = {
  EVALUATING: 'Being checked by the agent', REQUESTED: 'Requested', UNDER_REVIEW: 'In review', UNDER_INVESTIGATION: 'Waiting for a person', FLAG: 'Waiting for a person',
  APPROVED: 'Approved', APPROVE: 'Approved', RECEIVED: 'Received', REFUNDED: 'Refunded', REJECTED: 'Refused', DENIED: 'Refused', RESTRICT: 'Restricted'
}
export const statusText = (status) => STATUS_TEXT[status] ?? 'Not known'
const PROPOSAL_TEXT = { APPROVE: 'Approve', DENY: 'Refuse', RESTRICT: 'Mark the buyer as restricted', INVESTIGATE: 'A person should look at it', FLAG: 'A person should look at it' }
export const proposalText = (decision) => PROPOSAL_TEXT[decision] ?? 'A person should look at it'

export const FAIR_NOTE = 'A dispute, a gift, many returns, a shared address or a missing record is common among honest buyers. "Not known" and "Could not be checked" say nothing for or against anybody.'
export const CHARGEBACK_NOTE = 'A chargeback means that the bank took the money back from the shop after the card holder objected to the payment.'
export const SPELLINGS_NOTE = '"No" means that nothing was found under the numbers as they are written here. The same number written in another way, for example with other capital letters, may have been missed.'
export const NOBODY_CHECKED_BUYER = 'These records are about the buyer number that was stated. Nobody checked that this buyer filed it.'
export const PROPOSAL_NOTE = 'This is only a proposal, written by the agent. It can be wrong or incomplete; you decide.'
export const NO_PROPOSAL = 'There is no proposal of the agent.'
export const RUNNING = 'The agent is still working. You can decide when it has finished; read again in a moment.'
export const STUCK = 'The check of the agent did not end. A person has to decide.'
export const CASE_MISSING = 'The case could not be confirmed when this was checked, so it may be missing in the case queue. Decide it here.'
export const WITHOUT_DECISION = 'The status was set without a name and a reason, so it is not known who decided and why.'
export const PAST = 'The item was already received or the return refunded, so nothing is decided here any more.'
export const ALREADY = 'This is already decided. A new decision is added; the earlier ones stay in the list.'
export const NAME_NOTE = 'Your name, your reason and the time are stored and cannot be changed here. Who has the admin token can read them. The name is stored as you type it; nobody checks it.'
export const NEEDED = 'Enter your name and a reason to decide.'
export const NAME_TOO_LONG = `Your name above is longer than ${NAME_MAX} characters. Shorten it to decide.`
export const NOT_THE_BUYER = 'That can be a slip in the records, or a record that somebody else filed, so it says nothing against the buyer.'
export const LOGIN_TEXT = Object.freeze({
  none: 'Enter the safety admin token above to see the details and to decide.',
  wrong: 'The safety admin token is not right. Enter it again above.',
  off: 'No safety admin token is set up on the server, so nobody can see the details or decide.'
})
/** Which login text belongs to a failed request, or null when it failed for another cause. */
export const loginProblem = (error) => (error?.status === 401 ? 'wrong' : error?.adminRequired ? 'off' : null)

const plain = (text) => String(text).replaceAll('_', ' ').toLowerCase()
const STATED_TEXT = {
  reason: 'Reason for the return', purchaseAmount: 'Price', refundAmount: 'Refund asked for', refundMethod: 'How to pay back', returnShippingPaid: 'Return shipping paid by', isFirstPurchase: 'First purchase',
  chargebackHistory: 'Earlier chargebacks', disputeCount: 'Earlier disputes', serialReturner: 'Ticked: sends things back often', emptyBox: 'Ticked: the box was empty', wardrobing: 'Ticked: the item was used',
  refundExceedsPurchase: 'Ticked: the refund is higher than the price', fundsWithdrawn: 'Ticked: the seller already withdrew the money'
}
function statedValue(code, value) {
  if (typeof value === 'boolean') return value ? 'yes' : 'no'
  if (typeof value === 'number') return code.endsWith('Amount') ? value.toFixed(2) : String(value)
  return typeof value === 'string' ? (code === 'reason' ? value.replaceAll('_', ' ') : plain(value)) : 'not readable'
}
export const statedLines = ({ stated, buyerId, orderId, transactionId, sellerId }) => [
  ...[['Buyer number', buyerId], ['Order number', orderId], ['Transaction number', transactionId], ['Seller number', sellerId]].filter(([, v]) => v !== null).map(([label, v]) => ({ label, value: String(v) })),
  ...stated.map(({ code, value }) => ({ label: STATED_TEXT[code] ?? plain(code), value: statedValue(code, value) }))
]

export const FACT_TITLE = Object.freeze({
  order_known: 'Is the order on record?', order_of_buyer: 'Does the order name this buyer?', order_of_seller: 'Does the order name this seller?', approved_amount: 'Was the payment for the order approved?',
  order_contested: 'Is a dispute, chargeback or refund of the order on record?', shipped: 'Was the order sent?', delivered: 'Was the order delivered?', weight_as_declared: 'Does the weight of the parcel fit?',
  returned_after_delivery: 'Was the return opened after the delivery?', claim_agrees_with_record: 'Do the shipment records fit the stated reason?', other_refund_on_order: 'Was another return of this order refunded?',
  return_parcel_weight: 'Was the returned parcel weighed?', return_inspected: 'Was the returned item inspected?', return_photos: 'Are there photos of the return?',
  known_since: 'Has this buyer bought here before?', account_created: 'Is the start of the account on record?', orders: 'Does this buyer have approved purchases?', orders_contested: 'Were orders of this buyer disputed, charged back or refunded?',
  orders_with_seller: 'Has this buyer bought from this seller?', returns: 'Do returns name this buyer?', return_rate: 'Can returns be compared with purchases?', refunds: 'Were returns that name this buyer refunded?',
  disputes: 'Are there disputes in Payments?', losses: 'Are there losses in Payments?'
})
export const SOURCE_TEXT = Object.freeze({
  transactions: 'purchases', shipments: 'shipments', returns: 'returns', pay_checkouts: 'checkouts in Payments', pay_disputes: 'disputes in Payments', pay_losses: 'losses in Payments'
})
const sourceText = (source) => SOURCE_TEXT[source] ?? 'another source'
/** "Not known" beside a source that failed is not known because of that, so it was not checked. */
export function answerText({ answer, unread }) {
  if (answer === 'yes') return 'Yes'
  if (answer === 'no') return 'No'
  return answer === 'unknown' && !unread ? 'Not known' : 'Could not be checked'
}
/** Causes that lie in the records and that anybody can bring about. */
const RECORDS_UNCLEAR = new Set(['several_orders', 'several_buyers', 'numbers_do_not_match', 'differs_in_case', 'refund_of_unclear_order', 'too_many_records', 'records_disagree'])
export const noteText = ({ reason }) => (RECORDS_UNCLEAR.has(reason) ? NOT_THE_BUYER : null)

/** The facts as they are drawn: those that cannot be answered for one and the same cause stand together, with the cause said once. */
export function grouped(facts) {
  const groups = new Map()
  for (const x of facts) {
    const isOpen = !['Yes', 'No'].includes(answerText(x))
    const key = isOpen ? `${answerText(x)} ${x.text}` : x.code
    if (groups.has(key)) groups.get(key).push(x)
    else groups.set(key, [x])
  }
  return [...groups.values()]
}

/** What is missing in the facts, in one sentence, or null. */
export function gapsText(parts) {
  const facts = Object.values(parts).flatMap(p => p.facts)
  const open = facts.filter(x => answerText(x) === 'Could not be checked')
  const partly = facts.filter(x => answerText(x) !== 'Could not be checked' && x.unread)
  if (!open.length && !partly.length) return null
  const names = [...new Set([...open.map(x => (x.unread ?? x.source)), ...partly.map(x => x.unread)].filter(Boolean).map(sourceText))]
  return [
    open.length ? `${open.length} of ${facts.length} points could not be checked. That says nothing about the buyer.` : 'One source could not be read, so a contradiction there would not be seen.',
    names.length ? `Not read completely: ${names.join(', ')}.` : null, 'Read again in a moment.'
  ].filter(Boolean).join(' ')
}

const many = (n, one, more = `${one}s`) => `${n} ${n === 1 ? one : more}`
const money = (amount, currency) => `${Number(amount).toFixed(2)} ${currency ?? '(currency not known)'}`
const sums = (amounts) => Object.entries(amounts ?? {}).map(([currency, amount]) => money(amount, currency)).join(' and ')
const listed = (parts) => parts.filter(Boolean).join(', ')
const counted = (n, words) => (n ? `${n} ${words}` : null)
const withoutAmount = (n) => (n ? ` ${n} without a readable amount or currency.` : '')
const since = ({ at, days }) => `Since ${at.slice(0, 10)} (${many(Math.round(days), 'day')}).`
const VALUE = {
  approved_amount: (v) => money(v.amount, v.currency),
  order_contested: (v) => `On record: ${listed([v.disputed && 'a dispute', v.chargedBack && 'a chargeback', v.refunded && 'a refund'])}.`,
  shipped: (v) => `${v.shipped} of ${many(v.shipments, 'parcel')} sent.`,
  delivered: (v) => `${v.delivered} of ${many(v.shipments, 'parcel')} delivered${v.lastAt ? `, the last on ${v.lastAt.slice(0, 10)}` : ''}.`,
  returned_after_delivery: (v) => `${many(Math.abs(v.days), 'day')} ${v.days < 0 ? 'before' : 'after'} the delivery.`,
  other_refund_on_order: (v) => `Other returns of the order: ${v.refunds} refunded${v.requested && sums(v.requested) ? ` (${sums(v.requested)} asked for)` : ''}, ${v.approvedOrReceived} approved or received, ${v.open} open.`,
  known_since: since,
  account_created: since,
  orders: (v) => `${listed([`${v.orders} approved${sums(v.amounts) ? ` (${sums(v.amounts)})` : ''}`, counted(v.contested, 'disputed or charged back'), counted(v.refused, 'refused by the payment check'), counted(v.undecided, 'not decided')])}.${withoutAmount(v.withoutAmount)}`,
  orders_contested: (v) => `${listed([counted(v.disputed, 'disputed'), counted(v.chargedBack, 'charged back'), counted(v.refunded, 'refunded'), counted(v.withoutKnownOrder, 'without a known order')])}.`,
  orders_with_seller: (v) => `${many(v.orders, 'approved purchase')}.`,
  returns: (v) => `${many(v.returns, 'return')} (${listed(Object.entries(v.byReason).map(([reason, n]) => `${n} ${reason === 'none' ? 'without a reason' : reason === 'other' ? 'for another reason' : plain(reason)}`))})${v.orders === null ? '' : ` beside ${many(v.orders, 'order')}`}.`,
  return_rate: (v) => `${v.returnedOrders} of ${many(v.orders, 'order')} sent back, ${v.notReceivedOrders} of ${many(v.orders, 'order')} said to be not received.${v.returnsWithoutKnownOrder ? ` ${many(v.returnsWithoutKnownOrder, 'return')} name${v.returnsWithoutKnownOrder === 1 ? 's' : ''} no known order and ${v.returnsWithoutKnownOrder === 1 ? 'is' : 'are'} not counted.` : ''}`,
  refunds: (v) => `${many(v.refunds, 'refunded return')}${sums(v.requested) ? `, ${sums(v.requested)} asked for` : ''}.${withoutAmount(v.withoutAmount)}`,
  // won and lost are said from the side of the shop there
  disputes: (v) => `${many(v.disputes, 'dispute')} on ${many(v.checkouts, 'checkout')}: ${listed([counted(v.byOutcome.won, 'decided for the shop'), v.byOutcome.lost && `${v.byOutcome.lost} decided for the buyer${v.lostWithoutAnswer ? ` (${v.lostWithoutAnswer} because the shop did not answer in time)` : ''}`, counted(v.byOutcome.accepted, 'accepted by the shop'), counted(v.byOutcome.open, 'open'), counted(v.byOutcome.other, 'with an unknown outcome')])}.`,
  losses: (v) => `${many(v.losses, 'loss', 'losses')} on ${many(v.checkouts, 'checkout')}${sums(v.amounts) ? `, ${sums(v.amounts)}` : ''}.`
}
/** The value of a "yes" in words, or null. The text of the fact says what may be concluded from it. */
export function valueText({ code, answer, value }) {
  if (answer !== 'yes' && !(answer === 'no' && code === 'returned_after_delivery')) return null
  return value && VALUE[code] ? VALUE[code](value) : null
}

export const FACT_GROUPS = [['return', 'About the return and its order'], ['buyer', 'About the buyer']]

const ids = (list) => list.join(', ')
/** What became of the case after a decision; `isReview`: the row stays with a person. */
export function casesText({ state, closed, open }, isReview = false) {
  if (state === 'closed') return `Closed: ${ids(closed)}.`
  if (state === 'kept') return `The case stays open: ${ids(open)}.`
  if (state === 'reopened') return `The case is open again: ${ids(open)}.`
  if (state === 'none' && isReview) return 'There is no open case for it, so it waits only here.'
  if (state === 'none') return 'No open case was found, so none was closed.'
  if (open === null) return 'The cases could not be read, so a case may still be open. Look at the case queue.'
  return `The case could not be closed. Still open: ${open.length ? ids(open) : 'more than were read'}. Close it in the case queue.`
}
/** What stands about the case beside a row; `isOpen`: the row still waits for a person. */
export function openCaseText({ openCases }, isOpen) {
  if (openCases === null) return 'It could not be read whether a case is open.'
  if (!openCases.ids.length) return isOpen ? 'No open case was found in the case queue. It waits only here.' : null
  const list = `${ids(openCases.ids.slice(0, 3))}${openCases.ids.length > 3 ? ' and more' : ''}`
  return isOpen ? `Open case: ${list}.` : `This is decided, but a case is still open in the case queue: ${list}.`
}

/** Why a decision was not stored. Without an answer nobody knows. */
export function refusedText(error, noun) {
  const code = error?.codes?.[0]
  if (code === 'row_changed') return `Not saved: this ${noun} was changed after you opened it, by another person or by the agent. Below is the state of now. Look at it before you decide again.`
  if (code === 'still_running') return `Not saved. ${RUNNING}`
  if (code === 'past_decision') return `Not saved. ${PAST}`
  if (code === 'reviewer_invalid') return `Not saved: your name cannot be stored as it is. It needs a character that can be seen, no line break or hidden character, and at most ${NAME_MAX} characters. Type it again above.`
  if (code === 'reason_invalid') return `Not saved: the reason cannot be stored as it is. It needs a character that can be seen, no hidden control character, and at most ${REASON_MAX} characters.`
  const login = loginProblem(error)
  if (login) return `Not saved. ${LOGIN_TEXT[login]}`
  if (!error?.status || error.status === 503) return 'There was no answer in time, so it is not known whether the decision was stored. Look below at the decisions so far, and read again in a moment before you decide again.'
  return 'Not saved: the server refused the decision or had an error. Try again.'
}
export const decisionLine = ({ at, reviewer, status, statusBefore }) => `${fmtTime(at)} UTC: ${statusText(statusBefore)} → ${statusText(status)}, by ${reviewer}`

/** How a case that was closed by a decision on these pages is described on the case page, or null for every other result. */
export const caseResultText = ({ resolution, decidedStatus }) => (resolution === 'DECIDED_BY_PERSON' ? `A person decided on the page of the return or the buyer check: ${statusText(decidedStatus)}` : null)
