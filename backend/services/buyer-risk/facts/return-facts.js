// backend/services/buyer-risk/facts/return-facts.js — what the records say about one return. No decision and no score. What the buyer or
// the caller states is listed under `stated` and answers nothing; `riskFlags` of seeded rows are random and are not even listed.
import { fact, gapIn, unanswered } from './fact.js';
import { findOrder } from './order.js';
import { amountOf, currencyOf, daysBetween, decisionOf, differsInCase, idOf, isChargeback, isDisputed, isoOf, isRefundRow, pastTimeOf, reasonOf, refundOf, stateOf, sumMoney, timeOf, wordOf } from './read.js';
import { createSources, cutShort, missing } from './sources.js';

export const RETURN_FACT_CODES = Object.freeze([
  'order_known', 'order_of_buyer', 'order_of_seller', 'approved_amount', 'order_contested', 'shipped', 'delivered', 'weight_as_declared', 'returned_after_delivery', 'claim_agrees_with_record',
  'other_refund_on_order', 'return_parcel_weight', 'return_inspected', 'return_photos',
]);
const STATED_FLAGS = ['serialReturner', 'emptyBox', 'wardrobing', 'refundExceedsPurchase', 'fundsWithdrawn'];

const unknown = (reason, source) => missing('unknown', reason, source);
const SENT = new Set(['SHIPPED', 'PICKED_UP', 'IN_TRANSIT', 'DELIVERED', 'RETURNED', 'RETURNED_TO_SENDER']);
const WAITING = new Set(['PENDING', 'LABEL_CREATED']);
const NOT_DELIVERED = new Set([...WAITING, 'SHIPPED', 'PICKED_UP', 'IN_TRANSIT', 'FAILED', 'RETURNED_TO_SENDER']);

/** One shipment record: { state: delivered | not_delivered | unclear, at, reason }. */
function deliveryOf({ data, at: created }, now) {
  const status = wordOf(data.status);
  const dated = data.actualDelivery !== undefined && data.actualDelivery !== null;
  const at = pastTimeOf(data.actualDelivery, now);
  if (status === 'DELIVERED' || (status === 'RETURNED' && at !== null)) {
    if (at !== null && created !== null && at < created) return { state: 'unclear', reason: 'delivery_before_shipment' };
    return { state: 'delivered', at };
  }
  if (!NOT_DELIVERED.has(status)) return { state: 'unclear', reason: 'status_unclear' };
  return dated ? { state: 'unclear', reason: 'records_disagree' } : { state: 'not_delivered' };
}

/** Of the whole order -> { ok: true, delivered, value, firstAt, lastAt } or missing(...) with the value so far. */
function deliveryOfOrder(shipments, now) {
  if (!shipments.ok) return shipments;
  if (shipments.cutOff) return cutShort('shipments');
  const all = shipments.rows.map(s => deliveryOf(s, now));
  const delivered = all.filter(d => d.state === 'delivered');
  const value = { shipments: all.length, delivered: delivered.length };
  const unclear = all.find(d => d.state === 'unclear');
  if (unclear) return { ...unknown(unclear.reason, 'shipments'), value };
  if (delivered.length && delivered.length < all.length) return { ...unknown('partly_delivered', 'shipments'), value };
  const times = delivered.length && delivered.every(d => d.at !== null) ? delivered.map(d => d.at) : null;
  return { ok: true, delivered: delivered.length > 0, value, firstAt: times && Math.min(...times), lastAt: times && Math.max(...times) };
}

function partyFact(code, { stated, field, notGiven, order }) {
  if (order.known !== true) return unanswered(code, order.known);
  // the seller is also in the shipment record; the buyer is only in the transaction
  const fromShipment = field === 'sellerId' && order.tx.reason === 'no_transaction' && order.shipments.ok;
  const record = fromShipment ? order.shipments.rows.find(s => idOf(s.data[field])) ?? order.shipments.rows[0] : order.tx;
  if (record.ok === false) return unanswered(code, record);
  if (!stated) return unanswered(code, unknown(notGiven, 'returns'));
  const onRecord = idOf(record.data[field]);
  const say = (answer, reason = null) => fact(code, { answer, reason, source: record.table, rows: [record], reads: order.gaps });
  if (!onRecord) return say('unknown', 'not_on_record');
  if (differsInCase(onRecord, stated)) return say('unknown', 'differs_in_case');
  return say(onRecord === stated ? 'yes' : 'no');
}

