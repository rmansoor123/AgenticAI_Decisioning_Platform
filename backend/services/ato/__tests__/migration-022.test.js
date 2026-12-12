import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import migration, { TABLES } from '../../../shared/common/migrations/022-ato-identity.js';
import { ATO_TABLES, isMissingAtoTable } from '../tables.js';

const EXPECTED = {
  seller_identities: 'seller_id', auth_devices: 'device_id', auth_sessions: 'session_id', auth_events: 'event_id',
  account_change_journal: 'entry_id', ip_reputation: 'ip', ato_ground_truth: 'label_id'
};
const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const PG_INDEXES = [
  "CREATE INDEX IF NOT EXISTS idx_auth_events_seller_ts ON auth_events ((data->>'sellerId'), (data->>'ts'));",
  "CREATE INDEX IF NOT EXISTS idx_auth_events_ip_ts ON auth_events ((data->>'ip'), (data->>'ts'));",
  "CREATE INDEX IF NOT EXISTS idx_auth_events_device_ts ON auth_events ((data->>'deviceId'), (data->>'ts'));",
  "CREATE INDEX IF NOT EXISTS idx_auth_events_type_ts ON auth_events ((data->>'type'), (data->>'ts'));",
  "CREATE INDEX IF NOT EXISTS idx_auth_events_run ON auth_events ((data->>'runId'));",
  "CREATE INDEX IF NOT EXISTS idx_ip_reputation_runs ON ip_reputation USING gin ((data->'runIds'));",
  "CREATE INDEX IF NOT EXISTS idx_ato_ground_truth_run ON ato_ground_truth ((data->>'runId'));"
];

describe('022-ato-identity migration', () => {
  it('creates the seven tables with their indexes and the journal guard triggers (SQLite twin)', () => {
    const sql = [];
    migration.up({ exec: (s) => sql.push(s) });
    const all = sql.join('\n');
    expect(TABLES).toEqual(EXPECTED);
    for (const [t, pk] of Object.entries(EXPECTED)) expect(all).toMatch(new RegExp(`CREATE TABLE IF NOT EXISTS ${t}\\s*\\(\\s*${pk} TEXT PRIMARY KEY`));
    expect(all).toContain("CREATE INDEX IF NOT EXISTS idx_auth_events_seller_ts ON auth_events (json_extract(data, '$.sellerId'), json_extract(data, '$.ts'))");
    expect(all).toMatch(/CREATE TRIGGER IF NOT EXISTS account_change_journal_no_update BEFORE UPDATE ON account_change_journal/);
    expect(all).toMatch(/CREATE TRIGGER IF NOT EXISTS account_change_journal_no_delete BEFORE DELETE ON account_change_journal WHEN json_extract\(OLD\.data, '\$\.simulated'\) IS NOT 1/);
    const down = [];
    migration.down({ exec: (s) => down.push(s) });
    for (const t of Object.keys(EXPECTED)) expect(down.join('\n')).toContain(`DROP TABLE IF EXISTS ${t}`);
  });

  it('the Postgres twin and init-postgres.sql carry the same tables, indexes, guard function and triggers', () => {
    const pg = read('../../../shared/common/migrations/022-ato-identity.pg.sql');
    const init = read('../../../shared/common/init-postgres.sql');
    for (const text of [pg, init]) {
      for (const t of Object.keys(EXPECTED)) expect(text).toContain(`CREATE TABLE IF NOT EXISTS ${t} (`);
      for (const idx of PG_INDEXES) expect(text).toContain(idx);
      expect(text).toContain('CREATE OR REPLACE FUNCTION account_change_journal_guard() RETURNS trigger');
      expect(text).toContain("IF TG_OP = 'DELETE' AND OLD.data->>'simulated' = 'true' THEN");
      expect(text).toContain('CREATE OR REPLACE TRIGGER account_change_journal_guard BEFORE UPDATE OR DELETE ON account_change_journal FOR EACH ROW EXECUTE FUNCTION account_change_journal_guard();');
      expect(text).toContain('CREATE OR REPLACE TRIGGER account_change_journal_no_truncate BEFORE TRUNCATE ON account_change_journal FOR EACH STATEMENT EXECUTE FUNCTION account_change_journal_guard();');
    }
    expect(init.indexOf('-- ATO identity (migration 022)')).toBeGreaterThan(init.indexOf('-- AI Trust & Safety phase e (migration 021)'));
    expect(init.indexOf('-- ATO identity (migration 022)')).toBeLessThan(init.indexOf('CREATE TABLE IF NOT EXISTS schema_migrations'));
  });

  it('is registered as 022 and the id-field map knows every table', () => {
    expect(read('../../../shared/common/migrations/index.js')).toContain("{ version: '022', name: 'ato-identity', migration: atoIdentity }");
    const db = read('../../../shared/common/database.js');
    for (const [t, pk] of Object.entries(EXPECTED)) expect(db).toContain(`${t}: '${pk}'`);
  });

  it('isMissingAtoTable recognises a missing ATO table and nothing else', () => {
    expect(ATO_TABLES).toEqual(EXPECTED);
    expect(isMissingAtoTable({ code: '42P01' })).toBe(true);
    expect(isMissingAtoTable(new Error('relation "auth_events" does not exist'))).toBe(true);
    expect(isMissingAtoTable(new Error('no such table: seller_identities'))).toBe(true);
    expect(isMissingAtoTable(new Error('relation "listings" does not exist'))).toBe(false);
    expect(isMissingAtoTable(new Error('connection refused'))).toBe(false);
  });
});
