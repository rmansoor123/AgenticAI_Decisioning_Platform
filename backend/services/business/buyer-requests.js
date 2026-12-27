// backend/services/business/buyer-requests.js — what buyer trust and returns share: reading a request, lists, the limit per address, the
// stored decision, the case for a person. Statements of the caller stay statements.
import { randomUUID } from 'crypto';
import { SenderRateLimiter } from '../trust-safety/messaging/sender-rate-limiter.js';
import { idOf, isObject, readRows, rowData, threeWay, withoutDevices, wordOf } from '../../agents/specialized/buyer-checks.js';

export { readRows, rowData };

export class RequestError extends Error {
  /** codes: for the pages, which must tell apart refusals that have the same status. */
  constructor(message, status = 400, codes = undefined) { super(message); this.status = status; this.codes = codes; }
}
/** Answers a RequestError with its status, everything else with 500. */
export const handle = (fn) => async (req, res) => {
  try { await fn(req, res); } catch (error) {
    if (!res.headersSent) res.status(error instanceof RequestError ? error.status : 500).json({ success: false, error: error.message, codes: error.codes });
    else console.error('[BuyerRequests] After the answer:', error.message);
  }
};

const isGiven = (v) => v !== undefined && v !== null && v !== '';
/** A short text or undefined. */
export function textOf(body, name) {
  const value = body[name];
  if (!isGiven(value)) return undefined;
  if (typeof value !== 'string' || value.length > 200) throw new RequestError(`${name} must be a text of at most 200 characters`);
  return value.trim() || undefined;
}
export function idIn(body, name) {
  const id = textOf(body, name);
  if (id !== undefined && idOf(id) === null) throw new RequestError(`${name} is no id`);
  return id;
}
/** A number from 0, or undefined. The forms send some as texts. */
export function amountOf(body, name, { whole = false } = {}) {
  const value = body[name];
  if (!isGiven(value)) return undefined;
  const number = typeof value === 'number' ? value : typeof value === 'string' && /^\d+(\.\d+)?$/.test(value.trim()) ? Number(value) : NaN;
  if (!Number.isFinite(number) || number < 0 || (whole && !Number.isInteger(number))) throw new RequestError(`${name} must be a ${whole ? 'whole ' : ''}number that is not negative`);
  if (Number(number.toFixed(2)) !== number) throw new RequestError(`${name} can have at most two decimals`);
  return number;
}
export function flagOf(body, name) {
  const value = body[name];
  if (!isGiven(value)) return undefined;
  if (typeof value !== 'boolean') throw new RequestError(`${name} must be true or false`);
  return value;
}
export const bodyOf = (req) => { if (!isObject(req.body)) throw new RequestError('The request needs a JSON object'); return req.body; };

/** New checks and returns per address and minute, BUYER_IP_REQUESTS_PER_MINUTE, 0 switches the limit off. */
export function limitPerAddress() {
  const n = Number(process.env.BUYER_IP_REQUESTS_PER_MINUTE || 10);
  const limiter = new SenderRateLimiter({ perMinute: Number.isFinite(n) && n >= 0 ? n : 10 });
  return (req, res, next) => (limiter.tryAcquire(req.ip || req.socket?.remoteAddress || 'unknown') ? next()
    : res.status(429).json({ success: false, error: 'Too many requests from this address. Try again in a minute.' }));
}

const whole = (value, fallback) => { const n = Number.parseInt(value, 10); return Number.isFinite(n) && n >= 0 ? n : fallback; };
export const byNewest = (a, b) => (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0);
/** One page of the stored fields: filtered and sorted before it is cut. */
export function pageOf(rows, query, filters) {
  const wanted = filters.filter(f => query[f]);
  const found = rows.filter(r => wanted.every(f => r[f] === query[f])).sort(byNewest);
  const limit = Math.min(whole(query.limit, 50), 1000);
  const offset = whole(query.offset, 0);
  return { data: found.slice(offset, offset + limit).map(shown), pagination: { total: found.length, limit, offset } };
}