/** What the rows of `transactions` say about the order after its approval; the rows can be the order itself or stand beside it. */
function contestOf({ payments }) {
  const rows = payments.filter(({ data }) => isDisputed(data) || isChargeback(data) || isRefundRow(data));
  const some = (test) => rows.some(r => test(r.data));
  return { rows, value: { disputed: some(isDisputed), chargedBack: some(isChargeback), refunded: some(isRefundRow) } };
}

function contestedFact(order) {
  const code = 'order_contested';
  const { known, tx, gaps, shipments } = order;
  if (known !== true) return unanswered(code, known);
  const { rows, value } = contestOf(order);
  if (rows.length) return fact(code, { answer: 'yes', source: 'transactions', rows, value, reads: gaps, alsoOn: tx.ok === false ? shipments.rows : [tx] });
  if (tx.ok === false) return unanswered(code, tx);
  return fact(code, { answer: 'no', source: 'transactions', rows: [tx], reads: gaps });
}

function amountFact(order) {
  const { tx, gaps } = order;
  const code = 'approved_amount';
  if (tx.ok === false) return unanswered(code, tx);
  const base = { source: 'transactions', rows: [tx], reads: gaps };
  const decision = decisionOf(tx.data);
  if (decision === 'refused') return fact(code, { ...base, answer: 'no' });
  const amount = amountOf(tx.data.amount);
  const contest = contestOf(order);
  if (contest.rows.length) return fact(code, { ...base, alsoOn: contest.rows, answer: 'unknown', reason: 'contested', value: amount ? { amount, currency: currencyOf(tx.data.currency) } : null });
  if (decision !== 'approved') return fact(code, { ...base, answer: 'unknown', reason: 'not_decided' });
  if (!amount) return fact(code, { ...base, answer: 'unknown', reason: amount === 0 ? 'amount_zero' : 'amount_unreadable' });
  return fact(code, { ...base, answer: 'yes', value: { amount, currency: currencyOf(tx.data.currency) } });
}

function shippedFact({ shipments, gaps }) {
  const code = 'shipped';
  if (!shipments.ok) return unanswered(code, shipments);
  const { rows, matchedBy } = shipments;
  const sent = rows.filter(s => SENT.has(wordOf(s.data.status))).length;
  const base = { source: 'shipments', rows, value: { shipments: rows.length, shipped: sent, matchedBy }, reads: gaps };
  if (sent) return fact(code, { ...base, answer: 'yes' });
  return rows.every(s => WAITING.has(wordOf(s.data.status))) ? fact(code, { ...base, answer: 'no' }) : fact(code, { ...base, answer: 'unknown', reason: 'status_unclear' });
}

function deliveredFact({ shipments, gaps }, delivery) {
  const code = 'delivered';
  if (!shipments.ok) return unanswered(code, shipments);
  const base = { source: 'shipments', rows: shipments.rows, value: delivery.value ?? null, reads: gaps };
  if (!delivery.ok) return fact(code, { ...base, answer: delivery.answer, reason: delivery.reason });
  return fact(code, delivery.delivered ? { ...base, answer: 'yes', value: { ...delivery.value, lastAt: isoOf(delivery.lastAt) } } : { ...base, answer: 'no' });
}

/** Whether return and delivery may be compared: only if the records themselves say that it is one order of this buyer. */
function comparable({ order, ofBuyer, ofSeller, delivery }) {
  if (order.known !== true) return order.known;
  // a contradiction between return and record weighs on a person, so it needs every read, and so does the agreement
  const gap = gapIn(order.gaps);
  if (gap) return gap;
  if (!order.shipments.ok) return order.shipments;
  if (ofBuyer.answer === 'no') return unknown('order_of_another_buyer', 'transactions');
  if (ofSeller.answer === 'no') return unknown('order_of_another_seller', 'transactions');
  if (ofBuyer.answer !== 'yes') return unknown('buyer_of_order_unknown', 'transactions');
  if (!order.shipments.tied) return unknown('link_only_stated', 'shipments');
  return delivery;
}

