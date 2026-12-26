// backend/agents/specialized/buyer-checks.js — what the buyer trust and the returns agent may conclude from their tools: no approval without
// an answer from the records of the platform about this buyer or this return, and no refusal that rests only on what proves nothing.

export const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** The stored fields of a row: { data }, { data: text }, or the fields themselves. */
export const rowData = (row) => {
  const data = isObject(row) && 'data' in row ? row.data : row;
  return typeof data === 'string' ? JSON.parse(data) : data;
};

const NO_ID = ['', 'undefined', 'null', 'unknown', 'n/a'];
/** The id as a text, or null when there is none. Two missing ids are never equal. */
export function idOf(value) {
  const id = typeof value === 'string' || Number.isFinite(value) ? String(value).trim() : '';
  return NO_ID.includes(id.toLowerCase()) ? null : id;
}
export const sameId = (a, b) => idOf(a) !== null && idOf(a) === idOf(b);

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
export const isPurchase = (t) => !NOT_A_PURCHASE.includes(String(t.type ?? '').toUpperCase());
const PAID = ['APPROVE', 'APPROVED', 'COMPLETED', 'CAPTURED', 'SETTLED', 'DISPUTED', 'CHARGEBACK'];
/** Blocked, open and unknown ones were not paid as far as the platform knows. */
export const isPaid = (t) => isPurchase(t) && PAID.includes(String(t.status ?? t.decision ?? '').toUpperCase());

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
  const about = (type) => evidenceOf(actions, type).filter(d => sameId(d.buyerId, buyerId) && d.complete === true);
  const types = Object.keys(BUYER_CHECKS);
  const silent = types.filter(type => about(type).length === 0);
  if (silent.length > 0) return hold(silent, `No answer about this buyer from ${silent.map(t => BUYER_CHECKS[t]).join(' and ')}`);
  if (types.some(type => !about(type).some(d => d.paidPurchases > 0))) return hold(types, 'No paid purchase of this buyer is on record, so the checks of chargebacks and disputes say nothing');
  return null;
}

export const RETURN_CHECKS = Object.freeze({ check_refund_amount_validity: 'the comparison of the refund with the order', get_buyer_return_profile: "the check of the buyer's returns" });
/** What the records of the platform say against this return. Claims of the caller and a number of returns are not among them. */
export function returnFindings(actions, returnId) {
  const about = evidenceOf(actions, 'check_refund_amount_validity').map(d => d.thisReturn).filter(r => isObject(r) && sameId(r.returnId, returnId));
  const found = [];
  if (about.some(r => r.sameBuyer === false)) found.push({ factor: 'ORDER_OF_ANOTHER_BUYER', severity: 'HIGH', reason: 'the order on record belongs to another buyer' });
  if (about.some(r => r.sameSeller === false)) found.push({ factor: 'ORDER_OF_ANOTHER_SELLER', severity: 'HIGH', reason: 'the order on record belongs to another seller' });
  if (about.some(r => r.withinAmountPaid === false)) found.push({ factor: 'REFUND_ABOVE_AMOUNT_PAID', severity: 'HIGH', reason: 'the refund, with earlier ones, is higher than the amount paid' });
  return found;
}
/** Why this return must not be approved without a person; null when order, amount, seller and buyer agree with the records. */
export function returnHold(actions, { returnId, buyerId } = {}) {
  const findings = returnFindings(actions, returnId);
  if (findings.length > 0) return { by: 'record', missing: [], reason: `The records speak against it, ${findings.map(f => f.reason).join(', and ')}: ${ASK}` };
  if (idOf(buyerId) === null) return hold(['buyerId'], 'The return names no buyer');
  const amounts = evidenceOf(actions, 'check_refund_amount_validity').map(d => d.thisReturn).filter(r => isObject(r) && sameId(r.returnId, returnId));
  const buyers = evidenceOf(actions, 'get_buyer_return_profile').map(d => d.thisBuyer).filter(b => isObject(b) && sameId(b.buyerId, buyerId) && b.complete === true);
  const silent = [['check_refund_amount_validity', amounts], ['get_buyer_return_profile', buyers]].filter(([, list]) => list.length === 0).map(([type]) => type);
  if (silent.length > 0) return hold(silent, `No answer about this return from ${silent.map(t => RETURN_CHECKS[t]).join(' and ')}`);
  if (!amounts.some(r => r.order === 'known')) return hold(['order'], 'The order is not on record as paid, so the amount and the buyer could not be compared');
  if (!amounts.some(r => r.withinAmountPaid === true && r.sameBuyer === true && r.sameSeller === true)) return hold(['check_refund_amount_validity'], 'The refund, the buyer or the seller could not be compared with the order on record');
  return null;
}

/** The plan with the needed checks that a model left out. */
export const withChecks = (actions, needed) => [...actions, ...Object.keys(needed).filter(type => !actions.some(a => a.type === type)).map(type => ({ type, params: {}, rationale: 'No approval without this check' }))];
