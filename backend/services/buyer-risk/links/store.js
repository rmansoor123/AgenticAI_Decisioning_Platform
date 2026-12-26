// backend/services/buyer-risk/links/store.js — the table buyer_fingerprints (migration 038) and the reads of the two sources. Postgres only: the
// other backends swallow a failed statement, which would read as "no links". Every read is bounded and limited in time, every answer is
// checked against its question. Errors carry a code, never a value or the text of the database.
import { getDbBackendType } from '../../../shared/common/database-factory.js';
import { rowData } from '../../../agents/core/account-security/fields.js';
import { FINGERPRINT_RE } from './fingerprint.js';
import { buyerIdOf, SOURCES } from './kinds.js';
import { CROWD_LIMIT, KINDS, TELLING, WEAK_CROWD_LIMIT } from './rules.js';

const TABLE = 'buyer_fingerprints';
/** The row that says that a buyer was read. */
const MARK = 'read';
export const TIMEOUT_MS = 2000;
/** Of one buyer and source, cards and devices first. Who has more is read in part. */
export const MAX_OWN = 200;
/** Of one kind in one save, the newest. */
export const MAX_SAVED = 100;
/** Buyers that were not read are counted up to this number. */
export const MAX_UNREAD = 100;

const failed = (code) => Object.assign(new Error(`buyer_links: ${code}`), { code });
const refuse = (code) => { throw failed(code); };
/** A code only: a message can hold values. */
export const codeOf = (error) => (typeof error?.code === 'string' && /^[a-z]\w{1,40}$/.test(error.code) ? error.code : 'failed');

const TELLING_SQL = TELLING.map(k => `'${k}'`).join(', ');
const IS_MARK = `m.kind = '${MARK}' AND m.fingerprint = ''`;
const SQL = {
  // An older reading that arrives late changes nothing. A reading that was cut off does not know the first day.
  save: (n) => `INSERT INTO ${TABLE} (buyer_id, source, kind, fingerprint, key_id, row_count, first_seen_at, last_seen_at, read_at, cut_off)
    VALUES ${Array(n).fill('(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').join(', ')}
    ON CONFLICT (buyer_id, source, kind, fingerprint) DO UPDATE SET key_id = EXCLUDED.key_id, row_count = EXCLUDED.row_count,
      first_seen_at = CASE WHEN EXCLUDED.cut_off THEN LEAST(${TABLE}.first_seen_at, EXCLUDED.first_seen_at) ELSE EXCLUDED.first_seen_at END,
      last_seen_at = EXCLUDED.last_seen_at, read_at = EXCLUDED.read_at, cut_off = EXCLUDED.cut_off
    WHERE ${TABLE}.read_at <= EXCLUDED.read_at`,
  // What the newest reading did not find any more, unless it did not see all rows. Whoever comes last cleans up.
  tidy: `DELETE FROM ${TABLE} WHERE buyer_id = ? AND source = ? AND read_at < (SELECT m.read_at FROM ${TABLE} m WHERE m.buyer_id = ? AND m.source = ? AND ${IS_MARK} AND NOT m.cut_off)`,
  mark: (source) => `SELECT m.key_id, m.read_at, m.cut_off, CASE WHEN EXISTS (SELECT 1 FROM ${source} t WHERE t.data->>'buyerId' = m.buyer_id AND t.${SOURCES[source].changedAt} > m.read_at) THEN 1 ELSE 0 END AS outdated
    FROM ${TABLE} m WHERE m.buyer_id = ? AND m.source = ? AND ${IS_MARK} LIMIT 1`,
  // Counted up to one more than the limit; the holders of a crowd are not loaded. One statement, so count and holders fit together.
  around: `WITH own AS (SELECT f.kind, f.fingerprint, f.row_count, f.first_seen_at, f.last_seen_at,
        (SELECT CAST(COUNT(*) AS INTEGER) FROM (SELECT 1 FROM ${TABLE} c WHERE c.source = f.source AND c.kind = f.kind AND c.fingerprint = f.fingerprint LIMIT ${CROWD_LIMIT + 1}) few) AS accounts
      FROM ${TABLE} f WHERE f.buyer_id = ? AND f.source = ? AND f.key_id = ? AND f.kind <> '${MARK}'
      ORDER BY CASE WHEN f.kind IN (${TELLING_SQL}) THEN 0 ELSE 1 END, f.last_seen_at DESC, f.kind, f.fingerprint LIMIT ?)
    SELECT own.kind, own.fingerprint, own.row_count, own.first_seen_at, own.last_seen_at, own.accounts,
      h.buyer_id AS other_id, h.row_count AS other_rows, h.first_seen_at AS other_first, h.last_seen_at AS other_last
    FROM own LEFT JOIN ${TABLE} h ON h.source = ? AND h.kind = own.kind AND h.fingerprint = own.fingerprint AND h.buyer_id <> ?
      AND own.accounts <= CASE WHEN own.kind IN (${TELLING_SQL}) THEN ${CROWD_LIMIT} ELSE ${WEAK_CROWD_LIMIT} END`,
  /** Buyers with a row that came after their last reading under this key, or that were never read. */
  unread: (source) => `SELECT DISTINCT t.data->>'buyerId' AS buyer_id FROM ${source} t WHERE t.data->>'buyerId' <> ? AND NOT EXISTS (SELECT 1 FROM ${TABLE} m
      WHERE m.buyer_id = t.data->>'buyerId' AND m.source = ? AND ${IS_MARK} AND m.key_id = ? AND m.read_at >= t.${SOURCES[source].changedAt}) LIMIT ?`,
  remove: `DELETE FROM ${TABLE} WHERE buyer_id = ?`,
};