/** The moment of the return beside the deliveries: before, after, or why neither can be said. */
function momentOf(ret, { firstAt, lastAt }) {
  if (lastAt === null || ret.at === null) return 'date_unreadable';
  if (ret.at < firstAt) return 'before';
  return ret.at >= lastAt ? 'after' : 'between_deliveries';
}

function afterDeliveryFact(ret, order, compared) {
  const code = 'returned_after_delivery';
  if (!compared.ok) return unanswered(code, compared);
  const base = { source: 'shipments', rows: order.shipments.rows, alsoOn: [order.tx, ret] };
  if (!compared.delivered) return fact(code, { ...base, answer: 'unknown', reason: 'not_delivered' });
  const moment = momentOf(ret, compared);
  if (moment === 'after') return fact(code, { ...base, answer: 'yes', value: { days: daysBetween(compared.lastAt, ret.at) } });
  if (moment === 'before') return fact(code, { ...base, answer: 'no', value: { days: daysBetween(compared.firstAt, ret.at) } });
  return fact(code, { ...base, answer: 'unknown', reason: moment });
}

function claimFact(ret, order, compared, now) {
  const code = 'claim_agrees_with_record';
  if (ret.reason !== 'not_received' && ret.reason !== 'late') return unanswered(code, unknown('claim_not_checkable', 'returns'));
  if (!compared.ok) return unanswered(code, compared);
  const { rows } = order.shipments;
  const say = (answer, reason = null) => fact(code, { answer, reason, source: 'shipments', rows, alsoOn: [order.tx, ret], value: { claim: ret.reason } });
  if (ret.reason === 'not_received') {
    if (!compared.delivered) return say('yes');
    const moment = momentOf(ret, compared);
    if (moment === 'before') return say('yes');   // when it was made, the claim was right
    return moment === 'after' ? say('no') : say('unknown', moment);
  }
  if (!compared.delivered) return say('unknown', 'not_delivered');
  const pairs = rows.map(({ data }) => [pastTimeOf(data.actualDelivery, now), timeOf(data.estimatedDelivery)]);
  if (pairs.some(([at, promised]) => at !== null && promised !== null && at > promised)) return say('yes');
  return pairs.every(([at, promised]) => at !== null && promised !== null) ? say('no') : say('unknown', 'date_unreadable');
}

/** Returns are found under every number of the order, because one may name the order and another its transaction. */
async function otherRefundFact(ret, order, { read }) {
  const code = 'other_refund_on_order';
  if (['order_not_stated', 'several_orders', 'numbers_do_not_match', 'not_a_purchase', 'too_many_records', 'several_buyers', 'differs_in_case'].includes(order.known.reason)) return unanswered(code, order.known);
  const { transactionId, numbers } = order;
  const lists = await Promise.all([read('returnsOfOrder', numbers), read('returnsOfTransaction', numbers)]);
  const isOwn = (r) => ret.ids.has(r.id);
  const reads = [...order.gaps, ...lists.map(l => ({ ...l, otherSpelling: l.otherSpelling?.filter(r => !isOwn(r)) }))];
  const seller = (order.tx.ok === false ? null : idOf(order.tx.data.sellerId)) ?? ret.sellerId;
  const all = [...new Map(lists.flatMap(l => l.rows).map(r => [r.id, r])).values()];
  const inState = (rows, ...states) => rows.filter(r => states.includes(stateOf(r.data)));
  const ofOrder = all.filter(({ data }) => {
    const [named, number] = [idOf(data.transactionId), idOf(data.orderId)];
    if (named && named === transactionId) return true;
    if (named && !numbers.includes(named)) return false;
    return number === transactionId || (seller !== null && idOf(data.sellerId) === seller);
  });
  // only the key of the table tells which row is this return; an id in the text of a row is somebody's statement
  const others = ofOrder.filter(r => !isOwn(r));
  const [refunded, granted, open] = ['refunded', 'granted', 'open'].map(state => inState(others, state));
  const own = inState(ofOrder.filter(isOwn), 'refunded', 'granted');
  const unclear = inState(all.filter(r => !ofOrder.includes(r)), 'refunded', 'granted');
  const count = { refunds: refunded.length, approvedOrReceived: granted.length, open: open.length };
  const base = { source: 'returns', reads, alsoOn: order.tx.ok === false ? order.shipments.rows : [order.tx] };
  if (refunded.length && ret.ids.size) {
    const orderCurrency = order.tx.ok === false ? null : order.tx.data.currency;
    const { amounts, withoutAmount } = sumMoney(refunded.map(({ data }) => ({ amount: refundOf(data), currency: data.currency ?? orderCurrency })));
    return fact(code, { ...base, answer: 'yes', rows: refunded, value: { ...count, requested: amounts, withoutAmount } });
  }
  if (!ret.ids.size && (refunded.length || granted.length)) return fact(code, { ...base, answer: 'unknown', reason: 'return_id_missing', rows: [...refunded, ...granted] });
  if (own.length && (ret.ids.size > 1 || own.some(r => r.data.createdAt !== ret.createdAt))) return fact(code, { ...base, answer: 'unknown', reason: 'return_ids_differ', rows: own });
  if (granted.length) return fact(code, { ...base, answer: 'unknown', reason: 'granted_not_refunded', rows: granted, value: count });
  if (unclear.length) return fact(code, { ...base, answer: 'unknown', reason: 'refund_of_unclear_order', rows: unclear });
  return order.known === true ? fact(code, { ...base, answer: 'no', value: count }) : unanswered(code, gapIn(reads) ?? order.known);
}

