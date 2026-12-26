// backend/services/seller-risk/links/store.js — the table seller_fingerprints (migration 034, plan S2 Task 2). Postgres only: the other
// backends swallow a failed statement and answer with none or with unfiltered rows, which would read as "no links". For the same reason
// every answer is checked against its question and one that was cut off is refused. Errors carry a code, never a value or the text of the
// database. Values that many sellers share are counted, their rows are not loaded.
import { isIsoTs } from '../../../agents/core/account-security/fields.js';
import { wasBlocked } from '../../business/seller-onboarding/decision-to-store.js';
import { onPostgres } from '../assess.js';
import { FINGERPRINT_RE } from './fingerprint.js';
import { MAX_SELLERS } from './groups.js';
import { detailsOf, KINDS } from './kinds.js';
import { byText, CROWD_LIMIT, isCrowd, isKind, isStrongKind, isText, linksOf } from './rules.js';

const TABLE = 'seller_fingerprints';
/** Of one save; a seller has about ten details. */
export const MAX_SAVED = 50;
/** Of one seller, old ones included. Who has more is read in part. */
export const MAX_OWN = 1000;
/** Of one answer about many sellers. */
export const MAX_ROWS = 20000;
/** Sellers that were never read are looked at up to this number. */
export const MAX_UNREAD = 100;

const failed = (code) => Object.assign(new Error(`seller_links_store: ${code}`), { code });
const refuse = (code) => { throw failed(code); };

const isPrint = (p) => isKind(p?.kind) && typeof p.fingerprint === 'string' && FINGERPRINT_RE.test(p.fingerprint);
const keyOf = ({ kind, fingerprint }) => `${kind}:${fingerprint}`;
const byKey = (a, b) => byText(keyOf(a), keyOf(b));
/** Each value once, sorted: two saves at a time then lock the rows in the same order. */
function valuesOf(list, max) {
  if (!Array.isArray(list) || !Array.from(list).every(isPrint)) refuse('input_invalid');
  const values = [...new Map(list.map(p => [keyOf(p), { kind: p.kind, fingerprint: p.fingerprint }])).values()].sort(byKey);
  return values.length > max ? refuse('input_invalid') : values;
}
const flat = (values) => values.flatMap(v => [v.kind, v.fingerprint]);
const marks = (n, mark) => Array(n).fill(mark).join(', ');

/** The last save of each seller that `source` names. */
const lastOf = (source) => `SELECT l.seller_id, MAX(l.last_seen_at) AS seen, MAX(l.ended_at) AS ended FROM ${TABLE} l WHERE l.seller_id IN (${source}) GROUP BY l.seller_id`;
/** In the newest save of this seller, and not ended since; the others were changed or taken away since. */
const IS_CURRENT = '(f.last_seen_at = t.seen AND (t.ended IS NULL OR t.seen > t.ended)) AS is_current';
const HELD = ['seller_id', 'kind', 'fingerprint', 'simulated', 'is_current'];
const LIVE = (alias) => `EXISTS (SELECT 1 FROM sellers g WHERE g.seller_id = ${alias}.seller_id)`;
const STRONG = Object.keys(KINDS).filter(isStrongKind).map(k => `'${k}'`).join(', ');

/** The values of n sellers, of each seller the first ones by `place`: current ones, then strong kinds, and of each kind the oldest and the
 *  newest before the middle ones. So neither many new values nor many old ones push a telling one out. */
const own = (n, more = '') => `WITH t AS (${lastOf(marks(n, '?'))}),
    r AS (SELECT f.seller_id, f.kind, f.fingerprint, f.simulated, ${IS_CURRENT},
        LEAST(ROW_NUMBER() OVER (PARTITION BY f.seller_id, f.kind ORDER BY f.first_seen_at, f.fingerprint),
          ROW_NUMBER() OVER (PARTITION BY f.seller_id, f.kind ORDER BY f.first_seen_at DESC, f.fingerprint DESC)) AS edge
      FROM ${TABLE} f JOIN t ON t.seller_id = f.seller_id),
    f AS (SELECT r.*, CAST(ROW_NUMBER() OVER (PARTITION BY r.seller_id
        ORDER BY r.is_current DESC, CASE WHEN r.kind IN (${STRONG}) THEN 0 ELSE 1 END, r.edge, r.kind, r.fingerprint) AS INTEGER) AS place FROM r)
    SELECT f.seller_id, f.kind, f.fingerprint, f.simulated, f.is_current, f.place, s.seller_id AS known${more}
    FROM f LEFT JOIN sellers s ON s.seller_id = f.seller_id WHERE f.place <= ? LIMIT ?`;
