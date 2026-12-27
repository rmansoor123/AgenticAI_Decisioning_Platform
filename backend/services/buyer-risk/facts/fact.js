// backend/services/buyer-risk/facts/fact.js — the form of a fact, and its words. A text says what the record says and no more.
//   answer   yes | no | unknown (no record says so) | unavailable (a source failed or was not read to its end). The last two never
//            mean "none" and never "good". A "no" with a gap in one of the `reads` it rests on becomes unavailable, and one
//            beside rows under another spelling becomes unknown, here and only here.
//   rows     how many rows it rests on; since: the oldest of them; undated: how many have no readable date
//   cutOff   there are more rows than were read (the newest are read)
//   simulated  at least one row comes from a simulator
//   unread   a source that failed although the fact could be answered: it might have contradicted
import { isoOf } from './read.js';
import { cutShort } from './sources.js';

const CARRIER = 'A delivery on record does not prove that the buyer has it.';
const BY_HAND = 'The status of a shipment can be changed by hand here, so neither agreement nor contradiction proves anything.';
const NAMED = 'Returns that name this buyer; who filed them is not checked.';
const ASKED = 'The amounts are those asked for; what was paid back is not recorded.';
const MAY_BE_RIGHT = 'the buyer may simply be right (goods not received, wrong or defective), or the card may have been misused.';
const NO_PROOF = `That is no proof against the buyer: ${MAY_BE_RIGHT}`;
const OWN_REFUND = 'A refund can be that of this very return.';
export const SPELLING = 'Spellings that mix capital and small letters in another way, or have more than one outer space, were not searched.';
const TEXTS = {
  order_known: { yes: 'There is a record of this order.' },
  order_of_buyer: { yes: 'The transaction names the buyer of the return.', no: 'The transaction names another buyer than the return. That can be harmless, for example a gift or an account of the family. The facts about payment, shipment and delivery are about that order.' },
  order_of_seller: { yes: 'The record of the order names the seller of the return.', no: 'The record of the order names another seller than the return. That can be harmless, for example a wrong entry or a second account of the seller.' },
  approved_amount: { yes: 'The approved transaction has this amount. It is not recorded whether the money was collected.', no: 'The transaction was refused.' },
  order_contested: { yes: `The transactions show a dispute, a chargeback or a refund for this order. ${NO_PROOF} ${OWN_REFUND}`, no: `The transactions show no dispute, chargeback or refund for this order. Disputes that only Payments knows are not seen here.` },
  shipped: { yes: 'A shipment record has a status after dispatch. The platform sets "shipped" itself when its check approves, so this does not prove that a carrier has the parcel.', no: 'The shipment records have a status before dispatch.' },
  delivered: { yes: `Every shipment record of the order says delivered. ${CARRIER}`, no: 'No shipment record of the order says delivered.' },
  returned_after_delivery: { yes: 'The return was opened after the recorded delivery.', no: 'The return was opened before the recorded delivery. That is normal for an order that was late or cancelled.' },
  claim_agrees_with_record: { yes: `The stated reason agrees with the shipment records. ${BY_HAND}`, no: `The stated reason does not agree with the shipment records. ${CARRIER} ${BY_HAND}` },
  other_refund_on_order: { yes: `Another return of this order has the status refunded. ${ASKED}`, no: `No other return of this order has the status refunded, approved or received. Refunds outside the returns table are not seen.` },
  known_since: { yes: 'The oldest transaction found of this buyer. A new buyer is nothing bad.' },
  account_created: { yes: 'Payments holds this date for the account.' },
  orders: { yes: 'Approved purchases of this buyer. Disputed and charged back ones are counted apart. Approved does not say that the money was collected.', no: 'All purchases on record were refused.' },
  orders_contested: { yes: `Orders of this buyer that were disputed, charged back or refunded according to the transactions. ${NO_PROOF}`, no: `No transaction that names this buyer shows a dispute, a chargeback or a refund. Disputes that only Payments knows are not seen here.` },
  orders_with_seller: { yes: 'Approved purchases of this buyer from this seller.', no: `No approved purchase from this seller is on record.` },
  returns: { yes: `${NAMED} The number alone proves nothing: a wrong, damaged or defective item can be the doing of the seller.`, no: `The buyer has orders, and no return names this buyer.` },
  return_rate: { yes: 'Share of the approved orders, later disputed ones included, that a return names; who filed the returns is not checked. "Not received" is counted apart, because nothing was returned there, and so are returns with another or no reason and returns that name no known order. A wrong, damaged or defective item can be the doing of the seller.' },
  refunds: { yes: `${NAMED} These have the status refunded. ${ASKED}`, no: `No return that names this buyer has the status refunded.` },
  disputes: { yes: `Disputes on checkouts of this buyer. A dispute, also a lost one, is no proof against the buyer: ${MAY_BE_RIGHT}`, no: `No dispute on the checkouts of this buyer is on record.` },
  losses: { yes: 'Losses booked on checkouts of this buyer. The record does not say who caused them.', no: `No loss on the checkouts of this buyer is on record.` },
};
const REASONS = {
  no_record: 'There is no record.', order_not_stated: 'The return names no order.', buyer_not_given: 'No buyer is named.', seller_not_given: 'No seller is named.',
  several_buyers: 'A record that is linked with the order names another buyer than the others, so it is not known whose record it is.',
  several_orders: 'The records under the stated numbers name more than one transaction or seller.', numbers_do_not_match: 'By the records, the stated order number belongs to another transaction than the stated one, or the stated transaction to another order number.', not_a_purchase: 'The record under this number is not a purchase.', no_transaction: 'The transaction of the order is not on record.',
  not_on_record: 'The record does not name it.', no_shipment: 'There is no shipment record.', not_decided: 'The transaction is not decided, or its records disagree.', amount_unreadable: 'The amount cannot be read.', amount_zero: 'The transaction has the amount 0.', differs_in_case: 'Two ids or numbers differ only in capital letters, so it is not known whether they are the same.',
  status_unclear: 'The status of the shipment does not tell.', records_disagree: 'The records disagree.', delivery_before_shipment: 'The delivery is dated before the shipment.', partly_delivered: 'Only a part of the parcels is recorded as delivered.',
  date_unreadable: 'A date is missing or cannot be read.', not_delivered: 'No delivery is on record.', between_deliveries: 'The return was opened after the first delivery and before the last.', order_of_another_buyer: 'The order belongs to another buyer.', order_of_another_seller: 'The order belongs to another seller.',
  buyer_of_order_unknown: 'It is not known whose order it is.', link_only_stated: 'Not every shipment record has a number that the transaction has.', claim_not_checkable: 'No record can be compared with the stated reason.',
  return_id_missing: 'This return has no id, so it cannot be told from a refunded one.', return_ids_differ: 'The ids of this return do not fit together, so it cannot be told from a refunded one.',
  granted_not_refunded: 'Another return of this order is approved or received. Whether money was paid back for it is not recorded.', refund_of_unclear_order: 'A refunded or approved return has the same number, but it may belong to another order.', not_recorded: 'The platform does not record this for returns.',
  no_real_source: 'The weights on record come only from a random generator, so they are not compared.', no_purchases: 'No approved purchase of this buyer is on record.',
  contested: `The transactions show a dispute, a chargeback or a refund for this order, so the approved amount does not stand by itself. ${NO_PROOF} ${OWN_REFUND}`, all_contested: `The approved purchases on record were disputed or charged back. ${NO_PROOF}`, contested_order_unknown: 'There is a dispute, a chargeback or a refund that belongs to no approved order on record.', too_many_records: 'Too many records are linked with the stated numbers.',
  only_not_accepted: 'A dispute came in, but Payments did not accept it.', not_posted: 'Losses are noted, but none is booked.', cut_off: 'Not all rows were read.',
  source_failed: 'The source could not be read.', source_timeout: 'The source did not answer in time.', not_answering: 'The source did not answer an earlier question yet, so it was not asked again.', out_of_time: 'The time for all reads together was over, so the source was not asked.', busy: 'Too many reads are open, so the source was not asked.', not_postgres: 'The database in use cannot answer this reliably.',
};

