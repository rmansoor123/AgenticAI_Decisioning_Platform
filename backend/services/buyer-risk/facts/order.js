// backend/services/buyer-risk/facts/order.js — which order a return is about. An order has several numbers (transaction id, order id, those
// of its shipments and of later rows about it); records count under every one of them, as in agents/specialized/return-order.js (B1). An order
// number is no unique key, so records that belong to more than one approved transaction or seller give no order at all: none is picked.
import { decisionOf, differsInCase, idOf, isOrder } from './read.js';
import { cutShort, missing } from './sources.js';

/** Order number -> shipment -> transaction -> rows about it -> nothing new are four rounds; one is spare. */
const MAX_ROUNDS = 5;
const SEARCHES = ['transactions', 'transactionsOfOrder', 'transactionsAbout', 'shipmentsOfOrder', 'shipmentsOfTransaction'];
const unknown = (reason, source) => missing('unknown', reason, source);
const distinct = (rows, field) => new Set(rows.map(r => idOf(r.data[field])).filter(Boolean));
const numbersOf = ({ table, id, data }) => [table === 'transactions' ? id : null, data.transactionId, data.orderId, data.originalTransactionId].map(idOf).filter(Boolean);

/** Reads every record under every number, also under those found on the way -> { numbers, rows, failed, cutOff: names of tables,
 *  otherSpelling: a record under another spelling exists, ended: no number is left to ask for }. */
async function collect(stated, read) {
  const [numbers, asked, rows, failed, cutOff] = [new Set(stated), new Set(), new Map(), new Map(), new Set()];
  const unasked = () => [...numbers].filter(n => !asked.has(n));
  let otherSpelling = false;
  for (let round = 0; round < MAX_ROUNDS && unasked().length; round++) {
    const fresh = unasked();
    fresh.forEach(n => asked.add(n));
    // a source that failed once is not asked again, so the time stays short
    const names = SEARCHES.filter(name => !failed.has(name));
    const answers = await Promise.all(names.map(name => read(name, fresh)));
    answers.forEach((answer, i) => {
      if (!answer.ok) failed.set(names[i], answer);
      if (answer.cutOff) cutOff.add(answer.source);
      if (answer.otherSpelling?.length) otherSpelling = true;
      for (const row of answer.rows) {
        rows.set(`${row.table} ${row.id}`, row);
        numbersOf(row).forEach(n => numbers.add(n));
      }
    });
  }
  return { numbers, rows: [...rows.values()], failed: [...failed.values()], cutOff, otherSpelling, ended: !unasked().length };
}

/** The numbers that the records themselves tie to this one, without the word of the return, and the records that do it. */
function tiedTo(number, rows) {
  const numbers = new Set([number]);
  const found = new Set();
  for (let before = -1; before < found.size;) {
    before = found.size;
    for (const row of rows) {
      const own = numbersOf(row);
      if (!found.has(row) && own.some(n => numbers.has(n))) { found.add(row); own.forEach(n => numbers.add(n)); }
    }
  }
  return { numbers, rows: [...found] };
}

const ofTable = (rows, table) => rows.filter(r => r.table === table);
const ordersIn = (rows) => ofTable(rows, 'transactions').filter(r => isOrder(r.data));

/** The return names an order and a transaction, and by the records one of them belongs to something else: the table that shows it, or null. */
function contradicts(orderId, transactionId, rows) {
  const [order, transaction] = [tiedTo(orderId, rows), tiedTo(transactionId, rows)];
  if (order.numbers.has(transactionId)) return null;
  const ids = new Set([transactionId, ...ofTable(transaction.rows, 'transactions').map(r => r.id)]);
  const shows = [...ordersIn(order.rows), ...ofTable(order.rows, 'shipments').filter(r => idOf(r.data.transactionId)), ...transaction.rows.filter(r => { const n = idOf(r.data.orderId); return n && !ids.has(n); })];
  return shows[0]?.table ?? null;
}

/** The one transaction of the order: null when there is none, undefined when nobody can tell which. A refused attempt beside it does not count. */
function pickOrder(orders, stated) {
  if (orders.length < 2) return orders[0] ?? null;
  const taken = orders.filter(r => ['approved', 'contested'].includes(decisionOf(r.data)));
  return taken.length === 1 && !orders.some(r => r !== taken[0] && stated.includes(r.id)) ? taken[0] : undefined;
}

/** -> { known: true | missing(...), transactionId, numbers, tx: row | missing(...), payments, shipments: { ok, rows, cutOff, tied } | missing(...), gaps }
 *  numbers: every number that a return of this order may carry; payments: all rows of `transactions` about it;
 *  tied: every shipment has a number that the transaction itself has; gaps: the reads that failed or were cut off although the order is
 *  known: one of them could have shown a contradiction or one more number. */
export async function findOrder({ orderId, transactionId }, { read }) {
  const stated = [...new Set([orderId, transactionId].filter(Boolean))];
  const all = (why) => ({ known: why, transactionId, numbers: stated, tx: why, payments: [], shipments: why, gaps: [] });
  if (!stated.length) return all(unknown('order_not_stated', 'returns'));

  const { numbers, rows, failed, cutOff, otherSpelling, ended } = await collect(stated, read);
  if (!ended) return all(unknown('too_many_records', 'transactions'));
  if (otherSpelling) return all(unknown('differs_in_case', 'transactions'));
  const lost = () => ({ ...all(failed[0]), numbers: [...numbers], gaps: failed });
  if (!rows.length) return failed.length ? lost() : all(unknown('no_record', 'transactions'));
  const against = stated.length === 2 ? contradicts(orderId, transactionId, rows) : null;
  if (against) return all(unknown('numbers_do_not_match', against));

  const [payments, shipments] = [ofTable(rows, 'transactions'), ofTable(rows, 'shipments')];
  const tx = pickOrder(ordersIn(rows), stated);
  const named = distinct(shipments, 'transactionId');
  if (tx === undefined || distinct(rows, 'sellerId').size > 1 || new Set([...named, ...(tx ? [tx.id] : [])]).size > 1) return all(unknown('several_orders', 'transactions'));
  if (!tx && payments.some(p => !shipments.length || named.has(p.id) || stated.includes(p.id))) return failed.length ? lost() : all(unknown('not_a_purchase', 'transactions'));

  const buyers = [...distinct(rows, 'buyerId')];
  if (buyers.length > 1) return all(unknown(buyers.every(b => b === buyers[0] || differsInCase(b, buyers[0])) ? 'differs_in_case' : 'several_buyers', 'transactions'));

  const failedIn = (table) => failed.find(f => f.source === table);
  if (!tx && failedIn('shipments')) return lost();   // no complete list and no transaction: nothing to rest on
  const own = tx ? numbersOf(tx) : [];
  return {
    known: true,
    transactionId: tx?.id ?? [...named][0] ?? transactionId,
    numbers: [...numbers],
    tx: tx ?? failedIn('transactions') ?? unknown('no_transaction', 'transactions'),
    payments,
    gaps: [...failed, ...[...cutOff].map(cutShort)],
    shipments: failedIn('shipments') ?? (shipments.length
      ? { ok: true, rows: shipments, cutOff: cutOff.has('shipments'), matchedBy: shipments.every(s => idOf(s.data.transactionId)) ? 'transaction_id' : 'order_id', tied: shipments.every(s => numbersOf(s).some(n => own.includes(n))) }
      : unknown('no_shipment', 'shipments')),
  };
}
