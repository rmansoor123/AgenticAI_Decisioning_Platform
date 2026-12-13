/**
 * 023 — ATO prevention (docs/superpowers/specs/2026-12-12-ato-design.md §6-§7; plan ATO-2 ruling 6): kill_chain_states,
 * step_up_challenges, ato_actions, ato_payout_holds. Idempotent. Without it the gateway boots and ATO prevention reports
 * migration_023_missing (ingestion and scoring are unaffected). The Postgres twin is 023-ato-prevention.pg.sql (also
 * folded into init-postgres.sql); apply it to an existing volume with:
 *   docker exec -i fraud-detection-dashboard-postgres-1 psql -U fraud_user -d fraud_detection < backend/shared/common/migrations/023-ato-prevention.pg.sql
 */
export const TABLES = {
  kill_chain_states: 'chain_id',
  step_up_challenges: 'challenge_id',
  ato_actions: 'action_id',
  ato_payout_holds: 'hold_id'
};

const j = (f) => `json_extract(data, '$.${f}')`;
const SQLITE_INDEXES = [
  `CREATE INDEX IF NOT EXISTS idx_kill_chain_states_seller ON kill_chain_states (${j('sellerId')})`,
  `CREATE INDEX IF NOT EXISTS idx_kill_chain_states_last ON kill_chain_states (${j('lastEventTs')})`,
  `CREATE INDEX IF NOT EXISTS idx_kill_chain_states_run ON kill_chain_states (${j('runId')})`,
  `CREATE INDEX IF NOT EXISTS idx_step_up_challenges_session ON step_up_challenges (${j('sessionId')})`,
  `CREATE INDEX IF NOT EXISTS idx_step_up_challenges_status_exp ON step_up_challenges (${j('status')}, ${j('expiresAt')})`,
  `CREATE INDEX IF NOT EXISTS idx_step_up_challenges_run ON step_up_challenges (${j('runId')})`,
  `CREATE INDEX IF NOT EXISTS idx_ato_actions_ts ON ato_actions (${j('ts')})`,
  `CREATE INDEX IF NOT EXISTS idx_ato_actions_seller_ts ON ato_actions (${j('sellerId')}, ${j('ts')})`,
  `CREATE INDEX IF NOT EXISTS idx_ato_actions_policy_ts ON ato_actions (${j('policyId')}, ${j('ts')})`,
  `CREATE INDEX IF NOT EXISTS idx_ato_actions_run ON ato_actions (${j('runId')})`,
  `CREATE INDEX IF NOT EXISTS idx_ato_payout_holds_seller ON ato_payout_holds (${j('sellerId')})`,
  `CREATE INDEX IF NOT EXISTS idx_ato_payout_holds_status_exp ON ato_payout_holds (${j('status')}, ${j('expiresAt')})`,
  `CREATE INDEX IF NOT EXISTS idx_ato_payout_holds_run ON ato_payout_holds (${j('runId')})`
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
