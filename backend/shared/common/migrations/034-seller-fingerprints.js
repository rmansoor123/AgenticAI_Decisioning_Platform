/**
 * 034 — seller risk S2 (plan S2 Task 2): seller_fingerprints, one row per seller, kind of detail and keyed fingerprint. Holds no
 * readable detail. ended_at: when the seller had no details at all any more. Idempotent; no existing table changes. Without it the gateway boots and onboarding works: only the links between
 * sellers are unavailable (migration_034_missing). The Postgres twin is 034-seller-fingerprints.pg.sql (also in init-postgres.sql);
 * only that one is used, the store refuses other databases. Unlike the other tables it has columns instead of `data`, because its
 * key has three parts, so the generic calls by one id (getById, update, delete) do not fit it.
 * To take it back: down() here; on Postgres drop the table seller_fingerprints, its index goes with it.
 */
export const TABLE = 'seller_fingerprints';
export const KEY = ['seller_id', 'kind', 'fingerprint'];
export const COLUMNS = [...KEY, 'first_seen_at', 'last_seen_at', 'ended_at', 'simulated'];
export const INDEX = { name: 'idx_seller_fingerprints_value', fields: ['kind', 'fingerprint', 'simulated'] };

export const up = (db) => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ${TABLE} (
      seller_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      first_seen_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL,
      ended_at TEXT,
      simulated INTEGER NOT NULL,
      PRIMARY KEY (${KEY.join(', ')})
    )
  `);
  db.exec(`CREATE INDEX IF NOT EXISTS ${INDEX.name} ON ${TABLE} (${INDEX.fields.join(', ')})`);
};

export const down = (db) => {
  db.exec(`DROP INDEX IF EXISTS ${INDEX.name}`);
  db.exec(`DROP TABLE IF EXISTS ${TABLE}`);
};

export default { up, down };