/** Counted up to one more than the limit, so that a value of thousands costs no more than any other. */
const HOLDERS = `(SELECT CAST(COUNT(*) AS INTEGER) FROM (SELECT 1 FROM ${TABLE} c WHERE c.kind = f.kind AND c.fingerprint = f.fingerprint AND c.simulated = f.simulated
      AND ${LIVE('c')} LIMIT ${CROWD_LIMIT + 1}) few) AS holders`;
/** Sellers that are gone, among all that have a value of the n sellers. */
const MISSING = (n) => `(SELECT CAST(COUNT(DISTINCT m.seller_id) AS INTEGER) FROM ${TABLE} m WHERE NOT ${LIVE('m')}
      AND (m.kind, m.fingerprint, m.simulated) IN (SELECT o.kind, o.fingerprint, o.simulated FROM ${TABLE} o WHERE o.seller_id IN (${marks(n, '?')}))) AS missing`;
const HAVE = (n) => `f.simulated = ? AND (f.kind, f.fingerprint) IN (VALUES ${marks(n, '(?, ?)')})`;

/** The sellers of one world without any fingerprint and without a finished assessment. Which ones have no fingerprint is found over the two
 *  keys alone; only those rows are opened (OFFSET 0 keeps the planner from opening all). */
const UNREAD = `WITH unread AS MATERIALIZED (SELECT s.seller_id FROM sellers s WHERE NOT EXISTS (SELECT 1 FROM ${TABLE} f WHERE f.seller_id = s.seller_id))
    SELECT x.seller_id, x.data FROM (SELECT u.seller_id, (SELECT g.data FROM sellers g WHERE g.seller_id = u.seller_id) AS data FROM unread u OFFSET 0) x
    WHERE x.data->'linkAssessment'->>'status' IS DISTINCT FROM 'done' AND CASE WHEN x.data->'simulated' = 'true' THEN 1 ELSE 0 END = ? LIMIT ?`;

