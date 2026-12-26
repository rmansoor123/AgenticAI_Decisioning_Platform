// The tables in an in-memory SQLite behind the calls of db_ops, answering as Postgres does. Only real Postgres can show the types of the
// parameters, timestamptz, the use of the indexes and two writers at once: b3a-check.mjs looks at those.
import Database from 'better-sqlite3';
import migration from '../../../../../shared/common/migrations/038-buyer-fingerprints.js';

const TABLES = { transactions: 'transaction_id', pay_checkouts: 'checkout_id' };

export function createTestDb({ migrated = true } = {}) {
  const sqlite = new Database(':memory:');
  for (const [table, pk] of Object.entries(TABLES)) sqlite.exec(`CREATE TABLE ${table} (${pk} TEXT PRIMARY KEY, data TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT)`);
  if (migrated) migration.up(sqlite);
  sqlite.function('least', (a, b) => (a < b ? a : b));
  const asked = [];
  const missing = (error) => { throw /no such table: (\w+)/.test(error.message) ? Object.assign(new Error(`relation "${RegExp.$1}" does not exist`), { code: '42P01' }) : error; };
  const run = (method, sql, params) => {
    asked.push({ sql, params });
    if (sql.split('?').length - 1 !== params.length) throw new Error(`${params.length} parameters for: ${sql}`);
    try { return sqlite.prepare(sql)[method](...params.map(p => (typeof p === 'boolean' ? Number(p) : p))); } catch (error) { return missing(error); }
  };
  const db = {
    query: async (table, where, params, limit) => run('all', `SELECT * FROM ${table} WHERE ${where} ORDER BY created_at DESC LIMIT ?`, [...params, limit]).map(r => ({ ...r, data: JSON.parse(r.data) })),
    raw: async (sql, params = []) => run('all', sql, params),
    run: async (sql, params = []) => ({ changes: run('run', sql, params).changes }),
  };
  let n = 0;
  const put = (table, data, at) => { const id = data.transactionId ?? data.checkoutId ?? `ID-${++n}`; sqlite.prepare(`INSERT OR REPLACE INTO ${table} VALUES (?, ?, ?, ?)`).run(id, JSON.stringify(data), at, at); return id; };
  return {
    db, asked, sqlite,
    transaction: (buyerId, data = {}, at = '2026-12-01T10:00:00.000Z') => put('transactions', { buyerId, type: 'SALE', timestamp: at, ...data }, at),
    checkout: (buyerId, data = {}, at = '2026-12-01T10:00:00.000Z') => put('pay_checkouts', { buyerId, ts: at, simulated: true, ...data }, at),
    remove: (table, id) => sqlite.prepare(`DELETE FROM ${table} WHERE ${TABLES[table]} = ?`).run(id),
    stored: () => sqlite.prepare('SELECT * FROM buyer_fingerprints ORDER BY buyer_id, source, kind, fingerprint').all(),
  };
}
