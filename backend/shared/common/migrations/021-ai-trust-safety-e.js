/**
 * 021 — AI Trust & Safety phase e (governance): safety_audit_log (append-only, hash-chained; spec §8), safety_appeals,
 * safety_fairness_audits, safety_reviewers. Idempotent. Unique indexes on the audit seq and prevHash serialise the chain
 * across processes (plan e ruling 4); triggers reject UPDATE/DELETE on the audit log (ruling 2). Also adds idx_cases_entity
 * (plan e L8) so the second-reviewer lookup does not scan cases. The SQLite twin is schema parity only: the append-only and
 * chain guarantees are Postgres-only (plan e L3). The Postgres twin is 021-ai-trust-safety-e.pg.sql (also folded into
 * init-postgres.sql); apply it to an existing volume with:
 *   docker exec -i fraud-detection-dashboard-postgres-1 psql -U fraud_user -d fraud_detection < backend/shared/common/migrations/021-ai-trust-safety-e.pg.sql
 */
export const TABLES = {
  safety_audit_log: 'entry_id',
  safety_appeals: 'appeal_id',
  safety_fairness_audits: 'audit_id',
  safety_reviewers: 'reviewer_id'
};

const SQLITE_INDEXES = [
  "CREATE UNIQUE INDEX IF NOT EXISTS uq_safety_audit_log_seq ON safety_audit_log (json_extract(data, '$.seq'))",
  "CREATE UNIQUE INDEX IF NOT EXISTS uq_safety_audit_log_prev ON safety_audit_log (json_extract(data, '$.prevHash'))",
  "CREATE INDEX IF NOT EXISTS idx_safety_audit_log_type ON safety_audit_log (json_extract(data, '$.type'))",
  "CREATE INDEX IF NOT EXISTS idx_safety_appeals_status ON safety_appeals (json_extract(data, '$.status'))",
  "CREATE INDEX IF NOT EXISTS idx_safety_appeals_target ON safety_appeals (json_extract(data, '$.targetKey'))",
  "CREATE INDEX IF NOT EXISTS idx_safety_appeals_seller ON safety_appeals (json_extract(data, '$.sellerId'))",
  "CREATE INDEX IF NOT EXISTS idx_safety_fairness_audits_window ON safety_fairness_audits (json_extract(data, '$.windowEnd'))",
  "CREATE UNIQUE INDEX IF NOT EXISTS uq_safety_reviewers_token ON safety_reviewers (json_extract(data, '$.tokenSha256'))",
  "CREATE INDEX IF NOT EXISTS idx_cases_entity ON cases (json_extract(data, '$.entityId'))"
];
const SQLITE_TRIGGERS = [
  "CREATE TRIGGER IF NOT EXISTS safety_audit_log_no_update BEFORE UPDATE ON safety_audit_log BEGIN SELECT RAISE(ABORT, 'safety_audit_log is append-only'); END",
  "CREATE TRIGGER IF NOT EXISTS safety_audit_log_no_delete BEFORE DELETE ON safety_audit_log BEGIN SELECT RAISE(ABORT, 'safety_audit_log is append-only'); END"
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
  for (const sql of SQLITE_INDEXES) db.exec(sql);
  for (const sql of SQLITE_TRIGGERS) db.exec(sql);
};

export const down = (db) => {
  db.exec('DROP TRIGGER IF EXISTS safety_audit_log_no_update');
  db.exec('DROP TRIGGER IF EXISTS safety_audit_log_no_delete');
  for (const sql of SQLITE_INDEXES) db.exec(`DROP INDEX IF EXISTS ${sql.match(/EXISTS (\w+) ON/)[1]}`);
  for (const table of Object.keys(TABLES)) db.exec(`DROP TABLE IF EXISTS ${table}`);
};

export default { up, down };
