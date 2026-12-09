import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import migration, { TABLES, INDEXES } from '../../../../shared/common/migrations/019-ai-trust-safety-c2.js';

describe('019-ai-trust-safety-c2 migration', () => {
  it('creates safety_lab_reports and its kind index in SQLite, the Postgres twin and init-postgres.sql', () => {
    const statements = [];
    migration.up({ exec: (sql) => statements.push(sql) });
    const sql = statements.join('\n');
    expect(TABLES).toEqual({ safety_lab_reports: 'report_id' });
    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS safety_lab_reports\s*\(\s*report_id TEXT PRIMARY KEY/);
    expect(sql).toContain("CREATE INDEX IF NOT EXISTS idx_safety_lab_reports_kind ON safety_lab_reports (json_extract(data, '$.kind'))");
    const pg = readFileSync(new URL('../../../../shared/common/migrations/019-ai-trust-safety-c2.pg.sql', import.meta.url), 'utf8');
    const init = readFileSync(new URL('../../../../shared/common/init-postgres.sql', import.meta.url), 'utf8');
    for (const text of [pg, init]) {
      expect(text).toContain('CREATE TABLE IF NOT EXISTS safety_lab_reports (');
      expect(text).toContain("CREATE INDEX IF NOT EXISTS idx_safety_lab_reports_kind ON safety_lab_reports ((data->>'kind'));");
    }
    expect(INDEXES.map(i => i[0])).toEqual(['idx_safety_lab_reports_kind']);
    const down = [];
    migration.down({ exec: (s) => down.push(s) });
    expect(down.join('\n')).toContain('DROP TABLE IF EXISTS safety_lab_reports');
  });
});
