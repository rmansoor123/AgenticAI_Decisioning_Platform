// backend/services/seller-risk/links/store.js — the table seller_fingerprints (migration 034, plan S2 Task 2). Postgres only: the other
// backends swallow a failed statement and answer with none or with unfiltered rows, which would read as "no links". For the same reason
// every answer is checked against its question and one that was cut off is refused. Errors carry a code, never a value or the text of the
// database. Values that many sellers share are counted, their rows are not loaded.
import { isIsoTs } from '../../../agents/core/account-security/fields.js';
import { wasBlocked } from '../../business/seller-onboarding/decision-to-store.js';
import { onPostgres } from '../assess.js';
import { FINGERPRINT_RE } from './fingerprint.js';
import { MAX_SELLERS } from './groups.js';
import { byText, CROWD_LIMIT, isCrowd, isKind, isStrongKind, isText, linksOf } from './rules.js';

const TABLE = 'seller_fingerprints';
/** Of one save; a seller has about ten details. */
export const MAX_SAVED = 50;
/** Of one seller, old ones included. */
export const MAX_OWN = 200;
/** Of one answer about many sellers. */
export const MAX_ROWS = 20000;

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

/** Seen at the last time that details of this seller were saved; the others were changed since. */
const IS_CURRENT = `(f.last_seen_at = (SELECT MAX(n.last_seen_at) FROM ${TABLE} n WHERE n.seller_id = f.seller_id)) AS is_current`;
/** Counted up to one more than the limit, so that a value of thousands costs no more than any other. */
const HOLDERS = `(SELECT CAST(COUNT(*) AS INTEGER) FROM (SELECT 1 FROM ${TABLE} c WHERE c.kind = f.kind AND c.fingerprint = f.fingerprint AND c.simulated = f.simulated LIMIT ${CROWD_LIMIT + 1}) few) AS holders`;
const HELD = ['seller_id', 'kind', 'fingerprint', 'simulated', 'is_current'];
const COLUMNS = `f.seller_id, f.kind, f.fingerprint, f.simulated, ${IS_CURRENT}`;

const SQL = {
  save: (n) => `INSERT INTO ${TABLE} (seller_id, kind, fingerprint, first_seen_at, last_seen_at, simulated) VALUES ${marks(n, '(?, ?, ?, ?, ?, ?)')}
    ON CONFLICT (seller_id, kind, fingerprint) DO UPDATE SET first_seen_at = LEAST(${TABLE}.first_seen_at, EXCLUDED.first_seen_at),
      last_seen_at = GREATEST(${TABLE}.last_seen_at, EXCLUDED.last_seen_at)
    WHERE ${TABLE}.simulated = EXCLUDED.simulated`,
  remove: `DELETE FROM ${TABLE} WHERE seller_id = ?`,
  own: `SELECT ${COLUMNS} FROM ${TABLE} f WHERE f.seller_id = ? LIMIT ?`,
  ownOfMany: (n) => `SELECT ${COLUMNS}, ${HOLDERS} FROM ${TABLE} f WHERE f.seller_id IN (${marks(n, '?')}) LIMIT ?`,
  counts: (n) => `SELECT f.kind, f.fingerprint, CAST(COUNT(*) AS INTEGER) AS sellers FROM ${TABLE} f
    WHERE f.simulated = ? AND (f.kind, f.fingerprint) IN (VALUES ${marks(n, '(?, ?)')}) GROUP BY f.kind, f.fingerprint LIMIT ?`,
  // wasBlocked in SQL, because a crowd is not loaded; the test compares the two
  blocked: (n) => `SELECT f.kind, f.fingerprint,
      MAX(CASE WHEN f.seller_id <> ? AND (s.data->>'status' = 'BLOCKED' OR s.data->'blockedBefore' = 'true') THEN 1 ELSE 0 END) AS blocked,
      MAX(CASE WHEN f.seller_id <> ? AND s.seller_id IS NULL THEN 1 ELSE 0 END) AS missing
    FROM ${TABLE} f LEFT JOIN sellers s ON s.seller_id = f.seller_id
    WHERE f.simulated = ? AND (f.kind, f.fingerprint) IN (VALUES ${marks(n, '(?, ?)')}) GROUP BY f.kind, f.fingerprint LIMIT ?`,
  holders: (n) => `SELECT ${COLUMNS}, s.seller_id AS known, s.data->>'status' AS status, s.data->'blockedBefore' AS blocked_before
    FROM ${TABLE} f LEFT JOIN sellers s ON s.seller_id = f.seller_id
    WHERE f.simulated = ? AND (f.kind, f.fingerprint) IN (VALUES ${marks(n, '(?, ?)')}) LIMIT ?`,
};

