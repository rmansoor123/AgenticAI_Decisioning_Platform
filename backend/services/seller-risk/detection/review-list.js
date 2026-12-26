// backend/services/seller-risk/detection/review-list.js — the sellers that wait for a person, each with its review priority (plan S3 Task 4). Two questions to the
// database for all of them. The list is in the order of sign-up: since when somebody waits is not stored, and a seller of long ago can have come under review
// today. `place` is the place that each one has by priority, which only the reader may choose; a possible match on a sanctions list stands before all others.
// Who has no priority is a group of its own: nothing is known about how urgent they are, so they come before `low` and are never part of it.
import { onPostgres } from '../assess.js';
import { STATED, reviewPriorityView } from './view.js';

/** More are not read, those who signed up last; `more` says that there are others. */
export const MAX_WAITING = 1000;
const MAX_NAME = 200;
export const GROUPS = Object.freeze(['high', 'normal', 'none', 'low']);

/** `stated`: only for sellers with answers of outside checks, to tell whether those are about the details stated now. Compared here, never given out. */
const WAITING = `SELECT s.seller_id, s.created_at, s.data->>'businessName' AS business_name, s.data->'simulated' AS simulated_mark,
    s.data->'honestAssessment' AS honest, s.data->'linkAssessment' AS links, s.data->'reviewPriority' AS priority,
    CASE WHEN s.data->'honestAssessment'->'verification' IS NOT NULL THEN jsonb_build_object(${STATED.map(f => `'${f}', s.data->'${f}'`).join(', ')}) END AS stated
  FROM sellers s WHERE s.data->>'status' = 'UNDER_REVIEW' ORDER BY s.created_at, s.seller_id LIMIT ?`;
/** Sellers whose evaluation failed are not under review, but a person has to act there too. */
const FAILED = "SELECT COUNT(*) AS failed FROM sellers WHERE data->>'status' = 'EVALUATION_FAILED'";
const COLUMNS = ['seller_id', 'created_at', 'business_name', 'simulated_mark', 'honest', 'links', 'priority', 'stated'];
const isRow = (r) => r !== null && typeof r === 'object' && COLUMNS.every(c => Object.hasOwn(r, c)) && typeof r.seller_id === 'string' && r.seller_id !== '';
const failed = (code) => Object.assign(new Error(code), { code });

/** Postgres gives a count as text. */
const countOf = (rows) => { const n = rows?.[0]?.failed; return /^\d+$/.test(String(n ?? '')) ? Number(n) : null; };
const isoOf = (v) => { const time = v === null ? NaN : new Date(v).getTime(); return Number.isNaN(time) ? null : new Date(time).toISOString(); };
const nameOf = (v) => (typeof v === 'string' && v.trim() !== '' ? v.slice(0, MAX_NAME) : null);

function entryOf(row, options) {
  const seller = { ...row.stated, sellerId: row.seller_id, simulated: row.simulated_mark, honestAssessment: row.honest, linkAssessment: row.links, reviewPriority: row.priority };
  const view = reviewPriorityView(seller, options);
  const isKnown = Boolean(view?.priority);
  return {
    isFirst: isKnown && view.notes.includes('sanctions_match_first'), sum: isKnown ? row.priority.sum : 0,
    entry: {
      sellerId: row.seller_id, businessName: nameOf(row.business_name), signedUpAt: isoOf(row.created_at), simulated: row.simulated_mark === true,
      state: view?.state ?? 'not_assessed', renewed: view?.renewed ?? [], older: view?.older ?? [], group: isKnown ? view.priority : 'none',
      notes: isKnown ? view.notes.filter(n => ['sanctions_match_first', 'too_little_known'].includes(n)) : [],
      reasons: isKnown ? view.reasons.filter(r => r.side === 'against' && r.points > 0).slice(0, 2).map(r => r.code) : [],
    },
  };
}

/** @param {object} run the rest goes to reviewPriorityView: key
 *  @returns {Promise<{ sellers: object[], more: boolean, evaluationFailed: number }>} evaluationFailed: how many are not in the list for that reason;
 *   rejects when the question could not be answered; never an empty list instead */
export async function sellersToReview({ db, isPostgres = onPostgres, ...options }) {
  if (!isPostgres()) throw failed('not_postgres');
  const [rows, counted] = await Promise.all([db.raw(WAITING, [MAX_WAITING + 1]), db.raw(FAILED, [])]);
  const failedCount = countOf(counted);
  if (!Array.isArray(rows) || !rows.every(isRow) || failedCount === null) throw failed('not_the_query');
  const list = rows.slice(0, MAX_WAITING).map(r => entryOf(r, options));
  const placed = [...list].sort((a, b) => Number(b.isFirst) - Number(a.isFirst) || GROUPS.indexOf(a.entry.group) - GROUPS.indexOf(b.entry.group) || b.sum - a.sum); // a tie stays in the order of sign-up
  const placeOf = new Map(placed.map((item, i) => [item, i + 1]));
  return { sellers: list.map(item => ({ ...item.entry, place: placeOf.get(item) })), more: rows.length > MAX_WAITING, evaluationFailed: failedCount };
}
