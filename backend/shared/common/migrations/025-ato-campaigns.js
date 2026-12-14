/**
 * 025 — ATO campaigns (plan ATO-4 rulings 14, 21): ato_campaigns, clusters of accounts sharing infrastructure (keyed
 * hashes only). Idempotent. Without it the gateway boots: campaign detection reports migration_025_missing and run
 * cleanup counts 0 campaigns. The Postgres twin is 025-ato-campaigns.pg.sql (also in init-postgres.sql); apply it with:
 *   docker exec -i fraud-detection-dashboard-postgres-1 psql -U fraud_user -d fraud_detection < backend/shared/common/migrations/025-ato-campaigns.pg.sql
 */
export const TABLES = { ato_campaigns: 'campaign_id' };

const j = (f) => `json_extract(data, '$.${f}')`;
const SQLITE_INDEXES = [
  `CREATE INDEX IF NOT EXISTS idx_ato_campaigns_status_last ON ato_campaigns (${j('status')}, ${j('lastSeenAt')})`,
  `CREATE INDEX IF NOT EXISTS idx_ato_campaigns_last ON ato_campaigns (${j('lastSeenAt')})`,
  `CREATE INDEX IF NOT EXISTS idx_ato_campaigns_run ON ato_campaigns (${j('runId')})`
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
