/**
 * 019 — AI Trust & Safety phase c2: `safety_lab_reports`, stored white-box lab results (the scorecard gap metric,
 * circuit-breaker robustness, semantic-entropy calibration) until phase d's benchmark_runs (controller ruling R8).
 * Idempotent. The Postgres twin is 019-ai-trust-safety-c2.pg.sql (also folded into init-postgres.sql); apply it to an
 * existing volume with:
 *   docker exec -i fraud-detection-dashboard-postgres-1 psql -U fraud_user -d fraud_detection < backend/shared/common/migrations/019-ai-trust-safety-c2.pg.sql
 */
export const TABLES = { safety_lab_reports: 'report_id' };
export const INDEXES = [['idx_safety_lab_reports_kind', 'safety_lab_reports', ['kind']]];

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
  db.exec('DROP TABLE IF EXISTS safety_lab_reports');
};

export default { up, down };
