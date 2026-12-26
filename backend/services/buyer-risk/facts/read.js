// backend/services/buyer-risk/facts/read.js — how stored values are read: ids, dates, amounts, words. What cannot be read is null,
// never a guess. Words come from fixed lists, so free text of a row cannot reach a fact.
export const DAY = 86400000;
const CLOCK_SKEW = 5 * 60000;
const ID_MAX = 200;
/** The list of agents/specialized/buyer-checks.js (B1): guests and anonymous buyers are many people under one name. */
const NO_ID = new Set(['undefined', 'null', 'unknown', 'n/a', 'none', 'guest', 'anonymous']);
/** Older dates are empty fields (1970-01-01), not events. */
const EARLIEST = Date.UTC(2000, 0, 1);
const ISO = /^(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})$/;

/** An id that can be asked for, else null: a missing id must not match rows whose id is missing too. Outer spaces do not count. */
export function idOf(value) {
  const id = typeof value === 'string' || Number.isFinite(value) ? String(value).trim() : '';
  return !id || id.length > ID_MAX || NO_ID.has(id.toLowerCase()) || [...id].some(c => c < ' ') ? null : id;
}
const sameButCase = (a, b) => a.toLowerCase() === b.toLowerCase();
/** Two ids that differ only in case: a slip of the pen as well as two people. */
export const differsInCase = (a, b) => a !== b && sameButCase(a, b);
/** What an index can find of the spellings of an id: small and capital letters, and one outer space. A mixture stays unseen. */
export const spellingsOf = (id) => [...new Set([id, id.toLowerCase(), id.toUpperCase(), ` ${id}`, `${id} `])];

/** Milliseconds of a full date with time and zone; null for anything else, days that do not exist and empty dates included. */
export function timeOf(v) {
  const m = typeof v === 'string' ? ISO.exec(v) : null;
  if (!m) return null;
  const date = new Date(`${m[1]}T00:00:00Z`);
  const ms = Date.parse(v);
  return ms >= EARLIEST && Number.isFinite(date.getTime()) && date.toISOString().startsWith(m[1]) ? ms : null;
}
/** The same for something that has happened: a date in the future is not read. */
export const pastTimeOf = (v, now) => { const t = timeOf(v); return t !== null && t <= now + CLOCK_SKEW ? t : null; };
export const isoOf = (ms) => (ms === null ? null : new Date(ms).toISOString());
export const daysBetween = (from, to) => Math.round((to - from) / DAY * 10) / 10;

export const amountOf = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);
export const currencyOf = (v) => (typeof v === 'string' && /^[A-Za-z]{3}$/.test(v) ? v.toUpperCase() : null);
/** Sums per currency. What has no amount or no currency is counted apart: a sum over it could mix currencies. */
export function sumMoney(items) {
  const sums = new Map();
  let withoutAmount = 0;
  for (const { amount, currency } of items) {
    const [a, c] = [amountOf(amount), currencyOf(currency)];
    if (a === null || c === null) withoutAmount++;
    else sums.set(c, (sums.get(c) ?? 0) + a);
  }
  return { amounts: Object.fromEntries([...sums].map(([c, a]) => [c, Math.round(a * 1000) / 1000])), withoutAmount };
}

