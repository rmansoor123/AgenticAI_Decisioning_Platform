// backend/services/buyer-risk/facts/return-facts.js — what the records say about one return. No decision and no score. What the buyer or
// the caller states is listed under `stated` and answers nothing; `riskFlags` of seeded rows are random and are not even listed.
import { fact, unanswered } from './fact.js';
import { findOrder } from './order.js';
import { amountOf, currencyOf, daysBetween, decisionOf, idOf, isoOf, isRefunded, pastTimeOf, reasonOf, refundOf, sumMoney, timeOf, wordOf } from './read.js';
import { createSources, missing } from './sources.js';

export const RETURN_FACT_CODES = Object.freeze([
  'order_known', 'order_of_buyer', 'order_of_seller', 'amount_paid', 'shipped', 'delivered', 'weight_as_declared', 'returned_after_delivery', 'claim_agrees_with_record',
  'other_refund_on_order', 'return_parcel_weight', 'return_inspected', 'return_photos',
]);
/** Declared and actual weight count as the same up to this share of the declared one. */
export const WEIGHT_TOLERANCE = 0.1;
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

/** Of the whole order -> { ok: true, delivered, value, lastAt } or missing(...) with the value so far. */
function deliveryOfOrder(shipments, now) {
  if (!shipments.ok) return shipments;
  if (shipments.cutOff) return { ...unknown('cut_off', 'shipments'), cutOff: true };
  const all = shipments.rows.map(s => deliveryOf(s, now));
  const delivered = all.filter(d => d.state === 'delivered');
  const value = { shipments: all.length, delivered: delivered.length };
  const unclear = all.find(d => d.state === 'unclear');
  if (unclear) return { ...unknown(unclear.reason, 'shipments'), value };
  if (delivered.length && delivered.length < all.length) return { ...unknown('partly_delivered', 'shipments'), value };
  const lastAt = delivered.length && delivered.every(d => d.at !== null) ? Math.max(...delivered.map(d => d.at)) : null;
  return { ok: true, delivered: delivered.length > 0, value, lastAt };
}

function partyFact(code, { stated, field, notGiven, order }) {
  if (order.known !== true) return unanswered(code, order.known);
  // the seller is also in the shipment record; the buyer is only in the transaction
  const fromShipment = field === 'sellerId' && order.tx.reason === 'no_transaction' && order.shipments.ok;
  const record = fromShipment ? order.shipments.rows.find(s => idOf(s.data[field])) ?? order.shipments.rows[0] : order.tx;
  if (record.ok === false) return unanswered(code, record);
  if (!stated) return unanswered(code, unknown(notGiven, 'returns'));
  const onRecord = idOf(record.data[field]);
  if (!onRecord) return fact(code, { answer: 'unknown', reason: 'not_on_record', source: record.table, rows: [record] });
  return fact(code, { answer: onRecord === stated ? 'yes' : 'no', source: record.table, rows: [record] });
}

function amountFact({ known, tx }) {
  const code = 'amount_paid';
  if (known !== true) return unanswered(code, known);
  if (tx.ok === false) return unanswered(code, tx);
  const base = { source: 'transactions', rows: [tx] };
  const decision = decisionOf(tx.data);
  if (decision === 'refused') return fact(code, { ...base, answer: 'no' });
  if (decision !== 'approved') return fact(code, { ...base, answer: 'unknown', reason: 'not_decided' });
  const amount = amountOf(tx.data.amount);
  if (!amount) return fact(code, { ...base, answer: 'unknown', reason: 'amount_unreadable' });
  return fact(code, { ...base, answer: 'yes', value: { amount, currency: currencyOf(tx.data.currency) } });
}

