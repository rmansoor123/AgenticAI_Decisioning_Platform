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

describe('017-ai-trust-safety-b2a-indexes migration', () => {
  it('creates idempotent expression indexes (SQLite) matching the Postgres twin and init-postgres.sql', async () => {
    const m = await import('../../../../shared/common/migrations/017-ai-trust-safety-b2a-indexes.js');
    const { readFileSync } = await import('fs');
    const statements = [];
    m.up({ exec: (sql) => statements.push(sql) });
    expect(statements).toContain("CREATE INDEX IF NOT EXISTS idx_messages_state_reason ON messages (json_extract(data, '$.deliveryState'), json_extract(data, '$.holdReason'))");
    expect(statements.every(s => s.startsWith('CREATE INDEX IF NOT EXISTS'))).toBe(true);
    const pg = readFileSync(new URL('../../../../shared/common/migrations/017-ai-trust-safety-b2a-indexes.pg.sql', import.meta.url), 'utf8');
    const init = readFileSync(new URL('../../../../shared/common/init-postgres.sql', import.meta.url), 'utf8');
    for (const [name] of m.INDEXES) {
      expect(pg).toContain(`CREATE INDEX IF NOT EXISTS ${name} `);
      expect(init).toContain(`CREATE INDEX IF NOT EXISTS ${name} `);
    }
  });
});