const isGap = (read) => read.ok === false || read.cutOff;
/** The first read that failed, else the first that was cut off, as the cause why nothing can be said; undefined when all are complete. */
export function gapIn(reads) {
  const failed = reads.find(r => r.ok === false);
  return failed ?? (reads.some(isGap) ? cutShort(reads.find(isGap).source) : undefined);
}

/** reads: every read that could change the answer, { ok, cutOff, otherSpelling, source } or missing(...); rows: what it rests on; alsoOn: rows it depends on, but does not count. */
export function fact(code, { answer, source, value = null, reason = null, rows = [], alsoOn = [], reads = [] }) {
  const gap = gapIn(reads);
  if (answer === 'no' && gap) return unanswered(code, gap);
  const misspelled = reads.some(r => r.otherSpelling?.length);
  if (answer === 'no' && misspelled) return unanswered(code, { answer: 'unknown', reason: 'differs_in_case', source });
  const cutOff = reason === 'cut_off' || reads.some(r => r.cutOff);
  const unread = gap && gap.reason !== 'cut_off' ? gap.source : null;
  const dated = rows.map(r => r.at).filter(t => t !== null);
  const simulated = [...rows, ...alsoOn].some(r => r.simulated);
  const text = [
    reason ? REASONS[reason] : TEXTS[code][answer],
    answer === 'no' ? SPELLING : null,
    cutOff && reason !== 'cut_off' ? 'Only the newest rows were read; there are more.' : null,
    unread ? `The table ${unread} could not be read, so a contradiction there would not be seen.` : null,
    misspelled ? 'Rows whose number or id has other capital letters exist and are not counted.' : null,
    simulated ? 'This rests on simulated records.' : null,
  ].filter(Boolean).join(' ');
  return {
    code, answer, value, source, rows: rows.length, since: dated.length ? isoOf(dated.reduce((a, b) => Math.min(a, b))) : null,
    undated: rows.length - dated.length, cutOff, simulated, unread, reason, text,
  };
}
/** The fact that cannot be answered, for the cause that `missing` of sources.js names. */
export const unanswered = (code, { answer, reason, source }) => fact(code, { answer, reason, source });
