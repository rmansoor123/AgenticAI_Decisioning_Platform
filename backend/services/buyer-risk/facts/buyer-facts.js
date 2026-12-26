// backend/services/buyer-risk/facts/buyer-facts.js — what the records say about one buyer. No decision and no score. Orders, returns and
// Payments are three sources that are never added up: the buyers of Payments are simulated and are not those of the returns.
import { REASON_CATEGORIES } from '../../../agents/core/payment-risk/disputes.js';
import { fact, unanswered } from './fact.js';
import { countBy, daysBetween, decisionOf, idOf, isoOf, isPurchase, isRefunded, reasonOf, refundOf, sumMoney, timeOf } from './read.js';
import { createSources, missing } from './sources.js';

export const BUYER_FACT_CODES = Object.freeze(['known_since', 'account_created', 'orders', 'orders_with_seller', 'returns', 'return_rate', 'refunds', 'disputes', 'losses']);
const OUTCOMES = ['won', 'lost', 'accepted'];
const LOSS_SOURCES = ['chargeback_lost', 'chargeback_accepted', 'write_off', 'refund'];

const unknown = (reason, source, cutOff = false) => ({ ...missing('unknown', reason, source), cutOff });
const share = (part, all) => Math.round(part / all * 1000) / 1000;
const known = (list, word, otherwise) => (list.includes(word) ? word : otherwise);

function knownSinceFact(txs, now) {
  const code = 'known_since';
  if (!txs.ok) return unanswered(code, txs);
  const base = { source: 'transactions', rows: txs.rows, cutOff: txs.cutOff };
  if (!txs.rows.length) return unanswered(code, unknown('no_record', 'transactions'));
  const times = txs.rows.map(r => r.at).filter(t => t !== null);
  if (!times.length) return fact(code, { ...base, answer: 'unknown', reason: 'date_unreadable' });
  const at = Math.min(...times);
  return fact(code, { ...base, answer: 'yes', value: { at: isoOf(at), days: daysBetween(at, now) } });
}

function accountCreatedFact(checkouts, now) {
  const code = 'account_created';
  if (!checkouts.ok) return unanswered(code, checkouts);
  if (!checkouts.rows.length) return unanswered(code, unknown('no_record', 'pay_checkouts'));
  // an account that is younger than its own checkout is not read
  const dated = checkouts.rows.map(r => ({ row: r, at: timeOf(r.data.accountCreatedAt) })).filter(({ row, at }) => at !== null && at <= (row.at ?? now));
  const base = { source: 'pay_checkouts', rows: dated.map(d => d.row), cutOff: checkouts.cutOff };
  const times = new Set(dated.map(d => d.at));
  if (!times.size) return fact(code, { ...base, rows: checkouts.rows, answer: 'unknown', reason: 'date_unreadable' });
  if (times.size > 1) return fact(code, { ...base, answer: 'unknown', reason: 'records_disagree' });
  const [at] = times;
  return fact(code, { ...base, answer: 'yes', value: { at: isoOf(at), days: daysBetween(at, now) } });
}

function ordersOf(txs) {
  if (!txs.ok) return txs;
  const purchases = txs.rows.filter(r => isPurchase(r.data));
  return { ok: true, cutOff: txs.cutOff, purchases, approved: purchases.filter(r => decisionOf(r.data) === 'approved') };
}

function ordersFact(orders) {
  const code = 'orders';
  if (!orders.ok) return unanswered(code, orders);
  const { purchases, approved, cutOff } = orders;
  if (!purchases.length) return unanswered(code, unknown(cutOff ? 'cut_off' : 'no_record', 'transactions', cutOff));
  const refused = purchases.filter(r => decisionOf(r.data) === 'refused').length;
  const undecided = purchases.length - approved.length - refused;
  const base = { source: 'transactions', rows: purchases, cutOff, value: { orders: approved.length, refused, undecided, ...sumMoney(approved.map(r => r.data)) } };
  if (approved.length) return fact(code, { ...base, answer: 'yes' });
  if (undecided || cutOff) return fact(code, { ...base, answer: 'unknown', reason: undecided ? 'not_decided' : 'cut_off' });
  return fact(code, { ...base, answer: 'no' });
}

