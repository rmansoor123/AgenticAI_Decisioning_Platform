// Migration 024 (plan ATO-3 rulings 14, 17): seller_notifications + recovery indexes, idempotent, mirrored in
// init-postgres.sql; cleanup by runId covers the notification table and the run-tagged simulated rows of the shared tables.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import migration, { TABLES } from '../../../shared/common/migrations/024-ato-recovery.js';
import { NOTIFICATION_TABLES, SHARED_RUN_TABLES, isMissingAtoTable } from '../tables.js';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { cleanupRun, countRunRows, RUN_TABLES } from '../simulator/cleanup.js';

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const PG_INDEXES = [
  "CREATE INDEX IF NOT EXISTS idx_seller_notifications_seller_created ON seller_notifications ((data->>'sellerId'), (data->>'createdAt'));",
  "CREATE INDEX IF NOT EXISTS idx_seller_notifications_created ON seller_notifications ((data->>'createdAt'));",
  "CREATE INDEX IF NOT EXISTS idx_seller_notifications_case ON seller_notifications ((data->>'caseId'));",
  "CREATE INDEX IF NOT EXISTS idx_seller_notifications_run ON seller_notifications ((data->>'runId'));",
  "CREATE INDEX IF NOT EXISTS idx_ato_payout_holds_case ON ato_payout_holds ((data->>'caseId'));",
  "CREATE INDEX IF NOT EXISTS idx_cases_checkpoint_created ON cases ((data->>'checkpoint'), (data->>'createdAt'));",
  "CREATE INDEX IF NOT EXISTS idx_cases_seller_checkpoint ON cases ((data->>'sellerId'), (data->>'checkpoint'));",
  "CREATE INDEX IF NOT EXISTS idx_cases_run ON cases ((data->>'runId'));",
  "CREATE INDEX IF NOT EXISTS idx_risk_events_run ON risk_events ((data->>'runId'));",
  "CREATE INDEX IF NOT EXISTS idx_safety_labels_run ON safety_labels ((data->>'runId'));"
];

describe('024-ato-recovery migration', () => {
  it('creates seller_notifications with its indexes (SQLite twin) and drops only what it created', () => {
    const sql = [];
    migration.up({ exec: (s) => sql.push(s) });
    expect(TABLES).toEqual({ seller_notifications: 'notification_id' });
    expect(NOTIFICATION_TABLES).toEqual(TABLES);
    expect(sql.join('\n')).toMatch(/CREATE TABLE IF NOT EXISTS seller_notifications\s*\(\s*notification_id TEXT PRIMARY KEY/);
    expect(sql.join('\n')).toContain("CREATE INDEX IF NOT EXISTS idx_cases_run ON cases (json_extract(data, '$.runId'))");
    const down = [];
    migration.down({ exec: (s) => down.push(s) });
    expect(down.join('\n')).toContain('DROP TABLE IF EXISTS seller_notifications');
    expect(down.join('\n')).not.toMatch(/DROP TABLE IF EXISTS (cases|risk_events|safety_labels|ato_payout_holds)\b/);
  });

  it('the Postgres twin and init-postgres.sql carry the same table and indexes; idempotent, no destructive statement', () => {
    const pg = read('../../../shared/common/migrations/024-ato-recovery.pg.sql');
    const init = read('../../../shared/common/init-postgres.sql');
    for (const text of [pg, init]) {
      expect(text).toContain("CREATE TABLE IF NOT EXISTS seller_notifications (\n    notification_id TEXT PRIMARY KEY,\n    data JSONB NOT NULL DEFAULT '{}',");
      for (const idx of PG_INDEXES) expect(text).toContain(idx);
    }
    expect(pg).not.toMatch(/\bDROP\b|\bTRUNCATE\b|\bDELETE\b/);
    // 024 indexes ato_payout_holds (023): the init block must come after the 023 block
    expect(init.indexOf('idx_ato_payout_holds_case')).toBeGreaterThan(init.indexOf('CREATE TABLE IF NOT EXISTS ato_payout_holds'));
    expect(read('../../../shared/common/migrations/index.js')).toMatch(/version: '024', name: 'ato-recovery'/);
    expect(read('../../../shared/common/database.js')).toContain("seller_notifications: 'notification_id'");
  });

  it('isMissingAtoTable recognises seller_notifications', () => {
    expect(isMissingAtoTable(new Error('relation "seller_notifications" does not exist'))).toBe(true);
    expect(isMissingAtoTable(new Error('seller_notifications: connection reset'))).toBe(false);
  });
});

describe('cleanup covers notifications and the run-tagged shared rows (ruling 17)', () => {
  const seed = (db, runId, { realLabel = false } = {}) => Promise.all([
    db.insert('seller_notifications', 'notification_id', 'NTF-1', { notificationId: 'NTF-1', runId, simulated: true }),
    db.insert('safety_labels', 'label_id', 'LBL-1', { labelId: 'LBL-1', runId, simulated: !realLabel }),
    db.insert('risk_events', 'event_id', 'RE-ATO-FL-1', { eventId: 'RE-ATO-FL-1', runId, simulated: true }),
    db.insert('cases', 'case_id', 'CASE-ATO-000000000001', { caseId: 'CASE-ATO-000000000001', runId, simulated: true }),
    db.insert('cases', 'case_id', 'CASE-OTHER', { caseId: 'CASE-OTHER' })   // untagged: never touched
  ]);

  it('RUN_TABLES lists the new tables with their primary keys', () => {
    for (const [t, pk] of Object.entries({ ...NOTIFICATION_TABLES, ...SHARED_RUN_TABLES })) expect(RUN_TABLES).toContainEqual([t, pk, expect.any(String)]);
  });

  it('counts and deletes them by runId; untagged rows stay', async () => {
    const db = fakeQueryDb();
    await seed(db, 'SIM-3-C');
    expect(await countRunRows({ getDb: () => db, runId: 'SIM-3-C' })).toMatchObject({ seller_notifications: 1, safety_labels: 1, risk_events: 1, cases: 1 });
    await cleanupRun({ getDb: () => db, runId: 'SIM-3-C' });
    expect(Object.values(await countRunRows({ getDb: () => db, runId: 'SIM-3-C' })).every(n => n === 0)).toBe(true);
    expect(await db.getById('cases', 'case_id', 'CASE-OTHER')).not.toBeNull();
  });

  it('a non-simulated shared row tagged with the run stops the cleanup before anything is deleted', async () => {
    const db = fakeQueryDb();
    await seed(db, 'SIM-3-D', { realLabel: true });
    await expect(cleanupRun({ getDb: () => db, runId: 'SIM-3-D' })).rejects.toMatchObject({ code: 'shared_row_not_simulated' });
    expect(await db.getById('seller_notifications', 'notification_id', 'NTF-1')).not.toBeNull();
  });

  it('a missing seller_notifications table (024 not applied) counts as 0 rows', async () => {
    const inner = fakeQueryDb();
    const db = { ...inner, query: async (t, ...r) => { if (t === 'seller_notifications') throw Object.assign(new Error('relation "seller_notifications" does not exist'), { code: '42P01' }); return inner.query(t, ...r); } };
    expect(await countRunRows({ getDb: () => db, runId: 'SIM-3-E' })).toMatchObject({ seller_notifications: 0 });
  });
});
