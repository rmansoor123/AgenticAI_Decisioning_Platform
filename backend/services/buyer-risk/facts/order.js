// backend/services/buyer-risk/facts/order.js — which order a return is about. The number of an order is no unique key (shipments hold it,
// transactions do not), so records under one number that belong to more than one transaction or seller give no order at all: none is picked.
import { idOf, isPurchase } from './read.js';
import { missing } from './sources.js';

const NOTHING = { ok: true, rows: [], cutOff: false };
const unknown = (reason, source) => missing('unknown', reason, source);
const distinct = (rows, field) => new Set(rows.map(r => idOf(r.data[field])).filter(Boolean));

/** -> { known: true | missing(...), transactionId, tx: row | missing(...), shipments: { ok, rows, cutOff } | missing(...) } */
export async function findOrder({ orderId, transactionId }, { read }) {
  const all = (why) => ({ known: why, transactionId: null, tx: why, shipments: why });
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
  // the return names two numbers, and the shipments of the transaction are of another order than it says
  const apart = Boolean(transactionId && orderId && orderId !== transactionId && numbers.size && !numbers.has(orderId));
  if (apart || transactions.size > 1 || distinct([...shipments, ...tx.rows], 'sellerId').size > 1) return all(unknown('several_orders', 'shipments'));
  const failed = [tx, byOrder, byTx].find(r => !r.ok);
  if (!shipments.length && !tx.rows.length) return all(failed ?? unknown('no_record', 'transactions'));
  if (tx.rows.length && !isPurchase(tx.rows[0].data)) return all(unknown('not_a_purchase', 'transactions'));

  const failedShipments = [byOrder, byTx].find(r => !r.ok);
  return {
    known: true,
    transactionId: id,
    tx: tx.rows[0] ?? (tx.ok ? unknown('no_transaction', 'transactions') : tx),
    shipments: failedShipments ?? (shipments.length
      ? { ok: true, rows: shipments, cutOff: byOrder.cutOff || byTx.cutOff, matchedBy: shipments.every(s => idOf(s.data.transactionId)) ? 'transaction_id' : 'order_id' }
      : unknown('no_shipment', 'shipments')),
  };
}
