// backend/services/buyer-risk/facts/read.js — how stored values are read: ids, dates, amounts, words. What cannot be read is null,
// never a guess. Words come from fixed lists, so free text of a row cannot reach a fact.
export const DAY = 86400000;
const CLOCK_SKEW = 5 * 60000;
const ID_MAX = 200;
const NO_ID = new Set(['undefined', 'null', 'none', 'unknown', 'guest', 'anonymous']);
const ISO = /^(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})$/;

/** An id that can be asked for, else null: a missing id must not match rows whose id is missing too. */
export function idOf(value) {
  const v = Number.isSafeInteger(value) ? String(value) : value;   // ->> gives a stored number as text as well
  if (typeof v !== 'string' || !v.trim() || v.length > ID_MAX || NO_ID.has(v.trim().toLowerCase())) return null;
  return [...v].some(c => c < ' ') ? null : v;
}

/** Milliseconds of a full date with time and zone; null for anything else, days that do not exist included. */
export function timeOf(v) {
  const m = typeof v === 'string' ? ISO.exec(v) : null;
  if (!m) return null;
  const date = new Date(`${m[1]}T00:00:00Z`);
  const ms = Date.parse(v);
  return Number.isFinite(ms) && Number.isFinite(date.getTime()) && date.toISOString().startsWith(m[1]) ? ms : null;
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

export const wordOf = (v) => (typeof v === 'string' ? v.trim().toUpperCase().replace(/[\s-]+/g, '_') : '');
export function countBy(list, keyOf) {
  const n = {};
  for (const x of list) { const k = keyOf(x); n[k] = (n[k] ?? 0) + 1; }
  return n;
}

const REASONS = new Map(Object.entries({
  not_received: ['NOT_RECEIVED', 'ITEM_NOT_RECEIVED', 'NEVER_RECEIVED', 'NEVER_ARRIVED', 'NOT_DELIVERED', 'NON_RECEIPT'],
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

const DECISIONS = new Map([['APPROVED', 'approved'], ['APPROVE', 'approved'], ['BLOCKED', 'refused'], ['BLOCK', 'refused'], ['REVIEW', 'undecided'], ['CHALLENGE', 'undecided'], ['EVALUATING', 'undecided']]);
/** Seeded rows hold `decision`, rows of the transaction service `status`; if both are there they must agree. */
export function decisionOf(tx) {
  const said = new Set([tx.decision, tx.status].map(w => DECISIONS.get(wordOf(w))).filter(Boolean));
  return said.size === 1 ? [...said][0] : 'undecided';
}
/** The transaction service writes no type. Refunds, payouts, chargebacks and adjustments are not orders. */
export const isPurchase = (tx) => tx.type === undefined || tx.type === null || wordOf(tx.type) === 'SALE';
export const isRefunded = (ret) => wordOf(ret.status) === 'REFUNDED';
/** `amount` in rows without refundAmount is the refund too (returns-abuse-agent.js reads it so). */
export const refundOf = (ret) => ret.refundAmount ?? ret.amount;