function withSellerFact(orders, sellerId) {
  const code = 'orders_with_seller';
  if (!sellerId) return unanswered(code, unknown('seller_not_given', 'transactions'));
  if (!orders.ok) return unanswered(code, orders);
  const own = orders.approved.filter(r => idOf(r.data.sellerId) === sellerId);
  if (own.length) return fact(code, { answer: 'yes', source: 'transactions', rows: own, cutOff: orders.cutOff, value: { orders: own.length } });
  if (orders.cutOff) return unanswered(code, unknown('cut_off', 'transactions', true));
  if (!orders.purchases.length) return unanswered(code, unknown('no_record', 'transactions'));
  return fact(code, { answer: 'no', source: 'transactions', rows: orders.purchases, value: { orders: 0 } });
}

/** The approved order of a return, if the return names one of the orders read; its number may be the transaction id. */
const orderOfReturn = (ret, byId) => byId.get(idOf(ret.transactionId) ?? idOf(ret.orderId));

/** "None" can be said only beside orders that were read; without them the buyer is just not known here. */
function noneBeside(code, orders, source) {
  if (!orders.ok) return unanswered(code, orders);
  if (!orders.approved.length) return unanswered(code, unknown('no_record', source));
  return fact(code, { answer: 'no', source, value: { orders: orders.approved.length } });
}

function returnsFact(returns, orders) {
  const code = 'returns';
  if (!returns.ok) return unanswered(code, returns);
  if (!returns.rows.length) return noneBeside(code, orders, 'returns');
  const value = { returns: returns.rows.length, byReason: countBy(returns.rows, r => reasonOf(r.data.reason)), orders: orders.ok ? orders.approved.length : null };
  return fact(code, { answer: 'yes', source: 'returns', rows: returns.rows, cutOff: returns.cutOff || (orders.ok && orders.cutOff), value });
}

function refundsFact(returns, orders, byId) {
  const code = 'refunds';
  if (!returns.ok) return unanswered(code, returns);
  const rows = returns.rows.filter(r => isRefunded(r.data));
  if (!rows.length && returns.cutOff) return unanswered(code, unknown('cut_off', 'returns', true));
  if (!rows.length) return returns.rows.length ? fact(code, { answer: 'no', source: 'returns', rows: returns.rows }) : noneBeside(code, orders, 'returns');
  // rows of `returns` have no currency of their own; it is that of the order
  const money = sumMoney(rows.map(({ data }) => ({ amount: refundOf(data), currency: data.currency ?? orderOfReturn(data, byId)?.data.currency })));
  return fact(code, { answer: 'yes', source: 'returns', rows, cutOff: returns.cutOff || (orders.ok && orders.cutOff), value: { refunds: rows.length, ...money, orders: orders.ok ? orders.approved.length : null } });
}

function rateFact(returns, orders, byId) {
  const code = 'return_rate';
  const failed = [orders, returns].find(s => !s.ok);
  if (failed) return unanswered(code, failed);
  if (orders.cutOff || returns.cutOff) return unanswered(code, unknown('cut_off', orders.cutOff ? 'transactions' : 'returns', true));
  if (!orders.approved.length) return unanswered(code, unknown('no_purchases', 'transactions'));
  const linked = returns.rows.map(r => ({ order: orderOfReturn(r.data, byId), notReceived: reasonOf(r.data.reason) === 'not_received' }));
  if (linked.some(l => !l.order)) return unanswered(code, unknown('orders_of_returns_unknown', 'returns'));
  const distinct = (list) => new Set(list.map(l => l.order.id)).size;
  const all = orders.approved.length;
  const [returnedOrders, notReceivedOrders] = [distinct(linked.filter(l => !l.notReceived)), distinct(linked.filter(l => l.notReceived))];
  return fact(code, { answer: 'yes', source: 'transactions', rows: [...orders.approved, ...returns.rows], value: { orders: all, returnedOrders, rate: share(returnedOrders, all), notReceivedOrders, notReceivedRate: share(notReceivedOrders, all) } });
}

