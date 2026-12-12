import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import migration, { TABLES } from '../../../../shared/common/migrations/021-ai-trust-safety-e.js';
import { PHASE_E_TABLES, isMissingPhaseETable } from '../governance/tables.js';

const EXPECTED = { safety_audit_log: 'entry_id', safety_appeals: 'appeal_id', safety_fairness_audits: 'audit_id', safety_reviewers: 'reviewer_id' };
const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');

describe('021-ai-trust-safety-e migration', () => {
  it('creates the four phase e tables, unique chain indexes and append-only triggers (SQLite twin)', () => {
    const sql = [];
    migration.up({ exec: (s) => sql.push(s) });
    const all = sql.join('\n');
    expect(TABLES).toEqual(EXPECTED);
    for (const [t, pk] of Object.entries(EXPECTED)) expect(all).toMatch(new RegExp(`CREATE TABLE IF NOT EXISTS ${t}\\s*\\(\\s*${pk} TEXT PRIMARY KEY`));
    expect(all).toContain("CREATE UNIQUE INDEX IF NOT EXISTS uq_safety_audit_log_seq ON safety_audit_log (json_extract(data, '$.seq'))");
    expect(all).toContain("CREATE UNIQUE INDEX IF NOT EXISTS uq_safety_audit_log_prev ON safety_audit_log (json_extract(data, '$.prevHash'))");
    expect(all).toContain("CREATE UNIQUE INDEX IF NOT EXISTS uq_safety_reviewers_token ON safety_reviewers (json_extract(data, '$.tokenSha256'))");
    expect(all).toContain("CREATE INDEX IF NOT EXISTS idx_cases_entity ON cases (json_extract(data, '$.entityId'))");
    expect(all).toMatch(/CREATE TRIGGER IF NOT EXISTS safety_audit_log_no_update BEFORE UPDATE ON safety_audit_log/);
    expect(all).toMatch(/CREATE TRIGGER IF NOT EXISTS safety_audit_log_no_delete BEFORE DELETE ON safety_audit_log/);
    const down = [];
    migration.down({ exec: (s) => down.push(s) });
    for (const t of Object.keys(EXPECTED)) expect(down.join('\n')).toContain(`DROP TABLE IF EXISTS ${t}`);
    expect(down.join('\n')).toContain('DROP INDEX IF EXISTS idx_cases_entity');
  });

  it('the Postgres twin and init-postgres.sql carry the same tables, indexes, function and triggers', () => {
    const pg = read('../../../../shared/common/migrations/021-ai-trust-safety-e.pg.sql');
    const init = read('../../../../shared/common/init-postgres.sql');
    for (const text of [pg, init]) {
      for (const t of Object.keys(EXPECTED)) expect(text).toContain(`CREATE TABLE IF NOT EXISTS ${t} (`);
      expect(text).toContain("CREATE UNIQUE INDEX IF NOT EXISTS uq_safety_audit_log_seq ON safety_audit_log (((data->>'seq')::bigint));");
      expect(text).toContain("CREATE UNIQUE INDEX IF NOT EXISTS uq_safety_audit_log_prev ON safety_audit_log ((data->>'prevHash'));");
      expect(text).toContain("CREATE UNIQUE INDEX IF NOT EXISTS uq_safety_reviewers_token ON safety_reviewers ((data->>'tokenSha256'));");
      expect(text).toContain("CREATE INDEX IF NOT EXISTS idx_cases_entity ON cases ((data->>'entityId'));");
      expect(text).toContain('CREATE OR REPLACE FUNCTION safety_audit_log_append_only() RETURNS trigger');
      // plan e L2: AuditLog.isUniqueViolation matches this exact message on an entry_id collision (upsert -> BEFORE UPDATE)
      expect(text).toContain("RAISE EXCEPTION 'safety_audit_log is append-only (% rejected)', TG_OP;");
      expect(text).toContain('CREATE OR REPLACE TRIGGER safety_audit_log_append_only BEFORE UPDATE OR DELETE ON safety_audit_log FOR EACH ROW EXECUTE FUNCTION safety_audit_log_append_only();');
      expect(text).toContain('CREATE OR REPLACE TRIGGER safety_audit_log_no_truncate BEFORE TRUNCATE ON safety_audit_log FOR EACH STATEMENT EXECUTE FUNCTION safety_audit_log_append_only();');
      // plan e F4: re-filing after a decision is allowed, so appeals carry no unique index
      expect(text).not.toMatch(/UNIQUE INDEX[^;]*safety_appeals/);
    }
    expect(init.indexOf('-- AI Trust & Safety phase e (migration 021)')).toBeLessThan(init.indexOf('CREATE TABLE IF NOT EXISTS schema_migrations'));
  });

  it('is registered as 021 and the id-field map knows every table', () => {
    expect(read('../../../../shared/common/migrations/index.js')).toContain("{ version: '021', name: 'ai-trust-safety-e', migration: aiTrustSafetyE }");
    const db = read('../../../../shared/common/database.js');
    for (const [t, pk] of Object.entries(EXPECTED)) expect(db).toContain(`${t}: '${pk}'`);
  });

  it('isMissingPhaseETable recognises a missing phase e table and nothing else', () => {
    expect(PHASE_E_TABLES).toEqual(Object.keys(EXPECTED));
    expect(isMissingPhaseETable({ code: '42P01' })).toBe(true);
    expect(isMissingPhaseETable(new Error('relation "safety_appeals" does not exist'))).toBe(true);
    expect(isMissingPhaseETable(new Error('no such table: safety_audit_log'))).toBe(true);
    expect(isMissingPhaseETable(new Error('relation "listings" does not exist'))).toBe(false);
    expect(isMissingPhaseETable(new Error('connection refused'))).toBe(false);
  });
});
