// db_ops on an in-memory SQLite that answers as Postgres does, for the tests of plan S2 Task 4 and plan S3 Task 3. The few words that SQLite does not know
// are put into its own; the real statements run on Postgres in the controller's script.
import Database from 'better-sqlite3';
import migration from '../../../../../shared/common/migrations/034-seller-fingerprints.js';

export const KEY = 'ab'.repeat(32);

export function sqliteDb({ migrated = true } = {}) {
  const sqlite = new Database(':memory:');
  sqlite.exec('CREATE TABLE sellers (seller_id TEXT PRIMARY KEY, data TEXT NOT NULL)');
  if (migrated) migration.up(sqlite);
  sqlite.function('greatest', (a, b) => (a > b ? a : b));
  sqlite.function('least', (a, b) => (a < b ? a : b));
  const log = [];
  const known = (sql) => sql.replace("jsonb_set(data, '{linkAssessment}', ?::jsonb, true)", "json_set(data, '$.linkAssessment', json(?))")
    .replace("jsonb_set(data, '{reviewPriority}', ?::jsonb, true)", "json_set(data, '$.reviewPriority', json(?))").replaceAll("'null'::jsonb", "'null'").replaceAll('= ?::jsonb', '= json(?)')
    .replaceAll(' COLLATE "C"', '').replaceAll(/CAST\((s\.data->'linkAssessment'->>'at') AS TIMESTAMPTZ\)/g, '$1').replace('OFFSET 0', 'LIMIT -1 OFFSET 0')
    .replaceAll('jsonb_build_object(', 'json_object(').replaceAll('jsonb_typeof(', 'json_type(').replaceAll(/jsonb_array_elements\((CASE [^\n]*? END)\) l\(e\)/g, '(SELECT value AS e FROM json_each($1)) l');
  const bind = (params) => params.map(p => (typeof p === 'boolean' ? Number(p) : p));
  const FLAGS = ['simulated', 'is_current'], JSONS = ['data', 'blocked_before', 'honest', 'links', 'priority', 'simulated_mark', 'stated'];
  const back = (row) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, FLAGS.includes(k) ? v === 1 : JSONS.includes(k) && v !== null ? JSON.parse(v) : v]));
  const asPostgres = (work) => {
    try { return work(); } catch (error) {
      throw /no such table: seller_fingerprints/.test(error.message) ? Object.assign(new Error('relation "seller_fingerprints" does not exist'), { code: '42P01' }) : error;
    }
  };
  const db = {
    raw: async (sql, params = []) => { log.push({ sql, params }); return asPostgres(() => sqlite.prepare(known(sql)).all(...bind(params)).map(back)); },
    run: async (sql, params = []) => { log.push({ sql, params }); return asPostgres(() => ({ changes: sqlite.prepare(known(sql)).run(...bind(params)).changes })); },
    getById: async (_t, _k, id) => { const row = sqlite.prepare('SELECT data FROM sellers WHERE seller_id = ?').get(id); return row ? { data: JSON.parse(row.data) } : null; },
  };
  return {
    sqlite, db, log,
    put: (id, data = {}) => sqlite.prepare('INSERT OR REPLACE INTO sellers VALUES (?, ?)').run(id, JSON.stringify({ sellerId: id, status: 'ACTIVE', ...data })),
    row: (id) => JSON.parse(sqlite.prepare('SELECT data FROM sellers WHERE seller_id = ?').get(id).data),
    prints: () => sqlite.prepare('SELECT * FROM seller_fingerprints ORDER BY seller_id, kind, fingerprint').all(),
  };
}
