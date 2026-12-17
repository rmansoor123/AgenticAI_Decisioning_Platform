// backend/services/payments/__tests__/migration-027.test.js — plan P2 ruling 20: idempotent, mirrored in init-postgres.sql,
// registered, id map; missing-table detection is table-specific; cleanup covers the new tables and tolerates their absence.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import migration, { TABLES } from '../../../shared/common/migrations/027-payments-prevention.js';
import { PREVENTION_TABLES, PAYMENTS_TABLES, isMissingPreventionTable, isMissingPaymentsTable } from '../tables.js';
import { RUN_TABLES, countRunRows, cleanupRun } from '../simulator/cleanup.js';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const PG = [
  "CREATE TABLE IF NOT EXISTS pay_actions (\n    action_id TEXT PRIMARY KEY,\n    data JSONB NOT NULL DEFAULT '{}',",
  "CREATE TABLE IF NOT EXISTS pay_holds (\n    hold_id TEXT PRIMARY KEY,\n    data JSONB NOT NULL DEFAULT '{}',",
  "CREATE INDEX IF NOT EXISTS idx_pay_actions_checkout ON pay_actions ((data->>'checkoutId'));",
  "CREATE INDEX IF NOT EXISTS idx_pay_actions_ts ON pay_actions ((data->>'ts'));",
  "CREATE INDEX IF NOT EXISTS idx_pay_actions_policy_ts ON pay_actions ((data->>'policyId'), (data->>'ts'));",
  "CREATE INDEX IF NOT EXISTS idx_pay_actions_run ON pay_actions ((data->>'runId'));",
  "CREATE INDEX IF NOT EXISTS idx_pay_holds_target_exp ON pay_holds ((data->>'targetRef'), (data->>'expiresAt'));",
  "CREATE INDEX IF NOT EXISTS idx_pay_holds_held ON pay_holds ((data->>'heldAt'));",
  "CREATE INDEX IF NOT EXISTS idx_pay_holds_run ON pay_holds ((data->>'runId'));"
];
const missing = (table) => Object.assign(new Error(`relation "${table}" does not exist`), { code: '42P01' });

