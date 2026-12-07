/**
 * 018 — AI Trust & Safety phase b2b: the `safety_scans` outbox (async listing / image /
 * document / review scans) and `review_checks` (used by review-integrity; it existed in the
 * live Postgres but was missing from SQLite and init-postgres.sql), plus the expression
 * indexes the scan store and preparers query. Idempotent. The Postgres twin is
 * 018-ai-trust-safety-b2b.pg.sql (also folded into init-postgres.sql); apply it to an
 * existing volume with:
 *   docker exec -i fraud-detection-dashboard-postgres-1 psql -U fraud_user -d fraud_detection < backend/shared/common/migrations/018-ai-trust-safety-b2b.pg.sql
 */
export const TABLES = {
  safety_scans: 'scan_id',
  review_checks: 'check_id'
};

export const INDEXES = [
  ['idx_safety_scans_target', 'safety_scans', ['targetId', 'checkpoint']],
  ['idx_safety_scans_status', 'safety_scans', ['status']],
  ['idx_safety_scans_seller', 'safety_scans', ['sellerId']],
  ['idx_listings_category', 'listings', ['category']],
  ['idx_review_checks_seller', 'review_checks', ['sellerId']]
];

export const up = (db) => {
  for (const [table, pk] of Object.entries(TABLES)) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS ${table} (
        ${pk} TEXT PRIMARY KEY,
        data TEXT NOT NULL,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT
      )
    `);
  }
  for (const [name, table, fields] of INDEXES) {
    db.exec(`CREATE INDEX IF NOT EXISTS ${name} ON ${table} (${fields.map(f => `json_extract(data, '$.${f}')`).join(', ')})`);
  }
};

export const down = (db) => {
  for (const [name] of INDEXES) db.exec(`DROP INDEX IF EXISTS ${name}`);
  // review_checks predates this migration in live databases (review-integrity service): keep it.
  db.exec('DROP TABLE IF EXISTS safety_scans');
};

export default { up, down };