function shippedFact(shipments) {
  const code = 'shipped';
  if (!shipments.ok) return unanswered(code, shipments);
  const { rows, cutOff, matchedBy } = shipments;
  const sent = rows.filter(s => SENT.has(wordOf(s.data.status))).length;
  const base = { source: 'shipments', rows, cutOff, value: { shipments: rows.length, shipped: sent, matchedBy } };
  if (sent) return fact(code, { ...base, answer: 'yes' });
  if (cutOff) return fact(code, { ...base, answer: 'unknown', reason: 'cut_off' });
  return rows.every(s => WAITING.has(wordOf(s.data.status))) ? fact(code, { ...base, answer: 'no' }) : fact(code, { ...base, answer: 'unknown', reason: 'status_unclear' });
}

function deliveredFact(shipments, delivery) {
  const code = 'delivered';
  if (!shipments.ok) return unanswered(code, shipments);
  const base = { source: 'shipments', rows: shipments.rows, cutOff: shipments.cutOff, value: delivery.value ?? null };
  if (!delivery.ok) return fact(code, { ...base, answer: 'unknown', reason: delivery.reason });
  return fact(code, delivery.delivered ? { ...base, answer: 'yes', value: { ...delivery.value, lastAt: isoOf(delivery.lastAt) } } : { ...base, answer: 'no' });
}

function weightFact(shipments) {
  const code = 'weight_as_declared';
  if (!shipments.ok) return unanswered(code, shipments);
  const { rows, cutOff } = shipments;
  const parcels = rows.map(({ data }) => ({ declared: amountOf(data.declaredWeight) || null, actual: amountOf(data.actualWeight) || null }));
  const base = { source: 'shipments', rows, cutOff, value: { parcels } };
  const weighed = parcels.filter(p => p.declared && p.actual);
  // the small addition keeps 2 against 2.2 inside the tolerance in spite of binary fractions
  if (weighed.some(p => Math.abs(p.actual - p.declared) > p.declared * WEIGHT_TOLERANCE + 1e-9)) return fact(code, { ...base, answer: 'no' });
  if (cutOff) return fact(code, { ...base, answer: 'unknown', reason: 'cut_off' });
  return weighed.length === parcels.length ? fact(code, { ...base, answer: 'yes' }) : fact(code, { ...base, answer: 'unknown', reason: 'weight_unreadable' });
}

/** Whether return and delivery may be compared: only if the records themselves say that it is one order of this buyer. */
function comparable({ order, ofBuyer, ofSeller, delivery }) {
  if (order.known !== true) return order.known;
  if (order.tx.ok === false && order.tx.answer === 'unavailable') return order.tx;
  if (!order.shipments.ok) return order.shipments;
  if (ofBuyer.answer === 'no') return unknown('order_of_another_buyer', 'transactions');
  if (ofSeller.answer === 'no') return unknown('order_of_another_seller', 'transactions');
  if (ofBuyer.answer !== 'yes') return unknown('buyer_of_order_unknown', 'transactions');
  if (order.shipments.matchedBy !== 'transaction_id') return unknown('link_only_stated', 'shipments');
  return delivery;
}

function afterDeliveryFact(ret, order, compared) {
  const code = 'returned_after_delivery';
  if (!compared.ok) return unanswered(code, compared);
  const base = { source: 'shipments', rows: order.shipments.rows };
  if (!compared.delivered) return fact(code, { ...base, answer: 'unknown', reason: 'no_record' });
  if (compared.lastAt === null || ret.at === null) return fact(code, { ...base, answer: 'unknown', reason: 'date_unreadable' });
  return fact(code, { ...base, answer: ret.at >= compared.lastAt ? 'yes' : 'no', value: { days: daysBetween(compared.lastAt, ret.at) } });
}

