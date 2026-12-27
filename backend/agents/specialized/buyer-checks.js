// backend/agents/specialized/buyer-checks.js — what the buyer trust and the returns agent may conclude from their tools: no approval without
// an answer from the records of the platform about this buyer or this return, and no refusal that rests only on what proves nothing.

export const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** -> a function that takes these devices out of a text. The model gets the device of the buyer and could repeat it; up to three characters are
 *  no device, only a hole in every sentence. */
export function withoutDevices(devices) {
  const patterns = [...new Set(devices)].filter(d => typeof d === 'string' && d.length > 3).map(d => new RegExp(d.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&'), 'gi'));
  return (text) => patterns.reduce((t, p) => (typeof t === 'string' ? t.replace(p, '[device, not shown]') : t), text);
}

/** The stored fields of a row: { data }, { data: text }, or the fields themselves. */
export const rowData = (row) => {
  const data = isObject(row) && 'data' in row ? row.data : row;
  return typeof data === 'string' ? JSON.parse(data) : data;
};

/** Guests and unnamed buyers are many people under one name. */
const NO_ID = ['', 'undefined', 'null', 'unknown', 'n/a', 'none', 'guest', 'anonymous'];
/** The id as a text without outer spaces, or null when there is none. Two missing ids are never equal. */
export function idOf(value) {
  const id = typeof value === 'string' || Number.isFinite(value) ? String(value).trim() : '';
  return NO_ID.includes(id.toLowerCase()) || id.length > 200 || [...id].some(c => c < ' ') ? null : id;
}
export const sameId = (a, b) => idOf(a) !== null && idOf(a) === idOf(b);
/** Can be a slip of the pen as well as somebody else, so nobody can tell. */
export const differsInCase = (a, b) => idOf(a) !== null && idOf(b) !== null && !sameId(a, b) && idOf(a).toLowerCase() === idOf(b).toLowerCase();
/** true, false, or null when one is missing or they differ only in case. */
export const compareIds = (a, b) => (idOf(a) === null || idOf(b) === null || differsInCase(a, b) ? null : sameId(a, b));

const MAX_ROWS = 50000;
/** All rows of a table. Throws when the database gives no list; `complete` is false when there may be more rows than were read. */
export async function readRows(db, table) {
  const rows = await db.getAll(table, MAX_ROWS, 0);
  if (!Array.isArray(rows)) throw new Error(`The records of ${table} could not be read`);
  return { rows: rows.map(rowData).filter(isObject), complete: rows.length < MAX_ROWS };
}

/** A handler that fails answers "no success" and does not end the run, so the other checks still count. */
export const answering = (handler) => async (params) => {
  try { return await handler(params ?? {}); } catch (error) { return { success: false, error: error.message }; }
};

const NOT_A_PURCHASE = ['REFUND', 'PAYOUT', 'ADJUSTMENT'];
export const isPurchase = (t) => !NOT_A_PURCHASE.includes(wordOf(t.type));
const statusOf = (t) => wordOf(t.status ?? t.decision);
/** A mark can be stored as text: 'false' is none. The same list as in services/buyer-risk/facts/read.js. */
const isMarked = (v) => (typeof v === 'string' ? !['', 'FALSE', 'NO', '0', 'NULL', 'UNDEFINED'].includes(wordOf(v)) : Boolean(v));
export const isChargeback = (t) => statusOf(t) === 'CHARGEBACK' || wordOf(t.type) === 'CHARGEBACK' || isMarked(t.chargedBack);
export const isDisputed = (t) => statusOf(t) === 'DISPUTED' || isMarked(t.disputed);
/** The buyer got the money back or asked the bank for it. */
export const isContested = (t) => isChargeback(t) || isDisputed(t);
const PAID = ['APPROVE', 'APPROVED', 'COMPLETED', 'CAPTURED', 'SETTLED'];
/** An approved purchase that nobody disputes. The platform approved it; that is no proof of payment. */
export const isPaid = (t) => isPurchase(t) && !isContested(t) && PAID.includes(statusOf(t));

/** One spelling for the word of a model: "approve " is APPROVE, an object or nothing is ''. */
export const wordOf = (decision) => {
  const action = isObject(decision) ? decision.action : decision;
  return typeof action === 'string' ? action.trim().toUpperCase() : '';
};
const REFUSALS = ['RESTRICT', 'DENY', 'REJECT', 'BLOCK'];
/** Every answer becomes one of three: APPROVE, `refuse`, or `review` for all other words, also unknown ones. */
export function threeWay(decision, { refuse, review }) {
  const word = wordOf(decision);
  if (word === 'APPROVE') return 'APPROVE';
  return REFUSALS.includes(word) ? refuse : review;
}

const ASK = 'a person has to look at it';
const hold = (missing, reason) => ({ by: 'missing_check', missing, reason: `${reason}: ${ASK}` });
const evidenceOf = (actions, type) => (Array.isArray(actions) ? actions : [])
  .filter(a => a?.action?.type === type && a.result?.success === true && isObject(a.result.data)).map(a => a.result.data);

export const BUYER_CHECKS = Object.freeze({ check_chargeback_history: 'the check of chargebacks', check_dispute_ratio: 'the check of disputes' });
/** Why this buyer must not be approved without a person; null when both checks answered about a buyer with a paid purchase on record. */
export function buyerHold(actions, buyerId) {
  if (idOf(buyerId) === null) return hold(['buyerId'], 'The buyer is not named, so nothing could be checked');
  const given = (type) => evidenceOf(actions, type).filter(d => sameId(d.buyerId, buyerId));
  const about = (type) => given(type).filter(d => d.complete === true);
  const types = Object.keys(BUYER_CHECKS);
  const silent = types.filter(type => about(type).length === 0);
  if (types.some(type => given(type).some(d => d.otherSpelling))) return hold(types, 'There are purchases under a buyer id that differs only in upper and lower case, so it is not known whose they are');
  if (silent.length > 0) return hold(silent, `No answer about this buyer from ${silent.map(t => BUYER_CHECKS[t]).join(' and ')}`);
  if (types.some(type => !about(type).some(d => d.paidPurchases > 0))) {
    return hold(types, about(types[0]).some(d => d.contested > 0) ? 'Every approved purchase of this buyer was disputed or charged back'
      : 'No approved purchase of this buyer is on record, so the checks of chargebacks and disputes say nothing');
  }
  return null;
}

/** What an approval of a buyer rests on, in plain words. */
export function basisOf(actions, buyerId) {
  const [d] = evidenceOf(actions, 'check_chargeback_history').filter(x => sameId(x.buyerId, buyerId));
  if (!d) return '';
  const contested = d.contested > 0 ? `; ${d.contested} more disputed or charged back` : '';
  return `This rests on ${d.paidPurchases} approved transaction${d.paidPurchases === 1 ? '' : 's'}${contested}. An approved transaction is no proof of payment`;
}

export const RETURN_CHECKS = Object.freeze({ check_refund_amount_validity: 'the comparison of the refund with the order', get_buyer_return_profile: "the check of the buyer's returns" });
/** A first refund that is higher by at most 20, and by no more than was paid: shipping costs are not in the transaction. */
const slightlyAbove = (r) => r.refundedBefore === 0 && Number.isFinite(r.excess) && r.excess <= Math.min(20, r.amountPaid);
const bothAmounts = ({ amountPaid, excess }) => `(${(amountPaid + excess).toFixed(2)} against ${amountPaid.toFixed(2)})`;
/** What the records of the platform say against this return; only those with `refusal` support one. Claims of the caller and a number of returns are not among them. */
export function returnFindings(actions, returnId) {
  const about = evidenceOf(actions, 'check_refund_amount_validity').map(d => d.thisReturn).filter(r => isObject(r) && sameId(r.returnId, returnId));
  const found = [];
  const add = (factor, refusal, reason) => found.push({ factor, severity: refusal ? 'HIGH' : 'LOW', refusal, reason });
  if (about.some(r => r.sameBuyer === false)) add('ORDER_OF_ANOTHER_BUYER', false, 'the order on record belongs to another buyer (it can be a gift or an order of the family)');
  if (about.some(r => r.sameSeller === false)) add('ORDER_OF_ANOTHER_SELLER', true, 'the order on record belongs to another seller');
  const above = about.filter(r => r.withinAmountPaid === false);
  const far = above.find(r => !slightlyAbove(r));
  if (far) add('REFUND_ABOVE_AMOUNT_PAID', true, `the refund, with earlier ones, is higher than the approved transaction ${bothAmounts(far)}`);
  else if (above.length > 0) add('REFUND_SLIGHTLY_ABOVE', false, `the refund is a little higher than the approved transaction ${bothAmounts(above[0])}; it can contain shipping costs`);
  return found;
}
/** Why this return must not be approved without a person; null when order, amount, seller and buyer agree with the records. */
export function returnHold(actions, { returnId, buyerId } = {}) {
  const findings = returnFindings(actions, returnId);
  if (findings.length > 0) return { by: 'record', missing: [], reason: `${findings.some(f => f.refusal) ? 'The records speak against it' : 'The records do not agree with the return'}, ${findings.map(f => f.reason).join(', and ')}: ${ASK}` };
  if (idOf(buyerId) === null) return hold(['buyerId'], 'The return names no buyer');
  const amounts = evidenceOf(actions, 'check_refund_amount_validity').map(d => d.thisReturn).filter(r => isObject(r) && sameId(r.returnId, returnId));
  const buyers = evidenceOf(actions, 'get_buyer_return_profile').map(d => d.thisBuyer).filter(b => isObject(b) && sameId(b.buyerId, buyerId) && b.complete === true);
  const silent = [['check_refund_amount_validity', amounts], ['get_buyer_return_profile', buyers]].filter(([, list]) => list.length === 0).map(([type]) => type);
  if (silent.length > 0) return hold(silent, `No answer about this return from ${silent.map(t => RETURN_CHECKS[t]).join(' and ')}`);
  if (amounts.some(r => r.order === 'contested')) return hold(['order'], 'The order was already disputed, charged back or refunded, so a further refund could pay twice');
  if (!amounts.some(r => r.order === 'known')) return hold(['order'], 'No single approved transaction is on record for this order, so the amount and the buyer could not be compared');
  if (!amounts.some(r => r.withinAmountPaid === true && r.sameBuyer === true && r.sameSeller === true)) return hold(['check_refund_amount_validity'], 'The refund, the buyer or the seller could not be compared with the order on record');
  return null;
}

export const RETURN_BASIS = 'This rests on the approved transaction of the order, which is no proof of payment';

/** The plan with the needed checks that a model left out. */
export const withChecks = (actions, needed) => [...actions, ...Object.keys(needed).filter(type => !actions.some(a => a.type === type)).map(type => ({ type, params: {}, rationale: 'No approval without this check' }))];
