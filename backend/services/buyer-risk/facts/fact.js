// backend/services/buyer-risk/facts/fact.js — the form of a fact, and its words. A text says what the record says and no more.
//   answer   yes | no | unknown (no record says so) | unavailable (a source failed). The last two never mean "none" and never "good".
//   rows     how many rows it rests on; since: the oldest of them; undated: how many have no readable date
//   cutOff   there are more rows than were read (the newest are read)
//   simulated  at least one row comes from a simulator
import { isoOf } from './read.js';

const CARRIER = 'A delivery on record does not prove that the buyer has it.';
const PARTY = 'the buyer or the caller';
const TEXTS = {
  order_known: { yes: 'There is a record of this order.' },
  order_of_buyer: { yes: 'The transaction names the buyer of the return.', no: 'The transaction names another buyer than the return. The facts about payment, shipment and delivery are about that order.' },
  order_of_seller: { yes: 'The record of the order names the seller of the return.', no: 'The record of the order names another seller than the return.' },
  amount_paid: { yes: 'The approved transaction has this amount. It is not recorded whether the money was collected.', no: 'The transaction was refused.' },
  shipped: { yes: 'A shipment record has a status after dispatch. The platform sets "shipped" itself when its check approves, so this does not prove that a carrier has the parcel.', no: 'The shipment records have a status before dispatch.' },
  delivered: { yes: `Every shipment record of the order says delivered. ${CARRIER}`, no: 'No shipment record of the order says delivered.' },
  weight_as_declared: { yes: 'The parcel to the buyer weighed about what the seller declared. This says nothing about the parcel that the buyer sent back.', no: 'The parcel to the buyer did not weigh what the seller declared. This says nothing about the parcel that the buyer sent back.' },
  returned_after_delivery: { yes: 'The return was opened after the recorded delivery.', no: 'The return was opened before the recorded delivery. That is normal for an order that was late or cancelled.' },
  claim_agrees_with_record: { yes: 'The stated reason agrees with the shipment records.', no: `The stated reason does not agree with the shipment records. ${CARRIER}` },
  other_refund_on_order: { yes: 'Another return of this order has the status refunded.', no: 'No other return of this order has the status refunded. Refunds outside the returns table are not seen.' },
  return_parcel_weight: {}, return_inspected: {}, return_photos: {},
  known_since: { yes: 'The oldest transaction found of this buyer. A new buyer is nothing bad.' },
  account_created: { yes: 'Payments holds this date for the account.' },
  orders: { yes: 'Approved purchases of this buyer.', no: 'All purchases on record were refused.' },
  orders_with_seller: { yes: 'Approved purchases of this buyer from this seller.', no: 'No approved purchase from this seller is on record.' },
  returns: { yes: 'Returns that this buyer asked for, by stated reason. The number alone proves nothing.', no: 'The buyer has orders and no return on record.' },
  return_rate: { yes: 'Share of the approved orders for which a return was asked. "Not received" is counted apart, because nothing was returned there.' },
  refunds: { yes: 'Returns of this buyer with the status refunded.', no: 'No return of this buyer has the status refunded.' },
  disputes: { yes: 'Disputes on checkouts of this buyer. A dispute, also a lost one, is no proof against the buyer: the card may have been misused.', no: 'No dispute on the checkouts of this buyer is on record.' },
  losses: { yes: 'Losses booked on checkouts of this buyer. The record does not say who caused them.', no: 'No loss on the checkouts of this buyer is on record.' },
};
const REASONS = {
  no_record: 'There is no record.', order_not_stated: 'The return names no order.', buyer_not_given: 'No buyer is named.', seller_not_given: 'No seller is named.',
  several_orders: 'The records under the stated numbers belong to more than one order.', not_a_purchase: 'The record under this number is not a purchase.', no_transaction: 'The transaction of the order is not on record.',
  not_on_record: 'The record does not name it.', no_shipment: 'There is no shipment record.', not_decided: 'The transaction is not decided, or its records disagree.', amount_unreadable: 'The amount cannot be read.',
  status_unclear: 'The status of the shipment does not tell.', records_disagree: 'The records disagree.', delivery_before_shipment: 'The delivery is dated before the shipment.', partly_delivered: 'Only a part of the parcels is recorded as delivered.',
  date_unreadable: 'A date is missing or cannot be read.', weight_unreadable: 'A weight is missing.', order_of_another_buyer: 'The order belongs to another buyer.', order_of_another_seller: 'The order belongs to another seller.',
  buyer_of_order_unknown: 'It is not known whose order it is.', link_only_stated: `Only ${PARTY} connects this shipment with the transaction.`, claim_not_checkable: 'No record can be compared with the stated reason.',
  return_id_missing: 'This return has no id, so it cannot be told from the others.', not_recorded: 'The platform does not record this for returns.', no_purchases: 'Without purchases there is no rate.',
  orders_of_returns_unknown: 'Some returns name no known order of the buyer.', not_posted: 'Losses are noted, but none is booked.', cut_off: 'Not all rows were read.',
  source_failed: 'The source could not be read.', source_timeout: 'The source did not answer in time.', not_postgres: 'The database in use cannot answer this reliably.',
};

export function fact(code, { answer, source, value = null, reason = null, rows = [], cutOff = false }) {
  const dated = rows.map(r => r.at).filter(t => t !== null);
  const simulated = rows.some(r => r.simulated);
  const text = [
    reason ? REASONS[reason] : TEXTS[code][answer],
    cutOff && reason !== 'cut_off' ? 'Only the newest rows were read; there are more.' : null,
    simulated ? 'This rests on simulated records.' : null,
  ].filter(Boolean).join(' ');
  return {
    code, answer, value, source, rows: rows.length, since: dated.length ? isoOf(dated.reduce((a, b) => Math.min(a, b))) : null,
    undated: rows.length - dated.length, cutOff, simulated, reason, text,
  };
}
/** The fact that cannot be answered, for the cause that `missing` of sources.js names. */
export const unanswered = (code, { answer, reason, source, cutOff }) => fact(code, { answer, reason, source, cutOff });
