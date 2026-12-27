// backend/services/business/buyer-decisions.js — what a person decides about a buyer check or a return (buyer risk B3b-1): the decision with
// name, reason, status before and proposal of the agent, stored in one statement with the status, and the open cases of the row.
// Nobody gets a message and no money moves here. Links between buyers and the review priority (B3) and appeals (B4) are not part of it.
import { changeIfSame, isStuck, RequestError, setStatus, settleCases, shown, withoutDevice, withoutMark } from './buyer-requests.js';

export const REASON_MAX = 1000;
export const NAME_MAX = 100;

/** What differs between the two tables. review: the status that keeps the row with a person; waiting: every status that does; past: a status after which this page decides nothing. */
export const RETURN_KIND = Object.freeze({ kind: 'return', table: 'returns', idField: 'return_id', checkpoint: 'RETURNS_REVIEW', approve: 'APPROVED', refuse: 'DENIED', review: 'UNDER_REVIEW', waiting: ['EVALUATING', 'REQUESTED', 'UNDER_INVESTIGATION', 'UNDER_REVIEW'], past: ['RECEIVED', 'REFUNDED'], notFound: 'Record not found' });
export const BUYER_KIND = Object.freeze({ kind: 'buyer', table: 'buyer_checks', idField: 'check_id', checkpoint: 'BUYER_TRUST', approve: 'APPROVE', refuse: 'RESTRICT', review: 'FLAG', waiting: ['EVALUATING', 'FLAG'], past: [], notFound: 'Buyer check not found' });

/** A character that can be seen: some letters and signs are drawn as nothing (\p{DI}, the empty braille sign). */
const VISIBLE = /(?![\p{DI}\u2800])[\p{L}\p{N}\p{P}\p{S}]/u;
/** Control characters, and those that turn the direction of the text around them. The joiners stay possible: names in several scripts need them. */
const HARMFUL = /(?![\n\r\t])\p{Cc}|[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;
/** In a name also every line break, tab and space that nobody sees: two names that look alike would differ. */
const HARMFUL_IN_NAME = /[\n\r\t\u2028\u2029\u00ad\u200b\u2060\ufeff]/u;
function sentenceOf(body, name, most, harmful = []) {
  const refused = (why) => { throw new RequestError(`${name} ${why}`, 400, [`${name}_invalid`]); };
  const value = typeof body[name] === 'string' ? body[name].trim() : '';
  if (!value || value.length > most) refused(`is needed: a text of at most ${most} characters`);
  if (!VISIBLE.test(value)) refused('needs at least one character that can be seen');
  if (!value.isWellFormed() || [HARMFUL, ...harmful].some(h => h.test(value))) refused('has characters that cannot be stored or that hide what is written');
  return value;
}
const isTextOrNull = (v) => v === null || typeof v === 'string';

/** The decision in a request, or null for the older body that has only a status. */
export function decisionIn(body, { approve, refuse, review }) {
  if (!['reason', 'reviewer', 'seen'].some(k => Object.hasOwn(body, k))) return null;
  const { status, seen } = body;
  if (![approve, refuse, review].includes(status)) throw new RequestError(`Invalid decision. Must be one of: ${approve}, ${refuse}, ${review}`);
  if (!seen || !isTextOrNull(seen.status) || !isTextOrNull(seen.updatedAt)) throw new RequestError('seen is needed: status and updatedAt of the row as the person saw it');
  return { status, seen: { status: seen.status, updatedAt: seen.updatedAt }, reason: sentenceOf(body, 'reason', REASON_MAX), reviewer: sentenceOf(body, 'reviewer', NAME_MAX, [HARMFUL_IN_NAME]) };
}

/** What a decision refers to: it counts only while the row still says the same. */
export const stateOf = (row) => ({ status: row.status ?? null, updatedAt: row.updatedAt ?? null });
/** yes, running (the agent still works) or past (the return went on, for example refunded). */
export function mayDecide(row, { past }) {
  if (row.status === 'EVALUATING' && !isStuck(row)) return 'running';
  return past.includes(row.status) ? 'past' : 'yes';
}
const REFUSED = { running: ['still_running', 'The agent still works on this. Nothing was changed'], past: ['past_decision', 'This return is already received or refunded. Nothing was changed'] };

/** What the agent proposed and why, or null. */
export function proposalOf(row) {
  const { decision, reasoning, evaluatedAt } = row.riskAssessment ?? {};
  if (typeof decision !== 'string') return null;
  return { decision, reasoning: typeof reasoning === 'string' ? withoutDevice(row)(reasoning) : null, evaluatedAt: evaluatedAt ?? null };
}

export const decisionsOf = (row) => (Array.isArray(row.decisions) ? row.decisions : []);

/** Stores a decision; refused when the row is no longer what the person saw. */
export async function decide(db, about, id, { status, reason, reviewer, seen }) {
  const { table, idField, notFound } = about;
  const row = await changeIfSame(db, { table, idField, id, notFound }, (stored, now) => {
    const is = stateOf(stored);
    if (is.status !== seen.status || is.updatedAt !== seen.updatedAt) throw new RequestError('This was changed since you opened it. Nothing was stored', 409, ['row_changed']);
    const [code, message] = REFUSED[mayDecide(stored, about)] ?? [];
    if (code) throw new RequestError(message, 409, [code]);
    const entry = { at: now, reviewer, reason, statusBefore: is.status, status, proposal: proposalOf(stored) };
    // a row that stays with a person keeps the mark that its case is missing
    return { ...(status === about.review ? stored : withoutMark(stored)), status, statusAt: now, decisions: [...decisionsOf(stored), entry] };
  });
  return { ...shown(row), cases: await settleCases(db, about, id, row) };
}

/** PATCH /:id/status: a decision, or as before the status alone. */
export function answerPatch(db, about, id, body, statuses) {
  const decision = decisionIn(body, about);
  if (decision) return decide(db, about, id, decision);
  const { status } = body;
  if (!statuses.includes(status)) throw new RequestError(`Invalid status. Must be one of: ${statuses.join(', ')}`);
  const { table, idField, notFound } = about;
  return setStatus(db, { table, idField, id, status, notFound });
}
