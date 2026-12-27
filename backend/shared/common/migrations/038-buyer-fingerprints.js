/**
 * 038 — buyer risk B3a: buyer_fingerprints, one row per buyer, source, kind of value and keyed fingerprint; no readable value. The row of the
 * kind 'read' (fingerprint '') says when and under which key a buyer was read, also when there was nothing to compare, and which kinds of
 * value were stated in a form that cannot be compared (`unreadable`, names only). Idempotent; no existing table changes. Without it only the links between buyers are unavailable (migration_038_missing). The Postgres twin is
 * 038-buyer-fingerprints.pg.sql; only that one is used, the store refuses other databases.
 * To take it back: down() here; on Postgres drop the table buyer_fingerprints, its index goes with it.
 */
export const TABLE = 'buyer_fingerprints';
export const KEY = ['buyer_id', 'source', 'kind', 'fingerprint'];
export const COLUMNS = [...KEY, 'key_id', 'row_count', 'first_seen_at', 'last_seen_at', 'read_at', 'cut_off', 'unreadable'];
export const INDEX = { name: 'idx_buyer_fingerprints_value', fields: ['source', 'kind', 'fingerprint'] };

export const up = (db) => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ${TABLE} (
      buyer_id TEXT NOT NULL,
      source TEXT NOT NULL,
      kind TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      key_id TEXT NOT NULL,
      row_count INTEGER NOT NULL,
      first_seen_at TEXT,
      last_seen_at TEXT,
      read_at TEXT NOT NULL,
      cut_off INTEGER NOT NULL,
      unreadable TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (${KEY.join(', ')})
    )
  `);
  // the table in its first form, made before the review
  if (!db.prepare(`PRAGMA table_info(${TABLE})`).all().some(c => c.name === 'unreadable')) db.exec(`ALTER TABLE ${TABLE} ADD COLUMN unreadable TEXT NOT NULL DEFAULT ''`);
  db.exec(`CREATE INDEX IF NOT EXISTS ${INDEX.name} ON ${TABLE} (${INDEX.fields.join(', ')})`);
};

export const down = (db) => {
  db.exec(`DROP INDEX IF EXISTS ${INDEX.name}`);
  db.exec(`DROP TABLE IF EXISTS ${TABLE}`);
};

export default { up, down };
