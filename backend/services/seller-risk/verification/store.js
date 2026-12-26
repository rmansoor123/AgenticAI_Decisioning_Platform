// backend/services/seller-risk/verification/store.js — the table seller_verifications (migration 035, seller verification Task 2). Postgres only,
// like links/store.js: the other backends swallow a failed statement. Whoever may start, read or store an answer is decided by one
// statement each, never by a look before it, because the gateway and the command run beside each other. Errors carry a code only.
import { isIsoTs } from '../../../agents/core/account-security/fields.js';
import { onPostgres } from '../assess.js';

const TABLE = 'seller_verifications';
export const CHECK_NAMES = Object.freeze(['identity', 'bank']);
/** Of one answer; refresh takes the next ones when it is run again. */
export const MAX_OPEN = 500;
/** Finished requests of one seller that are looked at: findings first, then what a live provider said, each the newest first. */
export const MAX_LATEST = 50;

const failed = (code) => Object.assign(new Error(`seller_verifications_store: ${code}`), { code });
const refuse = (code) => { throw failed(code); };

const COLUMNS = ['id', 'seller_id', 'check_name', 'provider', 'provider_ref', 'link_box', 'state', 'started_at', 'answered_at', 'expires_at', 'bound', 'result', 'live', 'code', 'cleanup'];
const SELECT = `SELECT ${COLUMNS.join(', ')} FROM ${TABLE}`;
const TIME = 'CAST(? AS TIMESTAMPTZ)', TEXT = 'CAST(? AS TEXT)', JSON_ = 'CAST(? AS JSONB)', FLAG = 'CAST(? AS BOOLEAN)', INT = 'CAST(? AS INTEGER)';
const HELD = `id = ? AND claim_id = ?`;
const FREE = 'claim_id = NULL, claimed_until = NULL';

const SQL = {
  // Two starts at once see the same number of starts and want the same slot; the unique index gives it to one, the other looks again.
  // A lock in the statement would not do: what the statement sees is fixed before it waits.
  reserve: `INSERT INTO ${TABLE} (id, seller_id, check_name, provider, state, started_at, started_day, day_slot, expires_at, bound, live)
    SELECT ${TEXT}, ${TEXT}, ${TEXT}, ${TEXT}, 'reserved', ${TIME}, ${TEXT}, d.used + 1, ${TIME}, ${JSON_}, ${FLAG}
    FROM (SELECT COALESCE(MAX(t.day_slot), 0) AS used FROM ${TABLE} t WHERE t.started_day = ?) d WHERE d.used < ${INT}
    ON CONFLICT DO NOTHING`,
  used: `SELECT CAST(COUNT(*) AS INTEGER) AS started, CAST(COALESCE(MAX(day_slot), 0) AS INTEGER) AS used FROM ${TABLE} WHERE started_day = ?`,
  openFor: `${SELECT} WHERE seller_id = ? AND check_name = ? AND state <> 'finished' LIMIT 2`,
  setStarted: `UPDATE ${TABLE} SET state = 'open', provider_ref = ?, link_box = ?, expires_at = ${TIME} WHERE id = ? AND state = 'reserved'`,
  finish: `UPDATE ${TABLE} SET state = 'finished', answered_at = ${TIME}, code = ?, link_box = NULL, ${FREE} WHERE id = ? AND state <> 'finished'`,
  endLost: `UPDATE ${TABLE} SET state = 'finished', answered_at = ${TIME}, code = 'start_lost' WHERE state = 'reserved' AND expires_at <= ${TIME}`,
  claim: `UPDATE ${TABLE} SET claim_id = ?, claimed_until = ${TIME} WHERE id = ? AND state = ? AND (claimed_until IS NULL OR claimed_until <= ${TIME}) RETURNING ${COLUMNS.join(', ')}`,
  release: `UPDATE ${TABLE} SET ${FREE} WHERE ${HELD}`,
  saveAnswer: `UPDATE ${TABLE} SET state = 'finished', answered_at = ${TIME}, result = ${JSON_}, live = ${FLAG}, code = ?, cleanup = ?, link_box = CASE WHEN ${FLAG} THEN link_box ELSE NULL END, ${FREE}
    WHERE ${HELD} AND state = 'open'`,
  saveCleanup: `UPDATE ${TABLE} SET cleanup = ?, link_box = CASE WHEN ${FLAG} THEN link_box ELSE NULL END, ${FREE} WHERE ${HELD} AND state = 'finished'`,
  byRef: `${SELECT} WHERE provider = ? AND provider_ref = ? LIMIT 2`,
  open: `${SELECT} WHERE state = 'open' ORDER BY started_at, id LIMIT ?`,
  cleanups: `${SELECT} WHERE state = 'finished' AND link_box IS NOT NULL ORDER BY answered_at, id LIMIT ?`,
  untold: `${SELECT} WHERE state = 'finished' AND result IS NOT NULL AND told_at IS NULL ORDER BY answered_at, id LIMIT ?`,
  setTold: `UPDATE ${TABLE} SET told_at = ${TIME} WHERE id = ? AND told_at IS NULL`,
  // Mostly none: an answer of an earlier key, of other details or before a newer one is given each time, and then found not to count.
  lacking: `SELECT DISTINCT v.seller_id FROM ${TABLE} v JOIN sellers s ON s.seller_id = v.seller_id
    WHERE v.seller_id > ? AND v.state = 'finished' AND v.told_at IS NOT NULL AND v.result->>'outcome' IN ('confirmed', 'contradicted') AND s.data->'honestAssessment' IS NOT NULL
    AND NOT COALESCE(s.data->'honestAssessment'->'verification'->'results' @> jsonb_build_array(v.result), FALSE) ORDER BY v.seller_id LIMIT ?`,
  // a start that led nowhere has no result and asked nobody
  newest: `${SELECT} WHERE seller_id = ? AND check_name = ? AND (state <> 'finished' OR result IS NOT NULL) ORDER BY started_at DESC, day_slot DESC LIMIT 1`,
  latest: `${SELECT} WHERE seller_id = ? AND state = 'finished' AND result IS NOT NULL
    ORDER BY CASE WHEN result->>'outcome' IN ('confirmed', 'contradicted') THEN 0 ELSE 1 END, live DESC, started_at DESC, day_slot DESC LIMIT ?`,
};