export const withoutDevice = (row) => withoutDevices([row.deviceFingerprint, row.stated?.deviceFingerprint]);
/** The texts of the agent without the device; the other fields are words of the platform. */
function textsWithoutDevice(row, texts) {
  const clean = withoutDevice(row);
  const { reasoning, pattern, riskFactors } = texts;
  return { ...texts, ...(reasoning && { reasoning: clean(reasoning) }), ...(pattern && { pattern: clean(pattern) }), ...(Array.isArray(riskFactors) && { riskFactors: riskFactors.map(clean) }) };
}

/**
 * What the service stores of a run. Approved is only a run that finished and says that no check is missing (approvalHold null); every other
 * answer goes to a person, and a refusal is a proposal. `record`: the row, whose device must not stand in the texts: they go into the row, the
 * case and the event.
 */
export function outcomeOf(run, { refuse, review }, record = {}) {
  const result = run?.result ?? {};
  const answer = result.recommendation || result.decision;
  const finished = result.success !== false && wordOf(answer) !== '';
  let decision = finished ? threeWay(answer, { refuse, review }) : review;
  const held = decision === 'APPROVE' && result.approvalHold !== null;
  if (held) decision = review;
  const score = result.overallRisk?.score ?? result.riskScore;
  const reasoning = !finished ? `The assessment was not finished${result.error ? ` (${result.error})` : ''}: a person has to look at it`
    : held ? result.approvalHold?.reason || 'The needed checks are not confirmed: a person has to look at it'
      : result.reasoning || answer?.reason || 'The agent gave no reason';
  return textsWithoutDevice(record, {
    decision,
    approved: decision === 'APPROVE',
    confidence: Number.isFinite(answer?.confidence) ? answer.confidence : null,
    riskScore: Number.isFinite(score) && score >= 0 && score <= 100 ? score : null,
    reasoning: decision === refuse ? `Proposed by the agent, a person decides. ${reasoning}` : reasoning,
    agentId: result.agentId,
    missingChecks: result.approvalHold?.missing ?? [],
    // a high score that rests on nothing that supports a refusal is no hurry
    urgent: result.refusalSupported !== false,
    pattern: typeof result.pattern === 'string' ? result.pattern : null,
    riskFactors: (Array.isArray(result.riskFactors) ? result.riskFactors : []).map(f => f.factor),
  });
}

/** Names the buyer. The seller stands beside it and not in `sellerId`, because everything that rates sellers counts the cases there. */
export async function openCase(db, { outcome, buyerId, sellerId, ...about }) {
  const caseId = `CASE-${randomUUID().substring(0, 8).toUpperCase()}`;
  const { decision, riskScore, reasoning, agentId, pattern = null, urgent = true } = outcome;
  await db.insert('cases', 'case_id', caseId, {
    caseId, ...about, subject: 'buyer', buyerId: buyerId ?? null, sellerId: null, relatedSellerId: sellerId ?? null, status: 'OPEN', decision, riskScore, reasoning, pattern, agentId,
    priority: urgent && riskScore >= 80 ? 'CRITICAL' : urgent && riskScore >= 60 ? 'HIGH' : 'MEDIUM', createdAt: new Date().toISOString(),
  });
  return caseId;
}

const running = new Map();
/** One change of a record after the other. Holds within this gateway process only. */
export async function oneAtATime(key, work) {
  const mine = (running.get(key) ?? Promise.resolve()).then(work);
  const settled = mine.catch(() => {});
  running.set(key, settled);
  try { return await mine; } finally { if (running.get(key) === settled) running.delete(key); }
}

/** How many queues are open. */
export const queues = () => running.size;

