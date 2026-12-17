// backend/services/payments/__tests__/migration-028.test.js — plan P3 Task 1 (ruling 1): idempotent, mirrored in
// init-postgres.sql, registered, id map; missing-table detection is table-specific; cleanup covers the new tables and
// tolerates their absence.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import migration, { TABLES } from '../../../shared/common/migrations/028-payments-disputes.js';
import { DISPUTE_TABLES, LEDGER_TABLE, PAYMENTS_TABLES, PREVENTION_TABLES, isMissingDisputeTable, isMissingPreventionTable, isMissingPaymentsTable } from '../tables.js';
import { RUN_TABLES, countRunRows, cleanupRun } from '../simulator/cleanup.js';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const table = (name, pk) => `CREATE TABLE IF NOT EXISTS ${name} (\n    ${pk} TEXT PRIMARY KEY,\n    data JSONB NOT NULL DEFAULT '{}',`;
const PG = [
  table('pay_disputes', 'dispute_id'), table('pay_dispute_evidence', 'evidence_id'), table('pay_losses', 'loss_id'), table('financial_ledger', 'entry_id'),
  "CREATE INDEX IF NOT EXISTS idx_pay_disputes_checkout ON pay_disputes ((data->>'checkoutId'));",
  "CREATE INDEX IF NOT EXISTS idx_pay_disputes_state ON pay_disputes ((data->>'state'));",
  "CREATE INDEX IF NOT EXISTS idx_pay_disputes_opened ON pay_disputes ((data->>'openedAt'));",
  "CREATE INDEX IF NOT EXISTS idx_pay_disputes_followups ON pay_disputes ((data->>'followUpsDone'));",
  "CREATE INDEX IF NOT EXISTS idx_pay_disputes_run ON pay_disputes ((data->>'runId'));",
  "CREATE INDEX IF NOT EXISTS idx_pay_dispute_evidence_dispute ON pay_dispute_evidence ((data->>'disputeId'));",
  "CREATE INDEX IF NOT EXISTS idx_pay_dispute_evidence_run ON pay_dispute_evidence ((data->>'runId'));",
  "CREATE INDEX IF NOT EXISTS idx_pay_losses_ts ON pay_losses ((data->>'ts'));",
  "CREATE INDEX IF NOT EXISTS idx_pay_losses_checkout ON pay_losses ((data->>'checkoutId'));",
  "CREATE INDEX IF NOT EXISTS idx_pay_losses_source ON pay_losses ((data->>'source'));",
  "CREATE INDEX IF NOT EXISTS idx_pay_losses_run ON pay_losses ((data->>'runId'));",
  "CREATE INDEX IF NOT EXISTS idx_financial_ledger_reference ON financial_ledger ((data->>'reference'));",
  "CREATE INDEX IF NOT EXISTS idx_financial_ledger_group ON financial_ledger ((data->>'ledgerEntryGroup'));"
];
const missing = (t) => Object.assign(new Error(`relation "${t}" does not exist`), { code: '42P01' });

