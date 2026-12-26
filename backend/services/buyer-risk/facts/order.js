// backend/services/buyer-risk/facts/order.js — which order a return is about. The number of an order is no unique key (shipments hold it,
// transactions do not), so records under one number that belong to more than one transaction or seller give no order at all: none is picked.
import { idOf, isPurchase } from './read.js';
import { missing } from './sources.js';

const NOTHING = { ok: true, rows: [], cutOff: false };
const unknown = (reason, source) => missing('unknown', reason, source);
const distinct = (rows, field) => new Set(rows.map(r => idOf(r.data[field])).filter(Boolean));

/** -> { known: true | missing(...), transactionId, numbers, tx: row | missing(...), shipments: { ok, rows, cutOff } | missing(...), unread }
 *  numbers: every number that a return of this order may carry; unread: the source that failed although the order is known, so that a
 *  contradiction in it was not seen. */
export async function findOrder({ orderId, transactionId }, { read }) {
  const stated = [orderId, transactionId].filter(Boolean);
  const all = (why) => ({ known: why, transactionId, numbers: stated, tx: why, shipments: why, unread: null });
  const first = transactionId ?? orderId;   // some callers give the transaction id as the number of the order
  if (!first) return all(unknown('order_not_stated', 'returns'));

  let id = first;
  let [tx, byOrder, byTx] = await Promise.all([read('transaction', first), orderId ? read('shipmentsOfOrder', orderId) : NOTHING, read('shipmentsOfTransaction', first)]);
  const named = distinct(byOrder.rows, 'transactionId');
  if (!transactionId && !tx.rows.length) {
    id = named.size === 1 ? [...named][0] : null;
    if (id) [tx, byTx] = await Promise.all([read('transaction', id), read('shipmentsOfTransaction', id)]);
  }

  const shipments = [...new Map([...byTx.rows, ...byOrder.rows].map(r => [r.id, r])).values()];
  const transactions = new Set([...named, ...(id ? [id] : [])]);
  const numbers = distinct(byTx.rows, 'orderId');
  if (transactionId && orderId && orderId !== transactionId && ((named.size === 1 && !named.has(transactionId)) || (numbers.size && !numbers.has(orderId)))) return all(unknown('numbers_do_not_match', 'shipments'));
  if (transactions.size > 1 || distinct([...shipments, ...tx.rows], 'sellerId').size > 1) return all(unknown('several_orders', 'shipments'));
  const failed = [tx, byOrder, byTx].find(r => !r.ok);
  if (!shipments.length && !tx.rows.length) return all(failed ?? unknown('no_record', 'transactions'));
  if (tx.rows.length && !isPurchase(tx.rows[0].data)) return all(unknown('not_a_purchase', 'transactions'));

  const failedShipments = [byOrder, byTx].find(r => !r.ok);
  return {
    known: true,
    transactionId: id,
    numbers: [...new Set([...stated, ...(id ? [id] : []), ...distinct(shipments, 'orderId')])],
    unread: failed ?? null,
    tx: tx.rows[0] ?? (tx.ok ? unknown('no_transaction', 'transactions') : tx),
    shipments: failedShipments ?? (shipments.length
      ? { ok: true, rows: shipments, cutOff: byOrder.cutOff || byTx.cutOff, matchedBy: shipments.every(s => idOf(s.data.transactionId)) ? 'transaction_id' : 'order_id' }
      : unknown('no_shipment', 'shipments')),
  };
}