const SQL = {
  unread: UNREAD,
  current: (n) => `WITH t AS (${lastOf(marks(n, '?'))}) SELECT f.seller_id, f.kind, f.fingerprint, f.simulated, ${IS_CURRENT}
    FROM ${TABLE} f JOIN t ON t.seller_id = f.seller_id WHERE f.last_seen_at = t.seen AND (t.ended IS NULL OR t.seen > t.ended) LIMIT ?`,
  // The mark of the platform was changed: all details of the seller go with it, also the old ones. They are new in that world, so the
  // backfill assesses those again who share them there.
  move: `UPDATE ${TABLE} SET simulated = ?, first_seen_at = ? WHERE seller_id = ? AND simulated <> ? AND last_seen_at <= ?`,
  save: (n) => `INSERT INTO ${TABLE} (seller_id, kind, fingerprint, first_seen_at, last_seen_at, simulated) VALUES ${marks(n, '(?, ?, ?, ?, ?, ?)')}
    ON CONFLICT (seller_id, kind, fingerprint) DO UPDATE SET first_seen_at = LEAST(${TABLE}.first_seen_at, EXCLUDED.first_seen_at),
      last_seen_at = GREATEST(${TABLE}.last_seen_at, EXCLUDED.last_seen_at),
      ended_at = CASE WHEN EXCLUDED.last_seen_at > ${TABLE}.ended_at THEN NULL ELSE ${TABLE}.ended_at END
    WHERE ${TABLE}.simulated = EXCLUDED.simulated`,
  // Details of a newer save stay open, and of several ends the latest counts. Known gap: a seller without any row leaves no trace of its
  // empty save, so an older save that arrives after it reads as current.
  end: `UPDATE ${TABLE} SET ended_at = GREATEST(ended_at, ?) WHERE seller_id = ? AND simulated = ? AND last_seen_at <= ?`,
  remove: `DELETE FROM ${TABLE} WHERE seller_id = ?`,
  own: own(1),
  ownOfMany: (n) => own(n, `, ${HOLDERS}, ${MISSING(n)}`),
  different: `SELECT f.kind, CAST(COUNT(*) AS INTEGER) AS different FROM ${TABLE} f WHERE f.seller_id = ? GROUP BY f.kind LIMIT ?`,
  counts: (n) => `SELECT f.kind, f.fingerprint, CAST(COUNT(s.seller_id) AS INTEGER) AS sellers FROM ${TABLE} f LEFT JOIN sellers s ON s.seller_id = f.seller_id
    WHERE ${HAVE(n)} GROUP BY f.kind, f.fingerprint LIMIT ?`,
  status: (n) => `SELECT s.seller_id, s.data->>'status' AS status, s.data->'blockedBefore' AS blocked_before FROM sellers s WHERE s.seller_id IN (${marks(n, '?')}) LIMIT ?`,
  missing: (n) => `SELECT CAST(COUNT(DISTINCT f.seller_id) AS INTEGER) AS missing FROM ${TABLE} f WHERE ${HAVE(n)} AND NOT ${LIVE('f')} LIMIT ?`,
  // wasBlocked in SQL, because a crowd is not loaded; the test compares the two
  blocked: (n) => `SELECT f.kind, f.fingerprint,
      MAX(CASE WHEN f.seller_id <> ? AND (s.data->>'status' = 'BLOCKED' OR s.data->'blockedBefore' = 'true') THEN 1 ELSE 0 END) AS blocked
    FROM ${TABLE} f LEFT JOIN sellers s ON s.seller_id = f.seller_id WHERE ${HAVE(n)} GROUP BY f.kind, f.fingerprint LIMIT ?`,
  holders: (n) => `WITH f AS (SELECT f.* FROM ${TABLE} f WHERE ${HAVE(n)}), t AS (${lastOf('SELECT f.seller_id FROM f')})
    SELECT f.seller_id, f.kind, f.fingerprint, f.simulated, ${IS_CURRENT}, s.data->>'status' AS status, s.data->'blockedBefore' AS blocked_before
    FROM f JOIN t ON t.seller_id = f.seller_id JOIN sellers s ON s.seller_id = f.seller_id LIMIT ?`,
};

const hasAll = (row, columns) => row !== null && typeof row === 'object' && columns.every(c => Object.hasOwn(row, c));
const isHeld = (r) => hasAll(r, HELD) && isText(r.seller_id) && isPrint(r) && typeof r.simulated === 'boolean' && typeof r.is_current === 'boolean';
/** Of a seller that exists, or of one that does not (known: null). */
const isOwn = (r) => isHeld(r) && Number.isSafeInteger(r.place) && r.place >= 1 && (r.known === null || r.known === r.seller_id);
const isFlag = (v) => v === 0 || v === 1;
const isCount = (v) => Number.isSafeInteger(v) && v >= 0;
const printOf = (r) => ({ kind: r.kind, fingerprint: r.fingerprint, current: r.is_current });

/** The one world of these rows; a seller that is both simulated and real cannot be judged. */
function worldOf(rows) {
  if (rows.some(r => r.simulated !== rows[0].simulated)) refuse('mixed_worlds');
  return rows[0]?.simulated;
}

/**
 * Sellers that do not exist any more count nowhere; every read says how many it met (`missing`).
 * @param {{ db: object, isPostgres?: () => boolean, limits?: { maxOwn?: number, maxRows?: number } }} options db: db_ops
 */
