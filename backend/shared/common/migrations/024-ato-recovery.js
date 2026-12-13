/**
 * 024 — ATO recovery + notifications (docs/superpowers/specs/2026-12-12-ato-design.md §8; plan ATO-3 rulings 14, 17):
 * seller_notifications, plus indexes for recovery cases (cases checkpoint/createdAt, seller/checkpoint, runId), case-bound
 * holds (ato_payout_holds caseId), FUNDS_LOST risk events (risk_events runId) and recovery labels (safety_labels runId).
 * Idempotent. Without it the gateway boots: notifications report migration_024_missing; recovery works but notification
 * rows are not written. The Postgres twin is 024-ato-recovery.pg.sql (also in init-postgres.sql); apply it with:
 *   docker exec -i fraud-detection-dashboard-postgres-1 psql -U fraud_user -d fraud_detection < backend/shared/common/migrations/024-ato-recovery.pg.sql
 */
export const TABLES = { seller_notifications: 'notification_id' };

const j = (f) => `json_extract(data, '$.${f}')`;
const SQLITE_INDEXES = [
  `CREATE INDEX IF NOT EXISTS idx_seller_notifications_seller_created ON seller_notifications (${j('sellerId')}, ${j('createdAt')})`,
  `CREATE INDEX IF NOT EXISTS idx_seller_notifications_created ON seller_notifications (${j('createdAt')})`,
  `CREATE INDEX IF NOT EXISTS idx_seller_notifications_case ON seller_notifications (${j('caseId')})`,
  `CREATE INDEX IF NOT EXISTS idx_seller_notifications_status ON seller_notifications (${j('status')})`,
  `CREATE INDEX IF NOT EXISTS idx_seller_notifications_run ON seller_notifications (${j('runId')})`,
  `CREATE INDEX IF NOT EXISTS idx_ato_payout_holds_case ON ato_payout_holds (${j('caseId')})`,
  `CREATE INDEX IF NOT EXISTS idx_cases_checkpoint_created ON cases (${j('checkpoint')}, ${j('createdAt')})`,
  `CREATE INDEX IF NOT EXISTS idx_cases_seller_checkpoint ON cases (${j('sellerId')}, ${j('checkpoint')})`,
  `CREATE INDEX IF NOT EXISTS idx_cases_run ON cases (${j('runId')})`,
  `CREATE INDEX IF NOT EXISTS idx_risk_events_run ON risk_events (${j('runId')})`,
  `CREATE INDEX IF NOT EXISTS idx_safety_labels_run ON safety_labels (${j('runId')})`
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
};

export const down = (db) => {
  for (const sql of SQLITE_INDEXES) db.exec(`DROP INDEX IF EXISTS ${sql.match(/EXISTS (\w+) ON/)[1]}`);
  for (const table of Object.keys(TABLES)) db.exec(`DROP TABLE IF EXISTS ${table}`);
};

export default { up, down };
