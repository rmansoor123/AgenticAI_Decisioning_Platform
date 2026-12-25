// backend/services/kya/__tests__/migration-032.test.js — plan K3 Task 1: idempotent DDL mirrored in init-postgres.sql, its own
// table map (boot probes KYA_TABLES only, ruling R14), and the missing-table test that switches off only K3.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import migration, { TABLES, INDEXES, GIN_INDEXES } from '../../../shared/common/migrations/032-kya-behaviour.js';
import { TABLES as K1_TABLES } from '../../../shared/common/migrations/030-kya-identity.js';
import { KYA_TABLES, KYA_K2_TABLES, isMissingKyaTable, isMissingKyaK2Table } from '../tables.js';
import { createBehaviourStores } from '../behaviour/stores.js';
import { KYA_K3_TABLES, isMissingK3Table } from '../k3-tables.js';

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const missing = (t) => Object.assign(new Error(`relation "${t}" does not exist`), { code: '42P01' });
const names = (sql, re) => [...sql.matchAll(re)].map(m => m[1]).sort();
const TABLE_RE = /CREATE TABLE IF NOT EXISTS (\w+)/g;
const INDEX_RE = /CREATE INDEX IF NOT EXISTS (\w+)/g;

/** A field of `data`, or the table's own column. */
const pgColumn = (f) => (f === 'created_at' ? f : `(data->>'${f}')`);

describe('migration 032', () => {
  const pg = read('../../../shared/common/migrations/032-kya-behaviour.pg.sql');
  const jsRun = (step) => { const run = []; migration[step]({ exec: (s) => run.push(s) }); return run.join('\n'); };
  it('the Postgres file holds the DDL of all three tables and every index, idempotent', () => {
    expect(TABLES).toEqual({ kya_behaviour: 'behaviour_id', kya_campaigns: 'campaign_id', kya_reputation_events: 'event_id' });
    for (const [t, pk] of Object.entries(TABLES)) expect(pg).toContain(`CREATE TABLE IF NOT EXISTS ${t} (\n    ${pk} TEXT PRIMARY KEY,\n    data JSONB NOT NULL DEFAULT '{}',\n    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),\n    updated_at TIMESTAMPTZ\n);`);
    for (const [t, s, fs] of INDEXES) expect(pg).toContain(`CREATE INDEX IF NOT EXISTS idx_${t}_${s} ON ${t} (${fs.map(pgColumn).join(', ')});`);
    for (const [t, s, f] of GIN_INDEXES) expect(pg).toContain(`CREATE INDEX IF NOT EXISTS idx_${t}_${s} ON ${t} USING GIN ((data->'${f}'));`);
    expect(pg).not.toMatch(/\b(DROP|ALTER|DELETE|TRUNCATE)\b/i);
    expect(pg).not.toMatch(/CREATE (TABLE|INDEX) (?!IF NOT EXISTS)/);
    expect(INDEXES.map(([t, s]) => `${t}.${s}`)).toEqual([
      ...['ts', 'operator', 'run', 'request', 'operator_created', 'operator_ts'].map(s => `kya_behaviour.${s}`), 'kya_campaigns.operator', 'kya_campaigns.status',
      ...['ts', 'operator', 'run'].map(s => `kya_reputation_events.${s}`)
    ]);
    expect(GIN_INDEXES).toEqual([['kya_campaigns', 'run_ids', 'runIds']]);
  });
  it('the farm job\'s two reads of kya_behaviour have an index of just their expressions', async () => {
    const asked = [];
    const db = { query: async (_t, where) => { asked.push(where); return []; }, raw: async (sql) => { asked.push(sql); return []; } };
    const { behaviour } = createBehaviourStores(() => db);
    await behaviour.listByOperatorInRun('KOP-AAAAAAAAAAAAAAAA', null, '2026-12-24T00:00:00.000Z', 10);
    await behaviour.operatorIdsSince(null, '2026-12-24T00:00:00.000Z', { from: 'KOP-A' });
    const [rows, operators] = asked;
    const order = /ORDER BY (\w+) DESC LIMIT/.exec(read('../../../shared/common/database-pg.js').split('async query(')[1])[1];   // query() has its own order
    expect(rows).toContain("data->>'operatorId' = ?");
    expect(pg).toContain(`idx_kya_behaviour_operator_created ON kya_behaviour ((data->>'operatorId'), ${order});`);   // read backwards: the newest first
    expect(operators).toMatch(/SELECT DISTINCT data->>'operatorId' .* data->>'ts' >= \? AND data->>'operatorId' >= \? .*ORDER BY 1/);
    expect(pg).toContain("idx_kya_behaviour_operator_ts ON kya_behaviour ((data->>'operatorId'), (data->>'ts'));");
  });
  it('init-postgres.sql holds the same statements, after the 031 block', () => {
    const init = read('../../../shared/common/init-postgres.sql');
    const body = pg.slice(pg.indexOf('CREATE TABLE')).trim();
    expect(init).toContain(body);
    expect(init.indexOf(body)).toBeGreaterThan(init.indexOf('idx_pay_checkouts_agent_ref'));
  });
  it('the SQLite twin makes the same tables and B-tree indexes (it has no GIN), and drops only those', () => {
    const up = jsRun('up'); const down = jsRun('down');
    expect(names(up, TABLE_RE)).toEqual(names(pg, TABLE_RE));
    expect(names(up, INDEX_RE)).toEqual(names(pg, INDEX_RE).filter(n => n !== 'idx_kya_campaigns_run_ids'));
    expect(names(down, /DROP TABLE IF EXISTS (\w+)/g)).toEqual(names(up, TABLE_RE));
    expect(names(down, /DROP INDEX IF EXISTS (\w+)/g)).toEqual(names(up, INDEX_RE));
  });
  it('is registered after 031; the id map knows all three; K1 and K2 maps are unchanged', () => {
    expect(read('../../../shared/common/migrations/index.js')).toMatch(/\{ version: '031', name: 'kya-verification', migration: kyaVerification \},\n\s+\{ version: '032', name: 'kya-behaviour', migration: kyaBehaviour \}/);
    const db = read('../../../shared/common/database.js');
    for (const [t, pk] of Object.entries(TABLES)) expect(db).toContain(`${t}: '${pk}'`);
    expect(KYA_K3_TABLES).toEqual(TABLES);
    expect(Object.isFrozen(KYA_K3_TABLES)).toBe(true);
    expect(KYA_TABLES).toEqual(K1_TABLES);
    for (const t of Object.keys(TABLES)) { expect(KYA_TABLES).not.toHaveProperty(t); expect(KYA_K2_TABLES).not.toHaveProperty(t); }
  });
  it('a missing K3 table is told apart from a missing K1 or K2 table', () => {
    for (const t of Object.keys(KYA_K3_TABLES)) { expect(isMissingK3Table(missing(t)), t).toBe(true); expect(isMissingKyaTable(missing(t)), t).toBe(false); expect(isMissingKyaK2Table(missing(t)), t).toBe(false); }
    for (const t of [...Object.keys(KYA_TABLES), ...Object.keys(KYA_K2_TABLES), 'pay_checkouts']) expect(isMissingK3Table(missing(t)), t).toBe(false);
    expect(isMissingK3Table(new Error('no such table: kya_campaigns'))).toBe(true);
    expect(isMissingK3Table(Object.assign(new Error('column x does not exist'), { code: '42703' }))).toBe(false);
  });
});
