// Migration 023 (plan ATO-2 ruling 6): four prevention tables, idempotent, mirrored in init-postgres.sql; cleanup by runId.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import migration, { TABLES } from '../../../shared/common/migrations/023-ato-prevention.js';
import { PREVENTION_TABLES, isMissingAtoTable } from '../tables.js';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { cleanupRun, countRunRows, RUN_TABLES } from '../simulator/cleanup.js';

const EXPECTED = { kill_chain_states: 'chain_id', step_up_challenges: 'challenge_id', ato_actions: 'action_id', ato_payout_holds: 'hold_id' };
const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const PG_INDEXES = [
  "CREATE INDEX IF NOT EXISTS idx_kill_chain_states_last ON kill_chain_states ((data->>'lastEventTs'));",
  "CREATE INDEX IF NOT EXISTS idx_kill_chain_states_run ON kill_chain_states ((data->>'runId'));",
  "CREATE INDEX IF NOT EXISTS idx_step_up_challenges_status_exp ON step_up_challenges ((data->>'status'), (data->>'expiresAt'));",
  "CREATE INDEX IF NOT EXISTS idx_ato_actions_ts ON ato_actions ((data->>'ts'));",
  "CREATE INDEX IF NOT EXISTS idx_ato_actions_seller_ts ON ato_actions ((data->>'sellerId'), (data->>'ts'));",
  "CREATE INDEX IF NOT EXISTS idx_ato_actions_run ON ato_actions ((data->>'runId'));",
  "CREATE INDEX IF NOT EXISTS idx_ato_payout_holds_status_exp ON ato_payout_holds ((data->>'status'), (data->>'expiresAt'));",
  "CREATE INDEX IF NOT EXISTS idx_ato_payout_holds_run ON ato_payout_holds ((data->>'runId'));"
];

describe('023-ato-prevention migration', () => {
  it('creates the four tables with their indexes (SQLite twin) and drops them on down', () => {
    const sql = [];
    migration.up({ exec: (s) => sql.push(s) });
    expect(TABLES).toEqual(EXPECTED);
    expect(PREVENTION_TABLES).toEqual(EXPECTED);
    for (const [t, pk] of Object.entries(EXPECTED)) expect(sql.join('\n')).toMatch(new RegExp(`CREATE TABLE IF NOT EXISTS ${t}\\s*\\(\\s*${pk} TEXT PRIMARY KEY`));
    expect(sql.join('\n')).toContain("CREATE INDEX IF NOT EXISTS idx_ato_actions_seller_ts ON ato_actions (json_extract(data, '$.sellerId'), json_extract(data, '$.ts'))");
    const down = [];
    migration.down({ exec: (s) => down.push(s) });
    for (const t of Object.keys(EXPECTED)) expect(down.join('\n')).toContain(`DROP TABLE IF EXISTS ${t}`);
  });

  it('the Postgres twin and init-postgres.sql carry the same tables and indexes; both are idempotent', () => {
    const pg = read('../../../shared/common/migrations/023-ato-prevention.pg.sql');
    const init = read('../../../shared/common/init-postgres.sql');
    for (const text of [pg, init]) {
      for (const [t, pk] of Object.entries(EXPECTED)) expect(text).toContain(`CREATE TABLE IF NOT EXISTS ${t} (\n    ${pk} TEXT PRIMARY KEY,\n    data JSONB NOT NULL DEFAULT '{}',`);
      for (const idx of PG_INDEXES) expect(text).toContain(idx);
    }
    expect(pg).not.toMatch(/\bDROP\b|\bTRUNCATE\b|\bDELETE\b/);
    expect(read('../../../shared/common/migrations/index.js')).toMatch(/version: '023', name: 'ato-prevention'/);
    const ids = read('../../../shared/common/database.js');
    for (const [t, pk] of Object.entries(EXPECTED)) expect(ids).toContain(`${t}: '${pk}'`);
  });

  it('isMissingAtoTable recognises the prevention tables (and stays false for unrelated errors)', () => {
    expect(isMissingAtoTable({ code: '42P01' })).toBe(true);
    expect(isMissingAtoTable(new Error('relation "ato_actions" does not exist'))).toBe(true);
    expect(isMissingAtoTable(new Error('no such table: kill_chain_states'))).toBe(true);
    expect(isMissingAtoTable(new Error('relation "orders" does not exist'))).toBe(false);
    expect(isMissingAtoTable(new Error('ato_actions: connection reset'))).toBe(false);
  });
});

describe('cleanup covers the prevention tables (R2)', () => {
  it('RUN_TABLES lists them with the right primary keys', () => {
    for (const [t, pk] of Object.entries(EXPECTED)) expect(RUN_TABLES).toContainEqual([t, pk, expect.any(String)]);
  });
  it('counts and deletes a run\'s prevention rows, leaving other runs alone', async () => {
    const db = fakeQueryDb();
    await db.insert('ato_actions', 'action_id', 'ACT-1', { actionId: 'ACT-1', runId: 'SIM-1-P', simulated: true });
    await db.insert('ato_actions', 'action_id', 'ACT-2', { actionId: 'ACT-2', runId: 'SIM-9-Q', simulated: true });
    await db.insert('kill_chain_states', 'chain_id', 'KC-SLR-1', { chainId: 'KC-SLR-1', runId: 'SIM-1-P', simulated: true });
    await db.insert('step_up_challenges', 'challenge_id', 'CHL-1', { challengeId: 'CHL-1', runId: 'SIM-1-P', simulated: true });
    await db.insert('ato_payout_holds', 'hold_id', 'HLD-1', { holdId: 'HLD-1', runId: 'SIM-1-P', simulated: true });
    expect(await countRunRows({ getDb: () => db, runId: 'SIM-1-P' })).toMatchObject({ ato_actions: 1, kill_chain_states: 1, step_up_challenges: 1, ato_payout_holds: 1 });
    const res = await cleanupRun({ getDb: () => db, runId: 'SIM-1-P' });
    expect(res).toMatchObject({ ato_actions: 1, kill_chain_states: 1, step_up_challenges: 1, ato_payout_holds: 1 });
    expect(Object.values(await countRunRows({ getDb: () => db, runId: 'SIM-1-P' })).every(n => n === 0)).toBe(true);
    expect([...db.tables.get('ato_actions').keys()]).toEqual(['ACT-2']);
  });
  it('a missing prevention table (migration 023 not applied) counts as 0 and does not stop cleanup', async () => {
    const db = fakeQueryDb();
    const query = db.query;
    db.query = async (t, ...rest) => {
      if (Object.hasOwn(EXPECTED, t)) throw Object.assign(new Error(`relation "${t}" does not exist`), { code: '42P01' });
      return query(t, ...rest);
    };
    expect(await countRunRows({ getDb: () => db, runId: 'SIM-2-M' })).toMatchObject({ ato_actions: 0, kill_chain_states: 0, step_up_challenges: 0, ato_payout_holds: 0 });
    await expect(cleanupRun({ getDb: () => db, runId: 'SIM-2-M' })).resolves.toMatchObject({ ato_actions: 0 });
  });
});
