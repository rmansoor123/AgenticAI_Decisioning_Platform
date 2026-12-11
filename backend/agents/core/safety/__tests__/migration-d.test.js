import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import migration, { TABLES, INDEXES } from '../../../../shared/common/migrations/020-ai-trust-safety-d.js';

const EXPECTED_TABLES = {
  benchmark_runs: 'run_id', redteam_runs: 'run_id', trajectory_observations: 'observation_id',
  trajectory_baselines: 'agent_id', trajectory_alerts: 'alert_id'
};

describe('020-ai-trust-safety-d migration', () => {
  it('creates the five phase d tables and their indexes in SQLite, the Postgres twin and init-postgres.sql', () => {
    const statements = [];
    migration.up({ exec: (sql) => statements.push(sql) });
    const sql = statements.join('\n');
    expect(TABLES).toEqual(EXPECTED_TABLES);
    for (const [table, pk] of Object.entries(EXPECTED_TABLES)) {
      expect(sql).toMatch(new RegExp(`CREATE TABLE IF NOT EXISTS ${table}\\s*\\(\\s*${pk} TEXT PRIMARY KEY`));
    }
    expect(sql).toContain("CREATE INDEX IF NOT EXISTS idx_benchmark_runs_benchmark ON benchmark_runs (json_extract(data, '$.benchmark'), json_extract(data, '$.config'))");
    const pg = readFileSync(new URL('../../../../shared/common/migrations/020-ai-trust-safety-d.pg.sql', import.meta.url), 'utf8');
    const init = readFileSync(new URL('../../../../shared/common/init-postgres.sql', import.meta.url), 'utf8');
    for (const text of [pg, init]) {
      for (const table of Object.keys(EXPECTED_TABLES)) expect(text).toContain(`CREATE TABLE IF NOT EXISTS ${table} (`);
      expect(text).toContain("CREATE INDEX IF NOT EXISTS idx_benchmark_runs_benchmark ON benchmark_runs ((data->>'benchmark'), (data->>'config'));");
      expect(text).toContain("CREATE INDEX IF NOT EXISTS idx_trajectory_observations_agent ON trajectory_observations ((data->>'agentId'), (data->>'observedAt'));");
    }
    expect(INDEXES.map(i => i[0])).toEqual(['idx_benchmark_runs_benchmark', 'idx_redteam_runs_kind', 'idx_trajectory_observations_agent', 'idx_trajectory_alerts_agent']);
    const down = [];
    migration.down({ exec: (s) => down.push(s) });
    for (const table of Object.keys(EXPECTED_TABLES)) expect(down.join('\n')).toContain(`DROP TABLE IF EXISTS ${table}`);
  });

  it('is registered as version 020 and the id-field map knows every table', async () => {
    const index = readFileSync(new URL('../../../../shared/common/migrations/index.js', import.meta.url), 'utf8');
    expect(index).toContain("{ version: '020', name: 'ai-trust-safety-d', migration: aiTrustSafetyD }");
    const db = readFileSync(new URL('../../../../shared/common/database.js', import.meta.url), 'utf8');
    for (const [table, pk] of Object.entries(EXPECTED_TABLES)) expect(db).toContain(`${table}: '${pk}'`);
  });
});