function claimFact(ret, order, compared) {
  const code = 'claim_agrees_with_record';
  if (ret.reason !== 'not_received' && ret.reason !== 'late') return unanswered(code, unknown('claim_not_checkable', 'returns'));
  if (!compared.ok) return unanswered(code, compared);
  const { rows } = order.shipments;
  const say = (answer, reason = null) => fact(code, { answer, reason, source: 'shipments', rows, value: { claim: ret.reason } });
  if (ret.reason === 'not_received') {
    if (!compared.delivered) return say('yes');
    if (compared.lastAt === null || ret.at === null) return say('unknown', 'date_unreadable');
    return say(ret.at < compared.lastAt ? 'yes' : 'no');   // made before the delivery, the claim was right
  }
  if (!compared.delivered) return say('unknown', 'no_record');
  const pairs = rows.map(({ data }) => [timeOf(data.actualDelivery), timeOf(data.estimatedDelivery)]);
  if (pairs.some(([at, promised]) => at !== null && promised !== null && at > promised)) return say('yes');
  return pairs.every(([at, promised]) => at !== null && promised !== null) && compared.lastAt !== null ? say('no') : say('unknown', 'date_unreadable');
}

async function otherRefundFact(ret, order, { read }) {
  const code = 'other_refund_on_order';
  const { reason } = order.known;
  if (['order_not_stated', 'several_orders', 'not_a_purchase'].includes(reason)) return unanswered(code, order.known);
  const transactionId = order.transactionId ?? ret.transactionId;
  const lists = await Promise.all([ret.orderId ? read('returnsOfOrder', ret.orderId) : null, transactionId ? read('returnsOfTransaction', transactionId) : null].filter(Boolean));
  const cutOff = lists.some(l => l.cutOff);
  const refunded = [...new Map(lists.flatMap(l => l.rows).map(r => [r.id, r])).values()].filter(r => isRefunded(r.data) && !ret.ids.has(r.id) && !ret.ids.has(r.data.returnId) && !ret.ids.has(r.data.return_id));
  const other = (a, b) => a && b && a !== b;
  const same = refunded.filter(({ data }) => (transactionId && idOf(data.transactionId) === transactionId)
    || (ret.sellerId && idOf(data.sellerId) === ret.sellerId && !other(idOf(data.transactionId), transactionId)));
  if (same.length && !ret.ids.size) return fact(code, { answer: 'unknown', reason: 'return_id_missing', source: 'returns', rows: same, cutOff });
  if (same.length) {
    const orderCurrency = order.tx.ok === false ? null : order.tx.data.currency;
    const money = sumMoney(same.map(({ data }) => ({ amount: refundOf(data), currency: data.currency ?? orderCurrency })));
    return fact(code, { answer: 'yes', source: 'returns', rows: same, cutOff, value: { refunds: same.length, ...money } });
  }
  const failed = lists.find(l => !l.ok);
  if (failed) return unanswered(code, failed);
  if (refunded.length) return fact(code, { answer: 'unknown', reason: 'several_orders', source: 'returns', rows: refunded, cutOff });
  if (cutOff) return unanswered(code, { ...unknown('cut_off', 'returns'), cutOff });
  return order.known === true ? fact(code, { answer: 'no', source: 'returns' }) : unanswered(code, order.known);
}

function statedOf(row, reason) {
  const stated = [{ code: 'reason', value: reason }];
  for (const code of ['purchaseAmount', 'refundAmount']) if (amountOf(row[code]) !== null) stated.push({ code, value: row[code] });
  for (const code of STATED_FLAGS) if (typeof row[code] === 'boolean') stated.push({ code, value: row[code] });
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
    reason: reasonOf(row.reason), at: pastTimeOf(row.createdAt, at),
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
      order.known === true ? fact('order_known', { answer: 'yes', source: record[0].table, rows: record }) : unanswered('order_known', order.known),
      ofBuyer, ofSeller, amountFact(order), shippedFact(order.shipments), deliveredFact(order.shipments, delivery), weightFact(order.shipments),
      afterDeliveryFact(ret, order, compared), claimFact(ret, order, compared), await otherRefundFact(ret, order, sources),
      ...['return_parcel_weight', 'return_inspected', 'return_photos'].map(code => unanswered(code, unknown('not_recorded', 'returns'))),
    ],
    stated: statedOf(row, ret.reason),
  };
}
