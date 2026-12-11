/**
 * 020 — AI Trust & Safety phase d: benchmark_runs and redteam_runs (spec §3.3), and the trajectory monitor's
 * trajectory_observations, trajectory_baselines and trajectory_alerts (spec §7.1). Idempotent. The Postgres twin is
 * 020-ai-trust-safety-d.pg.sql (also folded into init-postgres.sql); apply it to an existing volume with:
 *   docker exec -i fraud-detection-dashboard-postgres-1 psql -U fraud_user -d fraud_detection < backend/shared/common/migrations/020-ai-trust-safety-d.pg.sql
 */
export const TABLES = {
  benchmark_runs: 'run_id',
  redteam_runs: 'run_id',
  trajectory_observations: 'observation_id',
  trajectory_baselines: 'agent_id',
  trajectory_alerts: 'alert_id'
};
export const INDEXES = [
  ['idx_benchmark_runs_benchmark', 'benchmark_runs', ['benchmark', 'config']],
  ['idx_redteam_runs_kind', 'redteam_runs', ['kind']],
  ['idx_trajectory_observations_agent', 'trajectory_observations', ['agentId', 'observedAt']],
  ['idx_trajectory_alerts_agent', 'trajectory_alerts', ['agentId']]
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
  for (const table of Object.keys(TABLES)) db.exec(`DROP TABLE IF EXISTS ${table}`);
};

export default { up, down };
