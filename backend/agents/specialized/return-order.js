// backend/agents/specialized/return-order.js — a return beside its order on record. An order has several numbers (transaction id, order id,
// also those that only its shipments carry); records and returns count under every one of them. What cannot be read or told apart is unknown.
import { compareIds, idOf, isContested, isObject, isPaid, isPurchase, readRows, sameId, wordOf } from './buyer-checks.js';

export const isAmount = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0;
export const idOfReturn = (r) => idOf(r.returnId) ?? idOf(r.return_id) ?? idOf(r.id);
/** What a return asks for, or null. `amount` counts only where refundAmount is missing. */
export const refundOf = (r) => { const v = r.refundAmount ?? r.amount; return isAmount(v) ? v : null; };
const GRANTED = ['APPROVED', 'RECEIVED', 'REFUNDED'];
const REFUSED = ['REJECTED', 'DENIED'];
export const isGranted = (r) => GRANTED.includes(wordOf(r.status));
const cents = (v) => Math.round(v * 100);

const numbersOf = (r) => [...new Set([r.transactionId, r.orderId, r.originalTransactionId].map(idOf).filter(Boolean))];
const keyOf = (id) => id.toLowerCase();
function indexOf(rows) {
  const index = new Map();
  for (const row of rows) for (const key of new Set(numbersOf(row).map(keyOf))) index.has(key) ? index.get(key).push(row) : index.set(key, [row]);
  return index;
}

/** Reads the tables once; the answer compares any return with them. */
export async function readOrderBook(db) {
  const [transactions, shipments, returns] = await Promise.all(['transactions', 'shipments', 'returns'].map(t => readRows(db, t)));
  const complete = transactions.complete && shipments.complete && returns.complete;
  const [byTransaction, byShipment, byReturn] = [transactions, shipments, returns].map(t => indexOf(t.rows));

  /** Every record under every number of the order; `unclear` when one differs only in case. */
  function recordsOf(orderId) {
    const [numbers, payments, parcels, others] = [new Set([orderId]), new Set(), new Set(), new Set()];
    let unclear = false;
    const collect = (index, into, id, link) => {
      for (const row of index.get(keyOf(id)) ?? []) {
        if (!numbersOf(row).includes(id)) { unclear = true; continue; }
        into.add(row);
        if (link) numbersOf(row).forEach(n => numbers.add(n));
      }
    };
    // the set grows while it is walked, so numbers found on the way are followed too
    for (const id of numbers) { collect(byTransaction, payments, id, true); collect(byShipment, parcels, id, true); }
    for (const id of numbers) collect(byReturn, others, id, false);
    return { payments: [...payments], parcels: [...parcels], others: [...others], unclear };
  }

  /** What the caller says about the purchase is not used: it would be compared with itself. */
  return function compare({ returnId, orderId, buyerId, sellerId, refundAmount }) {
    const base = { returnId, order: 'unknown', amountPaid: null, refundedBefore: null, withinAmountPaid: null, excess: null, sameBuyer: null, sameSeller: null };
    if (idOf(orderId) === null) return base;
    const { payments, parcels, others, unclear } = recordsOf(idOf(orderId));
    const contested = payments.some(p => isContested(p) || wordOf(p.type) === 'REFUND');
    const orders = payments.filter(p => isPurchase(p) && wordOf(p.type) !== 'CHARGEBACK' && (isPaid(p) || isContested(p)));
    const sellers = new Set([...payments, ...parcels].map(r => idOf(r.sellerId)).filter(Boolean));
    // two payments or two sellers under one number cannot tell what was paid for this return
    if (unclear || !complete || orders.length !== 1 || sellers.size > 1 || !isAmount(orders[0].amount)) return base;
    const [order] = orders;
    const earlier = others.filter(r => !sameId(idOfReturn(r), returnId) && !REFUSED.includes(wordOf(r.status)));
    const sum = (list) => list.reduce((total, r) => total + cents(refundOf(r) ?? 0), 0);
    const [refunded, all, paid] = [sum(earlier.filter(isGranted)), sum(earlier), cents(order.amount)];
    const readable = earlier.every(r => refundOf(r) !== null);
    // with another open return on the order nobody knows yet what is left
    const within = !isAmount(refundAmount) ? null : cents(refundAmount) + refunded > paid ? false : readable && cents(refundAmount) + all <= paid ? true : null;
    return { ...base, order: contested ? 'contested' : 'known', amountPaid: order.amount, refundedBefore: refunded / 100, withinAmountPaid: within, excess: within === false ? (cents(refundAmount) + refunded - paid) / 100 : null, sameBuyer: compareIds(order.buyerId, buyerId), sameSeller: compareIds(order.sellerId, sellerId) };
  };
}

/** Words for a person. Returns can be filed by anybody, so this is no finding about the seller. */
export function patternOf(actions, sellerId) {
  const timing = actions.map(a => (a.action?.type === 'check_payout_return_timing' && a.result?.success === true ? a.result.data : null))
    .find(d => isObject(d) && d.collusionIndicator && d.thisReturnNearPayout && sameId(d.sellerId, sellerId));
  return timing ? `${timing.returnsNearPayouts} returns at this seller were filed within 48 hours after a payout, this one among them. A pattern only: who filed them was not checked` : null;
}
