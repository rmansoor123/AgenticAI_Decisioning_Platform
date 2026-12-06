import { describe, it, expect } from 'vitest';
import migration from '../../../../shared/common/migrations/014-ai-trust-safety.js';

const TABLES = {
  safety_policies: 'policy_id',
  safety_verdicts: 'verdict_id',
  safety_controls: 'control_id',
  containment_events: 'event_id',
  capability_manifests: 'agent_id'
};

describe('014-ai-trust-safety migration', () => {
  it('creates every phase (a) table with the standard schema', () => {
    const statements = [];
    migration.up({ exec: (sql) => statements.push(sql) });
    const sql = statements.join('\n');
    for (const [table, pk] of Object.entries(TABLES)) {
      expect(sql).toContain(`CREATE TABLE IF NOT EXISTS ${table}`);
      expect(sql).toMatch(new RegExp(`${table}\\s*\\(\\s*${pk} TEXT PRIMARY KEY`));
    }
  });

  it('drops the tables on down()', () => {
    const statements = [];
    migration.down({ exec: (sql) => statements.push(sql) });
    for (const table of Object.keys(TABLES)) {
      expect(statements.join('\n')).toContain(`DROP TABLE IF EXISTS ${table}`);
    }
  });
});