const hasAll = (row, columns) => row !== null && typeof row === 'object' && columns.every(c => Object.hasOwn(row, c));
const isHeld = (r) => hasAll(r, HELD) && isText(r.seller_id) && isPrint(r) && typeof r.simulated === 'boolean' && typeof r.is_current === 'boolean';
const isFlag = (v) => v === 0 || v === 1;
const isCount = (v) => Number.isSafeInteger(v) && v >= 1;
const printOf = (r) => ({ kind: r.kind, fingerprint: r.fingerprint, current: r.is_current });

/** The one world of these rows; a seller that is both simulated and real cannot be judged. */
function worldOf(rows) {
  if (rows.some(r => r.simulated !== rows[0].simulated)) refuse('mixed_worlds');
  return rows[0]?.simulated;
}

/** @param {{ db: object, isPostgres?: () => boolean }} options db: db_ops */
export function createLinkStore({ db, isPostgres = onPostgres }) {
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
    const rows = await rowsOf(SQL.holders(values.length), [simulated, ...flat(values)], MAX_ROWS,
      r => isHeld(r) && hasAll(r, ['known', 'status', 'blocked_before']) && r.simulated === simulated && asked.has(keyOf(r)));
    // fingerprints of a seller that is gone: nobody knows whether it was blocked
    if (rows.some(r => r.known !== r.seller_id)) refuse('seller_missing');
    return rows.map(r => ({ ...r, blocked: wasBlocked({ status: r.status, blockedBefore: r.blocked_before }) }));
  }
  const asOther = (r) => ({ sellerId: r.seller_id, simulated: r.simulated, blocked: r.blocked, fingerprints: [printOf(r)] });

  /** @returns {Promise<{ saved: number }>} An empty list changes nothing: it also comes from a missing key, not only from a seller without details. */
  async function saveFingerprints(sellerId, list, { simulated, at } = {}) {
    if (!isText(sellerId) || typeof simulated !== 'boolean' || !isIsoTs(at)) refuse('input_invalid');
    const values = valuesOf(list, MAX_SAVED);
    if (values.length === 0) return { saved: 0 };
    const changes = await change(SQL.save(values.length), values.flatMap(v => [sellerId, v.kind, v.fingerprint, at, at, simulated]));
    // fewer: a row of the other world was in the way
    return changes === values.length ? { saved: changes } : refuse('not_saved');
  }

  /** To be called wherever a seller is deleted. */
  async function deleteFingerprints(sellerId) {
    if (!isText(sellerId)) refuse('input_invalid');
    return { deleted: await change(SQL.remove, [sellerId]) };
  }

  /** @returns {Promise<{ kind, fingerprint, current, simulated }[]>} current and old details, sorted */
  async function ownOf(sellerId) {
    if (!isText(sellerId)) refuse('input_invalid');
    const rows = await rowsOf(SQL.own, [sellerId], MAX_OWN, r => isHeld(r) && r.seller_id === sellerId);
    worldOf(rows);
    return rows.map(r => ({ ...printOf(r), simulated: r.simulated })).sort(byKey);
  }

  /** One row for each of the values, no more and no less. They are stored, so one that nobody has is a wrong answer. */
  async function rowPerValue(sql, params, values, isRow) {
    const asked = new Set(values.map(keyOf));
    const rows = await rowsOf(sql, [...params, ...flat(values)], values.length, r => isPrint(r) && isRow(r) && asked.delete(keyOf(r)));
    return asked.size > 0 ? refuse('not_the_query') : new Map(rows.map(r => [keyOf(r), r]));
  }

  /** How many sellers of this world have each value, exactly, and for strong kinds whether another one than `sellerId` is blocked. The
   *  values must be stored (ownOf). */
  async function countsOf(own, { simulated, sellerId } = {}) {
    const values = valuesOf(own, MAX_OWN);
    if (typeof simulated !== 'boolean' || !isText(sellerId)) refuse('input_invalid');
    if (values.length === 0) return [];
    const counts = await rowPerValue(SQL.counts(values.length), [simulated], values, r => isCount(r.sellers));
    const strong = values.filter(v => isStrongKind(v.kind));
    const blocked = strong.length === 0 ? new Map()
      : await rowPerValue(SQL.blocked(strong.length), [sellerId, sellerId, simulated], strong, r => isFlag(r.blocked) && isFlag(r.missing));
    if ([...blocked.values()].some(r => r.missing === 1 && r.blocked === 0)) refuse('seller_missing');
    return values.map(v => ({ ...v, count: counts.get(keyOf(v)).sellers, ...(isStrongKind(v.kind) ? { blocked: blocked.get(keyOf(v)).blocked === 1 } : {}) }));
  }

  /**
   * The other sellers with one of the seller's values, as linksOf takes them; values over the crowd limit are left out.
   * own, counts: the answers of ownOf and countsOf. Give them when linksOf gets them too: with counts read twice a value could be a crowd
   * here and none there, and its sellers would be missing without a word.
   */
  async function othersSharing(sellerId, { simulated, own, counts } = {}) {
    if (!isText(sellerId) || typeof simulated !== 'boolean') refuse('input_invalid');
    const mine = own ?? await ownOf(sellerId);
    const values = valuesOf(mine, MAX_OWN);
    if (mine.some(p => p.simulated !== undefined && p.simulated !== simulated)) refuse('mixed_worlds');
    const counted = new Map((counts ?? await countsOf(values, { simulated, sellerId })).map(c => [keyOf(c), c.count]));
    if (!values.every(v => isCount(counted.get(keyOf(v))))) refuse('input_invalid');
    const rows = await holdersOf(values.filter(v => !isCrowd(v.kind, counted.get(keyOf(v)))), simulated);
    const others = new Map();
    for (const r of rows.filter(o => o.seller_id !== sellerId)) {
      const held = others.get(r.seller_id);
      if (held) held.fingerprints.push(printOf(r)); else others.set(r.seller_id, asOther(r));
    }
    return [...others.values()].sort((a, b) => byText(a.sellerId, b.sellerId)).map(o => ({ ...o, fingerprints: o.fingerprints.sort(byKey) }));
  }

  /** The links of many sellers of one world in two statements, as groupOf asks for them. */
  async function neighbours(ids) {
    if (!Array.isArray(ids) || !Array.from(ids).every(isText) || ids.length > MAX_SELLERS) refuse('input_invalid');
    const sellers = [...new Set(ids)].sort(byText);
    if (sellers.length === 0) return [];
    const rows = await rowsOf(SQL.ownOfMany(sellers.length), sellers, MAX_ROWS, r => isHeld(r) && isCount(r.holders) && sellers.includes(r.seller_id));
    if (rows.length === 0) return [];
    const simulated = worldOf(rows);
    const telling = new Map(rows.filter(r => !isCrowd(r.kind, r.holders)).map(r => [keyOf(r), r]));
    const holders = Map.groupBy(await holdersOf([...telling.values()].sort(byKey), simulated), keyOf);
    // crowd values make no link, so they are left out here
    const useful = rows.filter(r => telling.has(keyOf(r)));
    return [...Map.groupBy(useful, r => r.seller_id)].flatMap(([from, own]) => linksOf({
      sellerId: from, simulated, own: own.map(printOf),
      others: own.flatMap(r => holders.get(keyOf(r)) ?? []).map(asOther),
      counts: own.map(r => ({ kind: r.kind, fingerprint: r.fingerprint, count: r.holders, blocked: (holders.get(keyOf(r)) ?? []).some(o => o.seller_id !== from && o.blocked) })),
    }).links.map(link => ({ from, ...link })));
  }

  return { saveFingerprints, deleteFingerprints, ownOf, countsOf, othersSharing, neighbours };
}