const isoOf = (v) => { const t = new Date(v).getTime(); return v !== null && v !== undefined && Number.isFinite(t) ? new Date(t).toISOString() : refuse('not_the_query'); };
const isFlag = (v) => [0, 1, true, false].includes(v);

export function createStore({ db, isPostgres = () => getDbBackendType() === 'postgres', timeoutMs = TIMEOUT_MS }) {
  /** db_ops cannot cancel a query: one that was given up goes on, but nothing waits for it. */
  async function ask(method, args, whenFailed = 'query_failed') {
    if (!isPostgres()) refuse('not_postgres');
    let timer;
    const late = new Promise((_, reject) => { timer = setTimeout(() => reject(failed('timeout')), timeoutMs); });
    try { return await Promise.race([Promise.resolve().then(() => db[method](...args)), late]); } catch (error) {
      if (error?.code === 'timeout') throw error;
      throw failed(error?.code === '42P01' && String(error.message).includes(TABLE) ? 'migration_038_missing' : whenFailed);
    } finally { clearTimeout(timer); }
  }
  async function rowsOf(sql, params, max) {
    const rows = await ask('raw', [sql, params]);
    return Array.isArray(rows) && rows.length <= max && rows.every(r => r !== null && typeof r === 'object') ? rows : refuse('not_the_query');
  }
  const change = async (sql, params) => { const n = (await ask('run', [sql, params]))?.changes; return Number.isSafeInteger(n) ? n : refuse('not_the_query'); };

  return {
    /** The newest rows of a buyer. */
    async rowsOfBuyer(source, buyerId) {
      const { limit } = SOURCES[source];
      const found = await ask('query', [source, "data->>'buyerId' = ?", [buyerId], limit + 1], 'source_failed');
      if (!Array.isArray(found)) refuse('source_failed');
      const rows = found.map(r => ({ data: rowData(r), created_at: r?.created_at }));
      // a row that was not asked for means that the filter did not work
      if (!rows.every(r => r.data && String(r.data.buyerId) === buyerId)) refuse('source_failed');
      return { rows: rows.slice(0, limit), cutOff: rows.length > limit };
    },

    /** prints: [{ kind, fingerprint, rows, firstAt, lastAt }]. @returns {Promise<boolean>} false: a newer reading was there already */
    async save(source, buyerId, { prints, rows, cutOff, keyId, at }) {
      // sorted, so that two saves at a time lock the rows in the same order
      const list = [...prints].sort((a, b) => (`${a.kind}:${a.fingerprint}` < `${b.kind}:${b.fingerprint}` ? -1 : 1));
      const params = [...list, { kind: MARK, fingerprint: '', rows, firstAt: null, lastAt: null }].flatMap(p => [buyerId, source, p.kind, p.fingerprint, keyId, p.rows, p.firstAt, p.lastAt, at, cutOff]);
      const saved = await change(SQL.save(list.length + 1), params);
      await change(SQL.tidy, [buyerId, source, buyerId, source]);
      return saved === list.length + 1;
    },

    /** @returns {Promise<{ keyId, readAt, cutOff, outdated }|null>} null: never read */
    async markOf(source, buyerId) {
      const [row] = await rowsOf(SQL.mark(source), [buyerId, source], 1);
      if (!row) return null;
      if (typeof row.key_id !== 'string' || !isFlag(row.cut_off) || !isFlag(row.outdated)) refuse('not_the_query');
      return { keyId: row.key_id, readAt: isoOf(row.read_at), cutOff: Boolean(row.cut_off), outdated: Boolean(row.outdated) };
    },

    /** The values of a buyer with the others who have them, as linksFrom takes them. partial: there are more than MAX_OWN. */
    async around(source, buyerId, keyId) {
      const rows = await rowsOf(SQL.around, [buyerId, source, keyId, MAX_OWN + 1, source, buyerId], (MAX_OWN + 1) * CROWD_LIMIT);
      const values = new Map();
      for (const r of rows) {
        if (!Object.hasOwn(KINDS, r.kind) || !FINGERPRINT_RE.test(r.fingerprint)) refuse('not_the_query');
        const key = `${r.kind}:${r.fingerprint}`;
        if (!values.has(key)) values.set(key, { kind: r.kind, accounts: r.accounts, rows: r.row_count, firstAt: isoOf(r.first_seen_at), lastAt: isoOf(r.last_seen_at), holders: [] });
        if (r.other_id !== null) values.get(key).holders.push({ buyerId: r.other_id, rows: r.other_rows, firstAt: isoOf(r.other_first), lastAt: isoOf(r.other_last) });
      }
      return { values: [...values.values()].slice(0, MAX_OWN), partial: values.size > MAX_OWN };
    },

    /** @returns {Promise<{ count: number, more: boolean }>} more: only the first MAX_UNREAD were counted */
    async unread(source, buyerId, keyId) {
      const rows = await rowsOf(SQL.unread(source), [buyerId, source, keyId, MAX_UNREAD + 1], MAX_UNREAD + 1);
      return { count: Math.min(MAX_UNREAD, rows.filter(r => buyerIdOf(r.buyer_id)).length), more: rows.length > MAX_UNREAD };
    },

    remove: (buyerId) => change(SQL.remove, [buyerId]),
  };
}
