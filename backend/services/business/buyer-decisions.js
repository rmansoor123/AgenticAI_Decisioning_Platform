// backend/services/business/buyer-decisions.js — what a person decides about a buyer check or a return (buyer risk B3b-1): the decision with
// name, reason, status before and proposal of the agent, stored in one statement with the status, and the open cases of the row.
// Nobody gets a message and no money moves here. Links between buyers and the review priority (B3) and appeals (B4) are not part of it.
import { changeIfSame, dbLimit, isStuck, RequestError, rowData, setStatus, shown, within, withoutMark } from './buyer-requests.js';

export const REASON_MAX = 1000;
export const NAME_MAX = 100;
const CASES_MAX = 50;

/** What differs between the two tables. review: the status that keeps the row with a person; past: a status after which this page decides nothing. */
export const RETURN_KIND = Object.freeze({ kind: 'return', table: 'returns', idField: 'return_id', checkpoint: 'RETURNS_REVIEW', approve: 'APPROVED', refuse: 'DENIED', review: 'UNDER_REVIEW', past: ['RECEIVED', 'REFUNDED'], notFound: 'Record not found' });
export const BUYER_KIND = Object.freeze({ kind: 'buyer', table: 'buyer_checks', idField: 'check_id', checkpoint: 'BUYER_TRUST', approve: 'APPROVE', refuse: 'RESTRICT', review: 'FLAG', past: [], notFound: 'Buyer check not found' });

/** Postgres stores no zero character and no half of a character pair. */
const isStorable = (text) => text.isWellFormed() && ![...text].some(c => c < ' ' && !'\n\r\t'.includes(c));
function sentenceOf(body, name, most) {
  const value = typeof body[name] === 'string' ? body[name].trim() : '';
  if (!value || value.length > most || !isStorable(value)) throw new RequestError(`${name} is needed: a text of at most ${most} characters`);
  return value;
}
const isTextOrNull = (v) => v === null || typeof v === 'string';

/** The decision in a request, or null for the older body that has only a status. */
export function decisionIn(body, { approve, refuse, review }) {
  if (!['reason', 'reviewer', 'seen'].some(k => Object.hasOwn(body, k))) return null;
  const { status, seen } = body;
  if (![approve, refuse, review].includes(status)) throw new RequestError(`Invalid decision. Must be one of: ${approve}, ${refuse}, ${review}`);
  if (!seen || !isTextOrNull(seen.status) || !isTextOrNull(seen.updatedAt)) throw new RequestError('seen is needed: status and updatedAt of the row as the person saw it');
  return { status, seen: { status: seen.status, updatedAt: seen.updatedAt }, reason: sentenceOf(body, 'reason', REASON_MAX), reviewer: sentenceOf(body, 'reviewer', NAME_MAX) };
}

/** What a decision refers to: it counts only while the row still says the same. */
export const stateOf = (row) => ({ status: row.status ?? null, updatedAt: row.updatedAt ?? null });
/** yes, running (the agent still works) or past (the return went on, for example refunded). */
export function mayDecide(row, { past }) {
  if (row.status === 'EVALUATING' && !isStuck(row)) return 'running';
  return past.includes(row.status) ? 'past' : 'yes';
}
const REFUSED = { running: ['still_running', 'The agent still works on this. Nothing was changed'], past: ['past_decision', 'This return is already received or refunded. Nothing was changed'] };

/** The model got the device of the buyer and could repeat it. Up to three characters are no device, only a hole in every sentence. */
function withoutDevice(row, text) {
  const devices = [row.deviceFingerprint, row.stated?.deviceFingerprint].filter(d => typeof d === 'string' && d.length > 3);
  return devices.reduce((t, d) => t.replace(new RegExp(d.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&'), 'gi'), '[device, not shown]'), text);
}
/** What the agent proposed and why, or null. */
export function proposalOf(row) {
  const { decision, reasoning, evaluatedAt } = row.riskAssessment ?? {};
  if (typeof decision !== 'string') return null;
  return { decision, reasoning: typeof reasoning === 'string' ? withoutDevice(row, reasoning) : null, evaluatedAt: evaluatedAt ?? null };
}

export const decisionsOf = (row) => (Array.isArray(row.decisions) ? row.decisions : []);

/** -> { ids, more }: the cases of this row that are not resolved. */
export async function openCases(db, { checkpoint }, id) {
  const found = await within(dbLimit(), () => 'The cases could not be read in time', () => db.query('cases', "data->>'entityId' = ? AND data->>'checkpoint' = ? AND COALESCE(data->>'status', '') <> ?", [id, checkpoint, 'RESOLVED'], CASES_MAX + 1));
  return { ids: found.slice(0, CASES_MAX).map(r => rowData(r).caseId ?? r.case_id), more: found.length > CASES_MAX };
}

/** The case can be read by everybody, so it gets neither the name nor the reason, and no word about fraud. */
const resolved = (status) => (row, now) => (row.status === 'RESOLVED' ? row : { ...row, status: 'RESOLVED', resolution: 'DECIDED_BY_PERSON', decidedStatus: status, resolvedAt: now });

/**
 * After a decision -> { state, closed, open }. closed: all are closed; none: there was no open one; kept: the row stays with a person and so
 * does its case; failed: some are still open (`open`), or the cases could not be read (`open` null). It never throws: the decision is stored.
 */
async function settleCases(db, about, id, status) {
  let found;
  try { found = await openCases(db, about, id); } catch (error) {
    console.error(`[BuyerDecisions] The cases of ${id} could not be read:`, error.message);
    return { state: 'failed', closed: [], open: null };
  }
  if (!found.ids.length) return { state: 'none', closed: [], open: [] };
  if (status === about.review) return { state: 'kept', closed: [], open: found.ids };
  const [closed, open] = [[], []];
  for (const caseId of found.ids) {
    try { await changeIfSame(db, { table: 'cases', idField: 'case_id', id: caseId }, resolved(status)); closed.push(caseId); } catch (error) {
      console.error(`[BuyerDecisions] ${caseId} could not be closed:`, error.message);
      open.push(caseId);
    }
  }
  return { state: open.length || found.more ? 'failed' : 'closed', closed, open };
}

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
    return { ...(status === about.review ? stored : withoutMark(stored)), status, decisions: [...decisionsOf(stored), entry] };
  });
  return { ...shown(row), cases: await settleCases(db, about, id, status) };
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
