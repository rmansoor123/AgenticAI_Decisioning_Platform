/**
 * 027 — Payments P2 (plan P2 ruling 20): pay_actions, pay_holds. Idempotent. Without it the gateway boots: payments
 * prevention reports migration_027_missing (ingestion and scoring are unaffected). The Postgres twin is
 * 027-payments-prevention.pg.sql (also in init-postgres.sql).
 */
export const TABLES = { pay_actions: 'action_id', pay_holds: 'hold_id' };

const j = (f) => `json_extract(data, '$.${f}')`;
const SQLITE_INDEXES = [
  `CREATE INDEX IF NOT EXISTS idx_pay_actions_checkout ON pay_actions (${j('checkoutId')})`,
  `CREATE INDEX IF NOT EXISTS idx_pay_actions_ts ON pay_actions (${j('ts')})`,
  `CREATE INDEX IF NOT EXISTS idx_pay_actions_policy_ts ON pay_actions (${j('policyId')}, ${j('ts')})`,
  `CREATE INDEX IF NOT EXISTS idx_pay_actions_run ON pay_actions (${j('runId')})`,
  `CREATE INDEX IF NOT EXISTS idx_pay_holds_target_exp ON pay_holds (${j('targetRef')}, ${j('expiresAt')})`,
  `CREATE INDEX IF NOT EXISTS idx_pay_holds_held ON pay_holds (${j('heldAt')})`,
  `CREATE INDEX IF NOT EXISTS idx_pay_holds_run ON pay_holds (${j('runId')})`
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
