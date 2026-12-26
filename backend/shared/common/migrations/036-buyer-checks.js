/**
 * 036 — buyer risk B1: buyer_checks, one row per buyer trust check. The service wrote to this table before any migration made it, so an
 * existing one stays as it is. Idempotent. The Postgres twin is 036-buyer-checks.pg.sql (also in init-postgres.sql).
 *
 * down() drops the table with the checks in it, also when it existed before 036.
 */
export const TABLE = 'buyer_checks';

export const up = (db) => {
  db.exec(`CREATE TABLE IF NOT EXISTS ${TABLE} (check_id TEXT PRIMARY KEY, data TEXT NOT NULL, created_at TEXT DEFAULT CURRENT_TIMESTAMP, updated_at TEXT)`);
};

export const down = (db) => { db.exec(`DROP TABLE IF EXISTS ${TABLE}`); };

export default { up, down };