/** What disputes and losses have in common: they hang on the checkouts of the buyer. */
function onCheckouts(code, checkouts, list, { count, reasonIfNone }) {
  if (!checkouts.ok) return unanswered(code, checkouts);
  if (!checkouts.rows.length) return unanswered(code, unknown('no_record', 'pay_checkouts'));
  if (!list.ok) return unanswered(code, list);
  const cutOff = checkouts.cutOff || list.cutOff;
  const { rows, value } = count(list.rows);
  const base = { source: list.source, cutOff, value: { ...value, checkouts: checkouts.rows.length } };
  if (rows.length) return fact(code, { ...base, answer: 'yes', rows });
  if (cutOff) return fact(code, { ...base, answer: 'unknown', reason: 'cut_off', rows: checkouts.rows });
  const reason = reasonIfNone(value);
  return fact(code, { ...base, answer: reason ? 'unknown' : 'no', reason, rows: checkouts.rows });
}

const disputesFact = (checkouts, disputes) => onCheckouts('disputes', checkouts, disputes, {
  reasonIfNone: () => null,
  count: (all) => {
    const rows = all.filter(r => !r.data.refused);   // not accepted as a dispute by Payments
    const value = {
      disputes: rows.length, byReason: countBy(rows, r => known(REASON_CATEGORIES, r.data.reasonCategory, 'other')), byOutcome: countBy(rows, r => known(OUTCOMES, r.data.state, 'open')),
      lostWithoutAnswer: rows.filter(r => r.data.state === 'lost' && r.data.outcome?.decidedBy === 'deadline_missed').length,
    };
    return { rows, value };
  },
});

const lossesFact = (checkouts, losses) => onCheckouts('losses', checkouts, losses, {
  reasonIfNone: ({ notPosted }) => (notPosted ? 'not_posted' : null),
  count: (all) => {
    const rows = all.filter(r => r.data.posting?.status === 'posted');   // as in payments/disputes/loss-summary.js
    const value = {
      losses: rows.length, ...sumMoney(rows.map(r => ({ amount: r.data.amountUsd, currency: 'USD' }))), bySource: countBy(rows, r => known(LOSS_SOURCES, r.data.source, 'other')),
      byReason: countBy(rows, r => (r.data.attribution?.reasonCategory ? known(REASON_CATEGORIES, r.data.attribution.reasonCategory, 'other') : 'none')), notPosted: all.length - rows.length,
    };
    return { rows, value };
  },
});

/** deps: { db: db_ops, now, isPostgres, timeoutMs }. */
export async function buyerFacts({ buyerId, sellerId } = {}, { now = Date.now, ...deps }) {
  const at = now();
  const buyer = idOf(buyerId);
  if (!buyer) return { readAt: isoOf(at), facts: BUYER_FACT_CODES.map(code => unanswered(code, unknown('buyer_not_given', null))), stated: [] };
  const { read } = createSources({ ...deps, now: () => at });
  const [txs, returns, [checkouts, disputes, losses]] = await Promise.all([
    read('transactionsOfBuyer', buyer), read('returnsOfBuyer', buyer),
    read('checkoutsOfBuyer', buyer).then(async (found) => {
      const ids = found.rows.map(r => r.id);
      return [found, ...await Promise.all([read('disputesOfCheckouts', ids), read('lossesOfCheckouts', ids)])];
    }),
  ]);
  const orders = ordersOf(txs);
  const byId = new Map((orders.approved ?? []).map(r => [r.id, r]));
  return {
    readAt: isoOf(at),
    facts: [
      knownSinceFact(txs, at), accountCreatedFact(checkouts, at), ordersFact(orders), withSellerFact(orders, idOf(sellerId)),
      returnsFact(returns, orders), rateFact(returns, orders, byId), refundsFact(returns, orders, byId), disputesFact(checkouts, disputes), lossesFact(checkouts, losses),
    ],
    stated: [],
  };
}
