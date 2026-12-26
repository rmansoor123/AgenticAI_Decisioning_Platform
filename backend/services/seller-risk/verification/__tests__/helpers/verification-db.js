// db_ops on an in-memory SQLite that answers as Postgres does, for the store and the service of seller verification Task 2. Only the words
// that SQLite does not know are taken out; the real statements run on Postgres in the controller's script.
import Database from 'better-sqlite3';
import migration from '../../../../../shared/common/migrations/035-seller-verifications.js';

const TIMES = ['started_at', 'answered_at', 'expires_at', 'claimed_until', 'told_at'], JSONS = ['bound', 'result'];

export function verificationDb({ migrated = true } = {}) {
  const sqlite = new Database(':memory:');
  if (migrated) migration.up(sqlite);
  const log = [];
  const state = { down: false, onRun: null };
  const known = (sql) => sql.replaceAll(/CAST\(\? AS \w+\)/g, '?');
  const bind = (params) => params.map(p => (typeof p === 'boolean' ? Number(p) : p));
  const back = (row) => Object.fromEntries(Object.entries(row).map(([k, v]) => {
    if (v === null) return [k, v];
    return [k, TIMES.includes(k) ? new Date(v) : JSONS.includes(k) ? JSON.parse(v) : k === 'live' ? v === 1 : v];
  }));
  const ask = async (sql, params, work) => {
    log.push({ sql, params });
    await state.onRun?.(sql);
    if (state.down) throw new Error('connection refused for user invented');
    try { return work(sqlite.prepare(known(sql)), bind(params)); } catch (error) {
      throw /no such table: seller_verifications/.test(error.message) ? Object.assign(new Error('relation "seller_verifications" does not exist'), { code: '42P01' }) : error;
    }
  };
  return {
    sqlite, log, state,
    db: {
      raw: (sql, params = []) => ask(sql, params, (s, p) => s.all(...p).map(back)),
      run: (sql, params = []) => ask(sql, params, (s, p) => ({ changes: s.run(...p).changes })),
    },
    rows: () => sqlite.prepare('SELECT * FROM seller_verifications ORDER BY started_at, day_slot').all(),
  };
}