const limitOf = (name, usual, most) => { const ms = Number(process.env[name]); return Number.isFinite(ms) && ms > 0 ? Math.min(ms, most) : usual; };
/** How long a run may take: BUYER_RUN_TIMEOUT_MS, 10 minutes, because a local model needs up to 2 minutes for one answer. */
export const runLimit = () => limitOf('BUYER_RUN_TIMEOUT_MS', 600000, 3600000);
/** How long the database may take for one change: BUYER_DB_TIMEOUT_MS, 10 seconds. */
export const dbLimit = () => limitOf('BUYER_DB_TIMEOUT_MS', 10000, 60000);
/** Ends the waiting, not the work: `late.expired` tells the work that nobody waits any more, so it must write nothing. */
export async function within(ms, message, work) {
  const late = { expired: false };
  let timer;
  const limit = new Promise((_, reject) => { timer = setTimeout(() => { late.expired = true; reject(new RequestError(message(), 503)); }, ms); });
  try { return await Promise.race([work(late), limit]); } finally { clearTimeout(timer); }
}
/** The run of an agent. It never throws and always ends; a failure is an answer that nobody approved. */
export async function runOf(start) {
  try { return await within(runLimit(), () => 'the time limit was reached', start); } catch (error) { return { result: { success: false, error: error.message } }; }
}
/**
 * For money: when the database does not answer, the lock stays, because the write may still arrive. The request and those that wait answer 503.
 * `work` must check `late.expired` before it writes, so that those that waited are never carried out.
 */
export function onceAtATime(key, work) {
  let started = false;
  const message = () => (started ? 'The database did not answer in time. The refund may still be paid: look at the payment before you try again' : 'An earlier refund of this payment is not finished. Nothing was refunded by this request');
  return within(dbLimit(), message, late => oneAtATime(key, () => { started = true; return work(late); }));
}

/** The stored fields as everybody may read them: without the device and without the decisions (names and reasons), and with `stuck` when a run did not end, as after a restart. */
export function shown(row) {
  const { deviceFingerprint: _device, decisions: _decisions, stated, ...rest } = row;
  const { deviceFingerprint: _stated, ...others } = stated ?? {};
  // rows of before B3b-1 can hold the device in a text of the agent
  return { ...textsWithoutDevice(row, rest), ...(rest.riskAssessment && { riskAssessment: textsWithoutDevice(row, rest.riskAssessment) }), ...(stated && { stated: others }), ...(isStuck(row) && { stuck: true }) };
}
export const isStuck = (row) => row.status === 'EVALUATING' && !(Date.now() - Date.parse(row.createdAt) <= runLimit() + 60000);

/**
 * Reads a row and writes `change(row)`, in one statement that does nothing when status or updatedAt are no longer those that were read. So a
 * write that arrives after the time limit overwrites nobody, also not from another gateway. Works on Postgres and SQLite.
 */
export const changeIfSame = (db, { table, idField, id, notFound = `${id} is no longer stored` }, change) => oneAtATime(`${table}:${id}`, () =>
  within(dbLimit(), () => 'The database did not answer in time; the change may still arrive', async (late) => {
    for (let i = 0; i < 3; i++) {
      const stored = await db.getById(table, idField, id);
      if (late.expired) return null;
      if (!stored) throw new RequestError(notFound, 404);
      const row = rowData(stored);
      const now = new Date().toISOString();
      const data = { ...change(row, now), updatedAt: now };
      const answer = await db.run(`UPDATE ${table} SET data = ?, updated_at = ? WHERE ${idField} = ? AND COALESCE(data->>'status', '') = ? AND COALESCE(data->>'updatedAt', '') = ?`,
        [JSON.stringify(data), now, id, String(row.status ?? ''), String(row.updatedAt ?? '')]);
      if (answer?.changes > 0) return data;
    }
    throw new RequestError(`${id} could not be changed, or somebody else changed it at the same time. Read it again`, 409);
  }));
export const withoutMark = ({ caseMissing: _mark, ...row }) => row;