const isText = (v, max = 300) => typeof v === 'string' && v.trim() !== '' && v.length <= max;
const isUuid = (v) => typeof v === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(v);
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isCode = (v) => typeof v === 'string' && /^\w{1,40}$/.test(v);
const isCodeOrNull = (v) => v === null || isCode(v);
const need = (...conditions) => { if (!conditions.every(Boolean)) refuse('input_invalid'); };
const dayOf = (at) => at.slice(0, 10);

const iso = (v) => (v === null ? null : new Date(v).toISOString());
const isRow = (r) => isObject(r) && COLUMNS.every(c => Object.hasOwn(r, c)) && isText(r.id) && isText(r.seller_id) && CHECK_NAMES.includes(r.check_name) && typeof r.live === 'boolean' && isObject(r.bound);
const asRequest = (r) => ({
  id: r.id, sellerId: r.seller_id, check: r.check_name, provider: r.provider, ref: r.provider_ref, box: r.link_box, state: r.state, startedAt: iso(r.started_at), answeredAt: iso(r.answered_at),
  expiresAt: iso(r.expires_at), bound: r.bound, result: r.result, live: r.live, code: r.code, cleanup: r.cleanup,
});

/** @param {{ db: object, isPostgres?: () => boolean }} options db: db_ops */
export function createVerificationStore({ db, isPostgres = onPostgres }) {
  async function ask(method, sql, params) {
    if (!isPostgres()) refuse('not_postgres');
    try { return await db[method](sql, params); } catch (error) {
      throw failed(error?.code === '42P01' && String(error.message).includes(TABLE) ? 'migration_035_missing' : 'query_failed');
    }
  }
  async function rowsOf(sql, params, isMine = () => true) {
    const rows = await ask('raw', sql, params);
    return Array.isArray(rows) && rows.every(r => isRow(r) && isMine(r)) ? rows.map(asRequest) : refuse('not_the_query');
  }
  async function change(sql, params) {
    const changes = (await ask('run', sql, params))?.changes;
    return Number.isSafeInteger(changes) ? changes : refuse('not_the_query');
  }
  async function dayUse(day) {
    const rows = await ask('raw', SQL.used, [day]);
    const row = Array.isArray(rows) && rows.length === 1 ? rows[0] : null;
    return Number.isSafeInteger(row?.started) && Number.isSafeInteger(row.used) ? row : refuse('not_the_query');
  }

  /** The request that still blocks a new one, reserved or open. */
  async function openFor(sellerId, check) {
    need(isText(sellerId), CHECK_NAMES.includes(check));
    return (await rowsOf(SQL.openFor, [sellerId, check], r => r.seller_id === sellerId && r.check_name === check))[0] ?? null;
  }

  /** Before anybody is asked. endsAt: when the reservation ends by itself. Every reservation of a UTC day counts against the limit, also one
   *  that led nowhere. @returns {Promise<'reserved'|'open_request'|'daily_limit'>} */
  async function reserve({ id, sellerId, check, provider, at, endsAt, bound, live, dailyLimit }) {
    need(isUuid(id), isText(sellerId), CHECK_NAMES.includes(check), isText(provider), isIsoTs(at), isIsoTs(endsAt), isObject(bound), typeof live === 'boolean', Number.isSafeInteger(dailyLimit));
    // each turn that finds its slot taken means that another start got through, so there are never more turns than starts allowed
    for (let turn = 0; turn <= Math.max(0, dailyLimit); turn++) {
      if (await change(SQL.reserve, [id, sellerId, check, provider, at, dayOf(at), endsAt, JSON.stringify(bound), live, dayOf(at), dailyLimit]) === 1) return 'reserved';
      if (await openFor(sellerId, check)) return 'open_request';
      if ((await dayUse(dayOf(at))).used >= dailyLimit) return 'daily_limit';
    }
    return refuse('not_reserved');
  }

  /** The provider was asked. ref: never a link token itself. */
  async function setStarted(id, { ref, box, expiresAt }) {
    need(isUuid(id), isText(ref), !String(ref).startsWith('link-'), box === null || isText(box, 2000), isIsoTs(expiresAt));
    if (await change(SQL.setStarted, [ref, box, expiresAt, id]) !== 1) refuse('not_reserved');
  }
  /** A start that led nowhere. Its reference may have been saved without a reply, so an open request ends too. */
  async function finish(id, { at, code }) {
    need(isUuid(id), isIsoTs(at), isCode(code));
    return await change(SQL.finish, [at, code, id]) === 1;
  }
  /** Reservations whose process ended before the provider had answered. @returns {Promise<number>} */
  async function endLost(at) {
    need(isIsoTs(at));
    return change(SQL.endLost, [at, at]);
  }

  /** The right to read the answer (state open) or to clean up after it (finished), for one holder until `until`. @returns the request as it is now, or null */
  async function claim(id, { claimId, at, until, state }) {
    need(isUuid(id), isText(claimId), isIsoTs(at), isIsoTs(until), ['open', 'finished'].includes(state));
    return (await rowsOf(SQL.claim, [claimId, until, id, state, at], r => r.id === id))[0] ?? null;
  }
  const release = async (id, claimId) => await change(SQL.release, [id, claimId]) === 1;
  /** Only the holder can. @returns {Promise<boolean>} false: somebody else holds it, or it is answered */
  async function saveAnswer(id, claimId, { at, result, live, code = null, cleanup = null, keepBox = false }) {
    need(isIsoTs(at), isObject(result), typeof live === 'boolean', isCodeOrNull(code), isCodeOrNull(cleanup), typeof keepBox === 'boolean');
    return await change(SQL.saveAnswer, [at, JSON.stringify(result), live, code, cleanup, keepBox, id, claimId]) === 1;
  }
  async function saveCleanup(id, claimId, { cleanup, keepBox }) {
    need(isCodeOrNull(cleanup), typeof keepBox === 'boolean');
    return await change(SQL.saveCleanup, [cleanup, keepBox, id, claimId]) === 1;
  }

  async function findByRef(provider, ref) {
    need(isText(provider), isText(ref));
    return (await rowsOf(SQL.byRef, [provider, ref], r => r.provider === provider && r.provider_ref === ref))[0] ?? null;
  }
  const openRequests = () => rowsOf(SQL.open, [MAX_OPEN], r => r.state === 'open');
  /** Finished, but something is left at the provider that can still be removed. */
  const openCleanups = () => rowsOf(SQL.cleanups, [MAX_OPEN], r => r.state === 'finished' && r.link_box !== null);
  /** Answered, but nobody was told yet. */
  const untold = () => rowsOf(SQL.untold, [MAX_OPEN], r => r.state === 'finished' && isObject(r.result));
  /** Sellers with a finding that was told but is not in their honest assessment: MAX_OPEN of them, from the one after `after` on. */
  async function lacking(after) {
    need(typeof after === 'string');
    const rows = await ask('raw', SQL.lacking, [after, MAX_OPEN]);
    return Array.isArray(rows) && rows.every(r => isText(r?.seller_id) && Object.keys(r).length === 1) ? rows.map(r => r.seller_id) : refuse('not_the_query');
  }
  async function setTold(id, at) {
    need(isUuid(id), isIsoTs(at));
    return await change(SQL.setTold, [at, id]) === 1;
  }
  /** How many were started on the UTC day of `at`. */
  async function startedToday(at) {
    need(isIsoTs(at));
    return (await dayUse(dayOf(at))).started;
  }
  /** The answered requests of a seller, in the order of MAX_LATEST, so that no finding is lost behind many answers without one. */
  async function latestFor(sellerId) {
    need(isText(sellerId));
    return rowsOf(SQL.latest, [sellerId, MAX_LATEST], r => r.seller_id === sellerId && r.state === 'finished' && isObject(r.result));
  }

  /** The last request of a check that reached the seller or is about to, whatever became of it. */
  async function newestFor(sellerId, check) {
    need(isText(sellerId), CHECK_NAMES.includes(check));
    return (await rowsOf(SQL.newest, [sellerId, check], r => r.seller_id === sellerId && r.check_name === check))[0] ?? null;
  }

  return { reserve, setStarted, finish, endLost, claim, release, saveAnswer, saveCleanup, openFor, findByRef, openRequests, openCleanups, untold, lacking, setTold, startedToday, latestFor, newestFor };
}