export function createLinkStore({ db, isPostgres = onPostgres, limits: { maxOwn = MAX_OWN, maxRows = MAX_ROWS } = {} }) {
  async function ask(method, sql, params) {
    if (!isPostgres()) refuse('not_postgres');
    try { return await db[method](sql, params); } catch (error) {
      throw failed(error?.code === '42P01' && String(error.message).includes(TABLE) ? 'migration_034_missing' : 'query_failed');
    }
  }
  /** The rows of a statement whose last parameter is its LIMIT: one more than allowed is asked for, to notice a cut. */
  async function rowsOf(sql, params, max, isRow) {
    const rows = await ask('raw', sql, [...params, max + 1]);
    if (!Array.isArray(rows)) refuse('not_the_query');
    if (rows.length > max) refuse('cut_off');
    return Array.from(rows).every(isRow) ? rows : refuse('not_the_query');
  }
  async function change(sql, params) {
    const changes = (await ask('run', sql, params))?.changes;
    return Number.isSafeInteger(changes) ? changes : refuse('not_the_query');
  }

  /** Every seller of this world with one of the values: rows with `blocked`. */
  async function holdersOf(values, simulated) {
    if (values.length === 0) return [];
    const asked = new Set(values.map(keyOf));
    const rows = await rowsOf(SQL.holders(values.length), [simulated, ...flat(values)], maxRows,
      r => isHeld(r) && hasAll(r, ['status', 'blocked_before']) && r.simulated === simulated && asked.has(keyOf(r)));
    return rows.map(r => ({ ...r, blocked: wasBlocked({ status: r.status, blockedBefore: r.blocked_before }) }));
  }
  /** How many sellers with one of the values are gone. */
  async function missingOf(values, simulated) {
    if (values.length === 0) return 0;
    const rows = await rowsOf(SQL.missing(values.length), [simulated, ...flat(values)], 1, r => isCount(r?.missing));
    return rows.length === 1 ? rows[0].missing : refuse('not_the_query');
  }
  const asOther = (r) => ({ sellerId: r.seller_id, simulated: r.simulated, blocked: r.blocked, fingerprints: [printOf(r)] });

  /**
   * list: the answer of fingerprintsOf. [] means that the seller has no details any more and ends all of them; null means that there is no
   * key, and is refused.
   * @returns {Promise<{ saved: number, ended?: number }>}
   */
  async function saveFingerprints(sellerId, list, { simulated, at } = {}) {
    if (list === null) refuse('key_missing');
    if (!isText(sellerId) || typeof simulated !== 'boolean' || !isIsoTs(at)) refuse('input_invalid');
    const values = valuesOf(list, MAX_SAVED);
    await change(SQL.move, [simulated, at, sellerId, simulated, at]);
    if (values.length === 0) return { saved: 0, ended: await change(SQL.end, [at, sellerId, simulated, at]) };
    const changes = await change(SQL.save(values.length), values.flatMap(v => [sellerId, v.kind, v.fingerprint, at, at, simulated]));
    // fewer: a newer save for the other world was in the way
    return changes === values.length ? { saved: changes } : refuse('not_saved');
  }

  /** What the last save of each of these sellers stated. @returns {Promise<Map<string, { kind, fingerprint, simulated }[]>>} without those who have none */
  async function currentOf(ids) {
    if (!Array.isArray(ids) || !Array.from(ids).every(isText)) refuse('input_invalid');
    if (ids.length === 0) return new Map();
    const asked = new Set(ids);
    const rows = await rowsOf(SQL.current(ids.length), ids, maxRows, r => isHeld(r) && r.is_current && asked.has(r.seller_id));
    return new Map([...Map.groupBy(rows, r => r.seller_id)].map(([id, held]) => [id, held.map(({ kind, fingerprint, simulated }) => ({ kind, fingerprint, simulated })).sort(byKey)]));
  }

  /**
   * How many sellers of this world have details to compare but were never read, so that nobody can find them. To be asked BEFORE looking for
   * others. Read is who has a fingerprint or a finished assessment; who states nothing comparable does not count.
   * @returns {Promise<{ count: number, more: boolean }>} more: only MAX_UNREAD candidates were looked at, there may be more
   */
  async function unreadSellers({ simulated } = {}) {
    if (typeof simulated !== 'boolean') refuse('input_invalid');
    const rows = await ask('raw', SQL.unread, [Number(simulated), MAX_UNREAD + 1]);
    if (!Array.isArray(rows) || rows.length > MAX_UNREAD + 1 || !Array.from(rows).every(r => isText(r?.seller_id) && r.data !== null && typeof r.data === 'object')) refuse('not_the_query');
    // only whether there are any: the readable values go nowhere
    return { count: rows.slice(0, MAX_UNREAD).filter(r => detailsOf(r.data).length > 0).length, more: rows.length > MAX_UNREAD };
  }

  /** To be called wherever a seller is deleted. */
  async function deleteFingerprints(sellerId) {
    if (!isText(sellerId)) refuse('input_invalid');
    return { deleted: await change(SQL.remove, [sellerId]) };
  }

  /**
   * @returns {Promise<{ own: { kind, fingerprint, current, simulated }[], different: object, partial: boolean, missing: number }>} own:
   *   current and old details, sorted; different: how many values of each kind there ever were; partial: there are more than `own` holds;
   *   missing: 1 when the seller does not exist
   */
  async function ownOf(sellerId) {
    if (!isText(sellerId)) refuse('input_invalid');
    const rows = await rowsOf(SQL.own, [sellerId, maxOwn + 1], maxOwn + 1, r => isOwn(r) && r.seller_id === sellerId);
    if (rows.length === 0 || rows.some(r => r.known === null)) return { own: [], different: {}, partial: false, missing: rows.length === 0 ? 0 : 1 };
    worldOf(rows);
    const kinds = await rowsOf(SQL.different, [sellerId], Object.keys(KINDS).length, r => isKind(r?.kind) && isCount(r.different));
    if (kinds.length === 0) refuse('not_the_query');
    return {
      own: rows.filter(r => r.place <= maxOwn).map(r => ({ ...printOf(r), simulated: r.simulated })).sort(byKey),
      different: Object.fromEntries(kinds.map(r => [r.kind, r.different])), partial: rows.some(r => r.place > maxOwn), missing: 0,
    };
  }

  /** One row for each of the values, no more and no less. They are stored, so one that nobody has is a wrong answer. */
  async function rowPerValue(sql, params, values, isRow) {
    const asked = new Set(values.map(keyOf));
    const rows = await rowsOf(sql, [...params, ...flat(values)], values.length, r => isPrint(r) && isRow(r) && asked.delete(keyOf(r)));
    return asked.size > 0 ? refuse('not_the_query') : new Map(rows.map(r => [keyOf(r), r]));
  }

  /** How many sellers of this world have each value, exactly, and for strong kinds whether another one than `sellerId` is blocked. The
   *  values must be stored (`own` of ownOf). @returns {Promise<{ counts: object[], missing: number }>} */
  async function countsOf(own, { simulated, sellerId } = {}) {
    const values = valuesOf(own, maxOwn);
    if (typeof simulated !== 'boolean' || !isText(sellerId)) refuse('input_invalid');
    if (values.length === 0) return { counts: [], missing: 0 };
    const counts = await rowPerValue(SQL.counts(values.length), [simulated], values, r => isCount(r.sellers));
    const strong = values.filter(v => isStrongKind(v.kind));
    const blocked = strong.length === 0 ? new Map() : await rowPerValue(SQL.blocked(strong.length), [sellerId, simulated], strong, r => isFlag(r.blocked));
    return {
      counts: values.map(v => ({ ...v, count: counts.get(keyOf(v)).sellers, ...(isStrongKind(v.kind) ? { blocked: blocked.get(keyOf(v)).blocked === 1 } : {}) })),
      missing: await missingOf(values, simulated),
    };
  }

  /**
   * The other sellers with one of the seller's values, as linksOf takes them; values over the crowd limit are left out. own, counts: of ownOf
   * and countsOf, the same that linksOf gets: with counts read twice a value could be a crowd here and none there, and its sellers would be
   * missing without a word. @returns {Promise<{ others: object[], missing: number }>}
   */
  async function othersSharing(sellerId, { simulated, own, counts } = {}) {
    if (!isText(sellerId) || typeof simulated !== 'boolean' || !Array.isArray(counts)) refuse('input_invalid');
    const values = valuesOf(own, maxOwn);
    if (own.some(p => p.simulated !== undefined && p.simulated !== simulated)) refuse('mixed_worlds');
    const counted = new Map(counts.map(c => [keyOf(c), c.count]));
    if (!values.every(v => isCount(counted.get(keyOf(v))))) refuse('input_invalid');
    const telling = values.filter(v => !isCrowd(v.kind, counted.get(keyOf(v))));
    const rows = await holdersOf(telling, simulated);
    const others = new Map();
    for (const r of rows.filter(o => o.seller_id !== sellerId)) {
      const held = others.get(r.seller_id);
      if (held) held.fingerprints.push(printOf(r)); else others.set(r.seller_id, asOther(r));
    }
    return {
      others: [...others.values()].sort((a, b) => byText(a.sellerId, b.sellerId)).map(o => ({ ...o, fingerprints: o.fingerprints.sort(byKey) })),
      missing: await missingOf(telling, simulated),
    };
  }

  /** The first details of everybody, as many as can have `maxRows` holders in all: a few sellers with very many details then take
   *  nothing from the others and no answer is cut off. */
  function affordable(rows) {
    const taken = new Set();
    let holders = 0;
    for (const r of rows.toSorted((a, b) => a.place - b.place || byText(a.seller_id, b.seller_id))) {
      if (taken.has(keyOf(r))) continue;
      if (holders + r.holders > maxRows) break;
      holders += r.holders;
      taken.add(keyOf(r));
    }
    return rows.filter(r => taken.has(keyOf(r)));
  }

  /** The links of many sellers of one world in two statements, as groupOf asks for them. The more sellers, the fewer details of each are
   *  read; `partial` says when that left some out. */
  async function neighbours(ids) {
    if (!Array.isArray(ids) || !Array.from(ids).every(isText) || ids.length > MAX_SELLERS) refuse('input_invalid');
    const sellers = [...new Set(ids)].sort(byText);
    if (sellers.length === 0) return { links: [], missing: 0, partial: false };
    const each = Math.max(1, Math.min(maxOwn, Math.floor(maxRows / sellers.length)));
    const asked = new Set(sellers);
    const all = await rowsOf(SQL.ownOfMany(sellers.length), [...sellers, ...sellers, each + 1], sellers.length * (each + 1), r => isOwn(r) && isCount(r.holders) && isCount(r.missing) && asked.has(r.seller_id));
    const missing = all[0]?.missing ?? 0;
    const known = all.filter(r => r.known !== null);
    const rows = known.filter(r => r.place <= each);
    if (rows.length === 0) return { links: [], missing, partial: false };
    const simulated = worldOf(rows);
    // crowd values make no link, so they are left out here
    const telling = rows.filter(r => !isCrowd(r.kind, r.holders));
    const useful = affordable(telling);
    const holders = Map.groupBy(await holdersOf([...new Map(useful.map(r => [keyOf(r), r])).values()].sort(byKey), simulated), keyOf);
    const links = [...Map.groupBy(useful, r => r.seller_id)].flatMap(([from, own]) => linksOf({
      sellerId: from, simulated, own: own.map(printOf),
      others: own.flatMap(r => holders.get(keyOf(r)) ?? []).map(asOther),
      // blocked is only for the notes on crowds, which are not used here
      counts: own.map(r => ({ kind: r.kind, fingerprint: r.fingerprint, count: r.holders, blocked: false })),
    }).links.map(link => ({ from, ...link })));
    return { links, missing, partial: rows.length < known.length || useful.length < telling.length };
  }

  /** The block status now, for whoever shows a stored assessment: a seller may have been blocked, or activated by a person, since.
   *  @returns {Promise<{ sellers: { sellerId: string, status: string|null, blocked: boolean }[], missing: number }>} missing: gone since */
  async function blockStatusOf(ids) {
    if (!Array.isArray(ids) || !Array.from(ids).every(isText) || ids.length > MAX_SELLERS) refuse('input_invalid');
    const wanted = new Set(ids);
    const count = wanted.size;
    if (count === 0) return { sellers: [], missing: 0 };
    const rows = await rowsOf(SQL.status(count), [...wanted], count, r => hasAll(r, ['seller_id', 'status', 'blocked_before']) && wanted.delete(r.seller_id));
    return {
      sellers: rows.map(r => ({ sellerId: r.seller_id, status: r.status, blocked: wasBlocked({ status: r.status, blockedBefore: r.blocked_before }) })).sort((a, b) => byText(a.sellerId, b.sellerId)),
      missing: count - rows.length,
    };
  }

  return { saveFingerprints, currentOf, unreadSellers, deleteFingerprints, ownOf, countsOf, othersSharing, neighbours, blockStatusOf };
}