const CASES_MAX = 50;
const BY_PERSON = 'DECIDED_BY_PERSON';
const OF_ROW = "data->>'entityId' = ? AND data->>'checkpoint' = ?";
/** -> { ids, more }: the cases of this row that are not resolved. */
export async function openCases(db, { checkpoint }, id, ms = dbLimit()) {
  const found = await within(ms, () => 'The cases could not be read in time', () => db.query('cases', `${OF_ROW} AND COALESCE(data->>'status', '') <> ?`, [id, checkpoint, 'RESOLVED'], CASES_MAX + 1));
  return { ids: found.slice(0, CASES_MAX).map(r => rowData(r).caseId ?? r.case_id), more: found.length > CASES_MAX };
}
const isByPerson = (row) => row.status === 'RESOLVED' && row.resolution === BY_PERSON;
/** The case can be read by everybody, so it gets neither the name nor the reason, and no word about fraud. One that was closed in the case queue stays as it is. */
const resolved = (status) => (row, now) => (row.status === 'RESOLVED' && !isByPerson(row) ? row : { ...row, status: 'RESOLVED', resolution: BY_PERSON, decidedStatus: status, resolvedAt: now });
const reopened = (row) => {
  if (!isByPerson(row)) return row;
  const { resolution: _resolution, decidedStatus: _status, resolvedAt: _at, ...rest } = row;
  return { ...rest, status: 'OPEN' };
};

/** Brings the cases of a row to what its status says, within `left()` milliseconds. */
async function casesAsStatus(db, kind, id, { status }, left) {
  const change = (caseId, to) => within(left(), () => 'the time for all cases was over', () => changeIfSame(db, { table: 'cases', idField: 'case_id', id: caseId }, to));
  const byPerson = async () => (await within(left(), () => 'The cases could not be read in time', () => db.query('cases', `${OF_ROW} AND data->>'status' = ? AND data->>'resolution' = ?`, [id, kind.checkpoint, 'RESOLVED', BY_PERSON], CASES_MAX))).map(rowData);
  const found = await openCases(db, kind, id, left());
  if (kind.waiting.includes(status)) {
    if (found.ids.length) return { state: 'kept', closed: [], open: found.ids };
    const [last] = (await byPerson()).sort((a, b) => (Date.parse(b.resolvedAt) || 0) - (Date.parse(a.resolvedAt) || 0));
    const row = last && await change(last.caseId, reopened);
    return row && row.status !== 'RESOLVED' ? { state: 'reopened', closed: [], open: [last.caseId] } : { state: 'none', closed: [], open: [] };
  }
  const [closed, open] = [[], []];
  for (const caseId of found.ids) {
    try {
      if (left() <= 0) throw new Error('the time for all cases was over');
      await change(caseId, resolved(status)); closed.push(caseId);
    } catch (error) {
      console.error(`[BuyerRequests] ${caseId} could not be closed:`, error.message);
      open.push(caseId);
    }
  }
  // cases that an earlier decision closed name the last one
  if (left() > 0) for (const c of await byPerson()) if (c.decidedStatus !== status) await change(c.caseId, resolved(status));
  return { state: open.length || found.more ? 'failed' : closed.length ? 'closed' : 'none', closed, open };
}

/**
 * After a decision, `row` as it was stored -> { state, closed, open }. closed: all are closed; none: there was no open one; kept: the row stays
 * with a person and so does its case; reopened: the same, and its case had been closed by a decision; failed: some are still open (`open`), or
 * the cases could not be read (`open` null). It never throws: the decision is stored. Two people can decide one after the other: the row is read
 * again at the end, so whoever writes last leaves the cases as the last decision says, also from another gateway.
 */