export const wordOf = (v) => (typeof v === 'string' ? v.toUpperCase().replace(/['’.!]/g, '').trim().replace(/[\s-]+/g, '_') : '');
export function countBy(list, keyOf) {
  const n = {};
  for (const x of list) { const k = keyOf(x); n[k] = (n[k] ?? 0) + 1; }
  return n;
}

const REASONS = new Map(Object.entries({
  not_received: [
    'NOT_RECEIVED', 'ITEM_NOT_RECEIVED', 'PACKAGE_NOT_RECEIVED', 'PARCEL_NOT_RECEIVED', 'ORDER_NOT_RECEIVED', 'NEVER_RECEIVED', 'NON_RECEIPT', 'NOT_DELIVERED', 'NEVER_DELIVERED',
    'NEVER_ARRIVED', 'NOT_ARRIVED', 'DIDNT_ARRIVE', 'DID_NOT_ARRIVE', 'HASNT_ARRIVED', 'HAS_NOT_ARRIVED', 'MISSING', 'ITEM_MISSING', 'PACKAGE_MISSING', 'LOST', 'LOST_IN_TRANSIT',
  ],
  late: ['ARRIVED_LATE', 'LATE', 'LATE_DELIVERY'],
  wrong_size: ['WRONG_SIZE', 'DOES_NOT_FIT', 'SIZE'],
  damaged: ['DAMAGED', 'ARRIVED_DAMAGED'],
  defective: ['DEFECTIVE', 'BROKEN'],
  wrong_item: ['WRONG_ITEM'],
  not_as_described: ['NOT_AS_DESCRIBED'],
  changed_mind: ['CHANGED_MIND', 'NO_LONGER_NEEDED', 'BETTER_PRICE_FOUND', 'ACCIDENTAL_ORDER'],
}).flatMap(([kind, words]) => words.map(w => [w, kind])));
/** What the buyer gives as the reason, as one of our words. */
export const reasonOf = (v) => (wordOf(v) ? REASONS.get(wordOf(v)) ?? 'other' : 'none');

/** The words, their order and the marks are those of isPaid, isPurchase and isContested in agents/specialized/buyer-checks.js (B1). */
const APPROVED = new Set(['APPROVE', 'APPROVED', 'COMPLETED', 'CAPTURED', 'SETTLED']);
const REFUSED = new Set(['BLOCK', 'BLOCKED']);
const NOT_AN_ORDER = new Set(['REFUND', 'PAYOUT', 'ADJUSTMENT', 'CHARGEBACK']);
/** `status` is what a person can change later, so it stands before `decision`, which can be an object with the word in `action`. */
const statusOf = (tx) => { const v = tx.status ?? tx.decision; return wordOf(v !== null && typeof v === 'object' ? v.action : v); };
/** A mark can be stored as text: 'false' is none. */
const isMarked = (v) => (typeof v === 'string' ? !['', 'FALSE', 'NO', '0', 'NULL', 'UNDEFINED'].includes(wordOf(v)) : Boolean(v));
export const isDisputed = (tx) => statusOf(tx) === 'DISPUTED' || isMarked(tx.disputed);
export const isChargeback = (tx) => statusOf(tx) === 'CHARGEBACK' || wordOf(tx.type) === 'CHARGEBACK' || isMarked(tx.chargedBack);
/** A row of its own about money that went back. */
export const isRefundRow = (tx) => wordOf(tx.type) === 'REFUND';
/** A purchase; refunds, payouts, adjustments and chargebacks are rows about one. */
export const isOrder = (tx) => !NOT_AN_ORDER.has(wordOf(tx.type));
/** Of this row alone; a chargeback or refund can also be a row of its own beside it. */
export function decisionOf(tx) {
  if (isDisputed(tx) || isChargeback(tx)) return 'contested';
  const word = statusOf(tx);
  if (APPROVED.has(word)) return 'approved';
  return REFUSED.has(word) ? 'refused' : 'undecided';
}
const GRANTED = new Set(['APPROVED', 'RECEIVED']);
const TURNED_DOWN = new Set(['REJECTED', 'DENIED']);
/** Of a return: refunded, granted (approved or received), turned_down, or open for every other word. */
export function stateOf(ret) {
  const word = wordOf(ret.status);
  if (word === 'REFUNDED') return 'refunded';
  if (GRANTED.has(word)) return 'granted';
  return TURNED_DOWN.has(word) ? 'turned_down' : 'open';
}
export const isRefunded = (ret) => stateOf(ret) === 'refunded';
/** What was asked for: no row says what was paid back. `amount` in rows without refundAmount is the same (returns-abuse-agent.js). */
export const refundOf = (ret) => ret.refundAmount ?? ret.amount;