function statedOf(row, reason) {
  const stated = [{ code: 'reason', value: reason }];
  for (const code of ['purchaseAmount', 'refundAmount']) if (amountOf(row[code]) !== null) stated.push({ code, value: row[code] });
  // the returns service keeps them under `claims`, where false also stands for "not said"; older rows have them beside the other fields
  for (const code of STATED_FLAGS) if (row[code] === true || row.claims?.[code] === true) stated.push({ code, value: true });
  return stated;
}

/** returnRow: a row of `returns`, or its data. deps: { db: db_ops, now, isPostgres, timeoutMs }. Never throws for a bad row. */
export async function returnFacts(returnRow, { now = Date.now, ...deps }) {
  const at = now();
  const isObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
  const row = isObject(returnRow) ? (isObject(returnRow.data) ? returnRow.data : returnRow) : {};
  const ret = {
    ids: new Set([row.returnId, row.return_id, isObject(returnRow) ? returnRow.return_id : null].map(idOf).filter(Boolean)),
    orderId: idOf(row.orderId), transactionId: idOf(row.transactionId), buyerId: idOf(row.buyerId), sellerId: idOf(row.sellerId),
    reason: reasonOf(row.reason), createdAt: row.createdAt, at: pastTimeOf(row.createdAt, at), simulated: row.simulated === true,
  };
  const sources = createSources({ ...deps, now: () => at });
  const order = await findOrder(ret, sources);
  const ofBuyer = partyFact('order_of_buyer', { stated: ret.buyerId, field: 'buyerId', notGiven: 'buyer_not_given', order });
  const ofSeller = partyFact('order_of_seller', { stated: ret.sellerId, field: 'sellerId', notGiven: 'seller_not_given', order });
  const delivery = deliveryOfOrder(order.shipments, at);
  const compared = comparable({ order, ofBuyer, ofSeller, delivery });
  const record = order.tx.ok === false ? order.shipments.rows : [order.tx];
  return {
    readAt: isoOf(at),
    facts: [
      order.known === true ? fact('order_known', { answer: 'yes', source: record[0].table, rows: record, reads: order.gaps }) : unanswered('order_known', order.known),
      ofBuyer, ofSeller, amountFact(order), contestedFact(order), shippedFact(order), deliveredFact(order, delivery), unanswered('weight_as_declared', unknown('no_real_source', 'shipments')),
      afterDeliveryFact(ret, order, compared), claimFact(ret, order, compared, at), await otherRefundFact(ret, order, sources),
      ...['return_parcel_weight', 'return_inspected', 'return_photos'].map(code => unanswered(code, unknown('not_recorded', 'returns'))),
    ],
    stated: statedOf(row, ret.reason),
  };
}