describe('028-payments-disputes migration', () => {
  it('SQLite twin creates and drops only the four 028 tables', () => {
    const up = []; migration.up({ exec: (s) => up.push(s) });
    expect(TABLES).toEqual({ ...DISPUTE_TABLES, ...LEDGER_TABLE });
    expect(up.filter(s => /CREATE TABLE/.test(s))).toHaveLength(4);
    const down = []; migration.down({ exec: (s) => down.push(s) });
    expect(down.join('\n')).toMatch(/DROP TABLE IF EXISTS pay_losses/);
    expect(down.join('\n')).not.toMatch(/DROP TABLE IF EXISTS (pay_checkouts|pay_scores|pay_actions|pay_holds|risk_events|cases)\b/);
  });
  it('the Postgres twin and init-postgres.sql carry the same DDL; idempotent; no destructive statement; registered; id map', () => {
    const pg = read('../../../shared/common/migrations/028-payments-disputes.pg.sql');
    for (const text of [pg, read('../../../shared/common/init-postgres.sql')]) for (const s of PG) expect(text).toContain(s);
    const norm = (x) => x.replace(/\s+/g, ' ').trim();
    const body = pg.split('\n').filter(l => !l.startsWith('--')).join('\n');
    expect(norm(read('../../../shared/common/init-postgres.sql'))).toContain(norm(body));
    expect(body.match(/created_at TIMESTAMPTZ NOT NULL DEFAULT NOW\(\),\s+updated_at TIMESTAMPTZ/g)).toHaveLength(4);
    expect(pg).not.toMatch(/\bDROP\b|\bTRUNCATE\b|\bDELETE\b|\bALTER\b/);
    expect(read('../../../shared/common/migrations/index.js')).toMatch(/version: '028', name: 'payments-disputes'/);
    const db = read('../../../shared/common/database.js');
    for (const [t, pk] of Object.entries({ ...DISPUTE_TABLES, ...LEDGER_TABLE })) expect(db).toContain(`${t}: '${pk}'`);
  });
  it('P1 and P2 helpers are unchanged; isMissingDisputeTable names only the 028 tables', () => {
    expect(Object.keys(PAYMENTS_TABLES)).toEqual(['pay_cards', 'pay_checkouts', 'pay_scores', 'pay_ground_truth']);
    expect(Object.keys(PREVENTION_TABLES)).toEqual(['pay_actions', 'pay_holds']);
    for (const t of ['pay_disputes', 'pay_dispute_evidence', 'pay_losses', 'financial_ledger']) {
      expect(isMissingDisputeTable(missing(t))).toBe(true);
      expect(isMissingPaymentsTable(missing(t))).toBe(false);
      expect(isMissingPreventionTable(missing(t))).toBe(false);
    }
    expect(isMissingDisputeTable(new Error('no such table: pay_losses'))).toBe(true);
    expect(isMissingDisputeTable(Object.assign(new Error(''), { code: '42P01' }))).toBe(true);
    expect(isMissingDisputeTable(missing('pay_actions'))).toBe(false);
    expect(isMissingDisputeTable(Object.assign(new Error('column "x" of relation "pay_disputes" does not exist'), { code: '42703' }))).toBe(false);
    expect(isMissingDisputeTable(new Error('connection refused'))).toBe(false);
    expect(isMissingDisputeTable(null)).toBe(false);
  });
  it('cleanup covers the three run-tagged 028 tables by runId and counts them as 0 when migration 028 is missing', async () => {
    expect(RUN_TABLES.map(t => t[0])).toEqual(['pay_checkouts', 'pay_scores', 'pay_cards', 'pay_ground_truth', 'risk_events', 'pay_actions', 'pay_holds', 'pay_disputes', 'pay_dispute_evidence', 'pay_losses']);
    const db = fakeQueryDb();
    await db.insert('pay_disputes', 'dispute_id', 'PDS-a', { disputeId: 'PDS-a', runId: 'PSIM-C', simulated: true });
    await db.insert('pay_dispute_evidence', 'evidence_id', 'PEV-a', { evidenceId: 'PEV-a', runId: 'PSIM-C', simulated: true });
    await db.insert('pay_losses', 'loss_id', 'PLS-a', { lossId: 'PLS-a', runId: 'PSIM-C', simulated: true });
    await db.insert('pay_losses', 'loss_id', 'PLS-b', { lossId: 'PLS-b', runId: 'PSIM-D', simulated: true });
    expect(await countRunRows({ getDb: () => db, runId: 'PSIM-C' })).toMatchObject({ pay_disputes: 1, pay_dispute_evidence: 1, pay_losses: 1 });
    expect(await cleanupRun({ getDb: () => db, runId: 'PSIM-C' })).toMatchObject({ pay_disputes: 1, pay_dispute_evidence: 1, pay_losses: 1 });
    expect(await countRunRows({ getDb: () => db, runId: 'PSIM-C' })).toMatchObject({ pay_disputes: 0, pay_dispute_evidence: 0, pay_losses: 0 });
    expect(await countRunRows({ getDb: () => db, runId: 'PSIM-D' })).toMatchObject({ pay_losses: 1 });
    const no028 = { ...db, query: async (t, ...a) => { if (Object.hasOwn(DISPUTE_TABLES, t)) throw missing(t); return db.query(t, ...a); } };
    expect(await countRunRows({ getDb: () => no028, runId: 'PSIM-D' })).toMatchObject({ pay_disputes: 0, pay_dispute_evidence: 0, pay_losses: 0 });
    const broken = { ...db, query: async (t, ...a) => { if (t === 'pay_losses') throw new Error('connection refused'); return db.query(t, ...a); } };
    await expect(countRunRows({ getDb: () => broken, runId: 'PSIM-D' })).rejects.toThrow(/connection refused/);
  });
  it('cleanup refuses a non-simulated loss row carrying the run tag before deleting anything', async () => {
    const db = fakeQueryDb();
    await db.insert('pay_disputes', 'dispute_id', 'PDS-x', { disputeId: 'PDS-x', runId: 'PSIM-E', simulated: true });
    await db.insert('pay_losses', 'loss_id', 'PLS-real', { lossId: 'PLS-real', runId: 'PSIM-E', simulated: false });
    await expect(cleanupRun({ getDb: () => db, runId: 'PSIM-E' })).rejects.toMatchObject({ code: 'not_simulated' });
    expect(await countRunRows({ getDb: () => db, runId: 'PSIM-E' })).toMatchObject({ pay_disputes: 1, pay_losses: 1 });
  });
});