export async function settleCases(db, kind, id, row) {
  const end = performance.now() + dbLimit();
  const left = () => end - performance.now();
  let answer = { state: 'failed', closed: [], open: null };
  try {
    for (let i = 0; i < 5; i++) {
      const before = answer.closed;
      answer = await casesAsStatus(db, kind, id, row, left);
      if (answer.state === 'none' && before.length && !kind.waiting.includes(row.status)) answer = { ...answer, state: 'closed', closed: before };
      const stored = await within(left(), () => 'The row could not be read again in time', () => db.getById(kind.table, kind.idField, id));
      if (!stored || rowData(stored).status === row.status) break;
      row = rowData(stored);
    }
  } catch (error) { console.error(`[BuyerRequests] The cases of ${id}:`, error.message); }
  return answer;
}

const TRIES = 3;
/** Each try has an id of its own: a late one can give a second case, but it never overwrites a case that a person already works on. */
async function openCaseSurely(db, about) {
  for (let i = 1; ; i++) {
    try { return await within(dbLimit(), () => 'the database did not answer in time', () => openCase(db, about)); } catch (error) {
      if (i === TRIES) throw error;
      await new Promise(r => setTimeout(r, 100 * i));
    }
  }
}

/**
 * Writes the result into the row and keeps a status that a person set in the meantime. Everything that is not approved, and every result that
 * cannot be written, gets a case. Until the case is there the row says caseMissing.
 */
export async function settle(db, { kind, id, outcome, status, review, fields, about }) {
  const where = { table: kind.table, idField: kind.idField, id };
  let decidedByPerson = false;
  let failed = null;
  try {
    await changeIfSame(db, where, (row) => {
      decidedByPerson = row.status !== 'EVALUATING';
      return { ...row, ...fields, ...(!decidedByPerson && { status, ...(!outcome.approved && { caseMissing: true }) }) };
    });
  } catch (error) { failed = error; }
  if (!failed && (outcome.approved || decidedByPerson)) return;
  // a person can decide while the case is being opened, and did not see it then
  const closeIfDecided = async (row) => { if (row && !kind.waiting.includes(row.status)) await settleCases(db, kind, id, row); };
  const forPerson = failed ? { ...outcome, decision: outcome.approved ? review : outcome.decision, reasoning: `The result could not be stored (${failed.message}): a person has to look at it. The agent said: ${outcome.reasoning}` } : outcome;
  try { await openCaseSurely(db, { ...about, outcome: forPerson }); } catch (error) {
    if (failed) await changeIfSame(db, where, row => (row.status === 'EVALUATING' ? { ...row, caseMissing: true } : row)).catch(() => {});
    throw new Error([failed?.message, `no case could be opened: ${error.message}`].filter(Boolean).join('; '));
  }
  if (failed) {
    // the new updatedAt makes the late write do nothing: the row stays open beside its case
    await closeIfDecided(await changeIfSame(db, where, withoutMark).catch(() => null));
    throw failed;
  }
  await closeIfDecided(await changeIfSame(db, where, withoutMark).catch(error => { console.error(`[BuyerRequests] ${id} has a case, but is still marked as without one:`, error.message); return null; }));
}
/** Sets the status alone, without a name or a reason; what a person decides on a page goes through buyer-decisions.js. statusAt: a decision
 *  has the same time, so a status that was set in this way can be told from one that a person decided. */
export const setStatus = async (db, { status, ...where }) => shown(await changeIfSame(db, where, (row, now) => ({ ...withoutMark(row), status, statusAt: now })));
export async function changeRow(db, table, idField, id, data) {
  const answer = await db.update(table, idField, id, data);
  if (!(answer?.changes > 0)) throw new RequestError(`Nothing was changed: ${id} was not found`, 404);
}

/** Nobody reads the answer any more: the signal of a request that ended or that the browser closed. */
export function goneOf(res) {
  const gone = new AbortController();
  res.once('close', () => gone.abort());
  return gone.signal;
}
export function announce(type, data) {
  import('../../gateway/websocket/event-bus.js')
    .then(({ getEventBus }) => getEventBus().publish(type, { ...data, timestamp: new Date().toISOString() })).catch(() => {});
}