describe('027-payments-prevention migration', () => {
  it('SQLite twin creates and drops only the two P2 tables', () => {
    const up = []; migration.up({ exec: (s) => up.push(s) });
    expect(TABLES).toEqual(PREVENTION_TABLES);
    expect(up.filter(s => /CREATE TABLE/.test(s))).toHaveLength(2);
    const down = []; migration.down({ exec: (s) => down.push(s) });
    expect(down.join('\n')).toMatch(/DROP TABLE IF EXISTS pay_holds/);
    expect(down.join('\n')).not.toMatch(/DROP TABLE IF EXISTS (pay_checkouts|pay_scores|pay_cards|pay_ground_truth|risk_events)\b/);
  });
  it('the Postgres twin and init-postgres.sql carry the same DDL; idempotent; no destructive statement; registered; id map', () => {
    const pg = read('../../../shared/common/migrations/027-payments-prevention.pg.sql');
    for (const text of [pg, read('../../../shared/common/init-postgres.sql')]) for (const s of PG) expect(text).toContain(s);
    const norm = (x) => x.replace(/\s+/g, ' ').trim();
    const body = pg.split('\n').filter(l => !l.startsWith('--')).join('\n');
    expect(norm(read('../../../shared/common/init-postgres.sql'))).toContain(norm(body));
    expect(body.match(/created_at TIMESTAMPTZ NOT NULL DEFAULT NOW\(\),\s+updated_at TIMESTAMPTZ/g)).toHaveLength(2);
    expect(pg).not.toMatch(/\bDROP\b|\bTRUNCATE\b|\bDELETE\b|\bALTER\b/);
    expect(read('../../../shared/common/migrations/index.js')).toMatch(/version: '027', name: 'payments-prevention'/);
    const db = read('../../../shared/common/database.js');
    for (const [t, pk] of Object.entries(PREVENTION_TABLES)) expect(db).toContain(`${t}: '${pk}'`);
  });
  it('P1 tables and their helper are unchanged; isMissingPreventionTable names only the P2 tables', () => {
    expect(Object.keys(PAYMENTS_TABLES)).toEqual(['pay_cards', 'pay_checkouts', 'pay_scores', 'pay_ground_truth']);
    expect(isMissingPaymentsTable(missing('pay_actions'))).toBe(false);
    expect(isMissingPreventionTable(missing('pay_actions'))).toBe(true);
    expect(isMissingPreventionTable(missing('pay_holds'))).toBe(true);
    expect(isMissingPreventionTable(new Error('no such table: pay_holds'))).toBe(true);
    expect(isMissingPreventionTable(Object.assign(new Error(''), { code: '42P01' }))).toBe(true);
    expect(isMissingPreventionTable(missing('pay_checkouts'))).toBe(false);
    expect(isMissingPreventionTable(Object.assign(new Error('column "x" of relation "pay_actions" does not exist'), { code: '42703' }))).toBe(false);
    expect(isMissingPreventionTable(new Error('connection refused'))).toBe(false);
    expect(isMissingPreventionTable(null)).toBe(false);
  });
  it('cleanup covers pay_actions and pay_holds by runId and counts them as 0 when migration 027 is missing', async () => {
    expect(RUN_TABLES.map(t => t[0])).toEqual(['pay_checkouts', 'pay_scores', 'pay_cards', 'pay_ground_truth', 'risk_events', 'pay_actions', 'pay_holds', 'pay_disputes', 'pay_dispute_evidence', 'pay_losses']);
    const db = fakeQueryDb();
    await db.insert('pay_actions', 'action_id', 'PAC-AAAA', { actionId: 'PAC-AAAA', runId: 'PSIM-C', simulated: true });
    await db.insert('pay_holds', 'hold_id', 'PHD-AAAA', { holdId: 'PHD-AAAA', runId: 'PSIM-C', simulated: true });
    await db.insert('pay_actions', 'action_id', 'PAC-OTHER', { actionId: 'PAC-OTHER', runId: 'PSIM-D', simulated: true });
    expect(await countRunRows({ getDb: () => db, runId: 'PSIM-C' })).toMatchObject({ pay_actions: 1, pay_holds: 1 });
    expect(await cleanupRun({ getDb: () => db, runId: 'PSIM-C' })).toMatchObject({ pay_actions: 1, pay_holds: 1 });
    expect(await countRunRows({ getDb: () => db, runId: 'PSIM-C' })).toMatchObject({ pay_actions: 0, pay_holds: 0 });
    expect(await countRunRows({ getDb: () => db, runId: 'PSIM-D' })).toMatchObject({ pay_actions: 1 });
    const no027 = { ...db, query: async (t, ...a) => { if (t === 'pay_actions' || t === 'pay_holds') throw missing(t); return db.query(t, ...a); } };
    expect(await countRunRows({ getDb: () => no027, runId: 'PSIM-D' })).toMatchObject({ pay_actions: 0, pay_holds: 0 });
    const broken = { ...db, query: async (t, ...a) => { if (t === 'pay_actions') throw new Error('connection refused'); return db.query(t, ...a); } };
    await expect(countRunRows({ getDb: () => broken, runId: 'PSIM-D' })).rejects.toThrow(/connection refused/);
  });
  it('cleanup refuses a non-simulated action row carrying the run tag before deleting anything', async () => {
    const db = fakeQueryDb();
    await db.insert('pay_scores', 'checkout_id', 'CHK-X', { checkoutId: 'CHK-X', runId: 'PSIM-E', simulated: true });
    await db.insert('pay_actions', 'action_id', 'PAC-REAL', { actionId: 'PAC-REAL', runId: 'PSIM-E', simulated: false });
    await expect(cleanupRun({ getDb: () => db, runId: 'PSIM-E' })).rejects.toMatchObject({ code: 'not_simulated' });
    expect(await countRunRows({ getDb: () => db, runId: 'PSIM-E' })).toMatchObject({ pay_scores: 1, pay_actions: 1 });
  });
});
