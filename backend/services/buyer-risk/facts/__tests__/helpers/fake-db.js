// An in-memory db_ops for the tests: SQLite runs the real query texts, but errors come through as they do from database-pg.js.
import Database from 'better-sqlite3';

const PK = { transactions: 'transaction_id', shipments: 'shipment_id', returns: 'return_id', pay_checkouts: 'checkout_id', pay_disputes: 'dispute_id', pay_losses: 'loss_id' };

export function fakeDb() {
  const db = new Database(':memory:');
  for (const [table, pk] of Object.entries(PK)) db.exec(`CREATE TABLE ${table} (${pk} TEXT PRIMARY KEY, data TEXT, created_at TEXT, updated_at TEXT)`);
  const calls = [];
  const broken = new Map();   // table -> 'fail' or 'hang'
  let n = 0;
  const waiting = [];
  const read = async (table, make) => {
    calls.push(table);
    if (broken.get(table) === 'fail') throw new Error('connection lost: secret');
    if (broken.get(table) === 'hang') return new Promise((resolve) => { waiting.push(() => resolve(make())); });
    return make();
  };
  const parse = (table, row) => (row ? { [PK[table]]: row[PK[table]], data: JSON.parse(row.data), created_at: row.created_at } : null);
  return {
    calls, broken, sqlite: db,
    /** Lets the hanging queries end. */
    release() { broken.clear(); waiting.splice(0).forEach(end => end()); },
    put(table, id, data) { db.prepare(`INSERT INTO ${table} VALUES (?, ?, ?, NULL)`).run(id, JSON.stringify(data), String(n++).padStart(8, '0')); },
    getById: (table, idField, id) => read(table, () => parse(table, db.prepare(`SELECT * FROM ${table} WHERE ${idField} = ?`).get(id))),
    query: (table, where, params, limit) => read(table, () => {
      if (!where) throw new Error('a query without a key');
      const asText = where.replace(/data->>'(\w+)'/g, "CAST(data->>'$1' AS TEXT)");   // in Postgres ->> always gives text
      return db.prepare(`SELECT * FROM ${table} WHERE ${asText} ORDER BY created_at DESC LIMIT ?`).all(...params, limit).map(r => parse(table, r));
    }),
  };
}

export const NOW = Date.parse('2026-12-26T12:00:00.000Z');
export const day = (n) => new Date(NOW + n * 86400000).toISOString();
export const deps = (db, over = {}) => ({ db, now: () => NOW, isPostgres: () => true, timeoutMs: 50, ...over });
export const by = (result) => Object.fromEntries(result.facts.map(f => [f.code, f]));
