/**
 * 029 — Payments P4 (plan P4 Task 1): pay_campaigns. Idempotent. Without it the gateway boots: payments campaign detection
 * reports migration_029_missing (counters, the model, ingestion, scoring, prevention and disputes are unaffected). The
 * Postgres twin is 029-payments-intelligence.pg.sql (also in init-postgres.sql).
 */
export const TABLES = { pay_campaigns: 'campaign_id' };

const j = (f) => `json_extract(data, '$.${f}')`;
const SQLITE_INDEXES = [
  `CREATE INDEX IF NOT EXISTS idx_pay_campaigns_status_last ON pay_campaigns (${j('status')}, ${j('lastSeenAt')})`,
  `CREATE INDEX IF NOT EXISTS idx_pay_campaigns_last ON pay_campaigns (${j('lastSeenAt')})`,
  `CREATE INDEX IF NOT EXISTS idx_pay_campaigns_run ON pay_campaigns (${j('runId')})`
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
