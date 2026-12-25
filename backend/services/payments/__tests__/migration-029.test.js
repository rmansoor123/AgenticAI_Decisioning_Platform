// backend/services/payments/__tests__/migration-029.test.js — plan P4 Task 1 (R7): idempotent, mirrored in init-postgres.sql,
// registered, id map; missing-table detection is table-specific; cleanup covers pay_campaigns with spanning semantics and
// tolerates the table's absence; the graph hook is failure-isolated.
import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'fs';
import migration, { TABLES } from '../../../shared/common/migrations/029-payments-intelligence.js';
import { INTELLIGENCE_TABLES, isMissingIntelligenceTable, isMissingDisputeTable, isMissingPaymentsTable } from '../tables.js';
import { countRunRows, cleanupRun, RUN_TABLES } from '../simulator/cleanup.js';
import { CampaignStore } from '../campaigns/store.js';
import { campaignIdFor } from '../../../agents/core/payment-risk/campaign-ids.js';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const PG = [
  "CREATE TABLE IF NOT EXISTS pay_campaigns (\n    campaign_id TEXT PRIMARY KEY,\n    data JSONB NOT NULL DEFAULT '{}',",
  "CREATE INDEX IF NOT EXISTS idx_pay_campaigns_status_last ON pay_campaigns ((data->>'status'), (data->>'lastSeenAt'));",
  "CREATE INDEX IF NOT EXISTS idx_pay_campaigns_last ON pay_campaigns ((data->>'lastSeenAt'));",
  "CREATE INDEX IF NOT EXISTS idx_pay_campaigns_run ON pay_campaigns ((data->>'runId'));",
  "CREATE INDEX IF NOT EXISTS idx_pay_campaigns_runids ON pay_campaigns USING GIN ((data->'runIds') jsonb_path_ops);"
];
const missing = (t) => Object.assign(new Error(`relation "${t}" does not exist`), { code: '42P01' });
const key = (p, c) => `${p}_${c.repeat(24)}`;
const campaign = (over = {}) => ({
  campaignId: campaignIdFor('pis_' + 'a'.repeat(24)), status: 'ACTIVE', version: 'pay-campaign-v1', keyId: 'abcdabcd',
  members: [{ key: key('pia', 'b'), runId: 'PSIM-C' }, { key: key('pia', 'c'), runId: 'PSIM-C' }, { key: key('pia', 'd'), runId: 'PSIM-C' }],
  infrastructure: [{ kind: 'shipping', key: key('pis', 'a') }], seedKinds: ['shipping'],
  checkouts: [{ checkoutId: 'CHK-A1', runId: 'PSIM-C' }], firstSeenAt: '2026-12-10T10:00:00.000Z', lastSeenAt: '2026-12-10T11:00:00.000Z',
  detectedAt: '2026-12-10T11:05:00.000Z', updatedAt: '2026-12-10T11:05:00.000Z', simulated: true, ...over
});

describe('migration 029', () => {
  it('the Postgres file and the init-postgres block hold the same idempotent DDL', () => {
    const pg = read('../../../shared/common/migrations/029-payments-intelligence.pg.sql');
    const init = read('../../../shared/common/init-postgres.sql');
    for (const s of PG) { expect(pg).toContain(s); expect(init).toContain(s); }
    expect(pg).not.toMatch(/\b(DROP|ALTER|DELETE)\b/i);
  });
  it('is registered after 028 and the id map knows the table', () => {
    const idx = read('../../../shared/common/migrations/index.js');
    expect(idx).toMatch(/import paymentsIntelligence from '\.\/029-payments-intelligence\.js'/);
    expect(idx).toMatch(/\{ version: '029', name: 'payments-intelligence', migration: paymentsIntelligence \}/);
    expect(read('../../../shared/common/database.js')).toMatch(/pay_campaigns: 'campaign_id'/);
    expect(TABLES).toEqual({ pay_campaigns: 'campaign_id' });
    expect(INTELLIGENCE_TABLES).toEqual(TABLES);
  });
  it('the SQLite twin creates and drops the table and its indexes', () => {
    const run = [];
    const db = { exec: (s) => run.push(s) };
    migration.up(db); migration.down(db);
    expect(run.join('\n')).toMatch(/CREATE TABLE IF NOT EXISTS pay_campaigns/);
    expect(run.join('\n')).toMatch(/DROP TABLE IF EXISTS pay_campaigns/);
  });
  it('missing-table detection is specific to pay_campaigns', () => {
    expect(isMissingIntelligenceTable(missing('pay_campaigns'))).toBe(true);
    expect(isMissingIntelligenceTable(Object.assign(new Error(''), { code: '42P01' }))).toBe(true);
    expect(isMissingIntelligenceTable(new Error('no such table: pay_campaigns'))).toBe(true);
    expect(isMissingIntelligenceTable(missing('pay_losses'))).toBe(false);
    expect(isMissingIntelligenceTable(Object.assign(new Error('column x'), { code: '42703' }))).toBe(false);
    expect(isMissingDisputeTable(missing('pay_campaigns'))).toBe(false);
    expect(isMissingPaymentsTable(missing('pay_campaigns'))).toBe(false);
  });
  it('RUN_TABLES is unchanged: campaigns are cleaned with their own spanning rule', () => {
    expect(RUN_TABLES.map(t => t[0])).toEqual(['pay_checkouts', 'pay_scores', 'pay_cards', 'pay_ground_truth', 'risk_events', 'pay_actions', 'pay_holds', 'pay_disputes', 'pay_dispute_evidence', 'pay_losses']);
  });
});

describe('cleanup by runId: pay_campaigns', () => {
  it('counts, deletes a single-run campaign and leaves other runs alone', async () => {
    const db = fakeQueryDb();
    const store = new CampaignStore({ getDb: () => db });
    await store.upsert(campaign());
    const other = campaign({ campaignId: campaignIdFor('pis_' + 'e'.repeat(24)), members: [{ key: key('pia', 'f'), runId: 'PSIM-D' }, { key: key('pia', 'g'), runId: 'PSIM-D' }, { key: key('pia', 'h'), runId: 'PSIM-D' }], checkouts: [] });
    await store.upsert(other);
    expect(await countRunRows({ getDb: () => db, runId: 'PSIM-C' })).toMatchObject({ pay_campaigns: 1 });
    expect(await cleanupRun({ getDb: () => db, runId: 'PSIM-C' })).toMatchObject({ pay_campaigns: 1 });
    expect(await store.get(campaign().campaignId)).toBeNull();
    expect(await store.get(other.campaignId)).toMatchObject({ runIds: ['PSIM-D'] });
    expect(await countRunRows({ getDb: () => db, runId: 'PSIM-C' })).toMatchObject({ pay_campaigns: 0 });
  });
  it('detaches (never deletes) a campaign that spans a kept run', async () => {
    const db = fakeQueryDb();
    const store = new CampaignStore({ getDb: () => db });
    const span = campaign({ members: [{ key: key('pia', 'b'), runId: 'PSIM-C' }, { key: key('pia', 'c'), runId: 'PSIM-KEPT' }, { key: key('pia', 'd'), runId: 'PSIM-KEPT' }], checkouts: [{ checkoutId: 'CHK-A1', runId: 'PSIM-C' }, { checkoutId: 'CHK-K1', runId: 'PSIM-KEPT' }] });
    await store.upsert(span);
    const out = await cleanupRun({ getDb: () => db, runId: 'PSIM-C' });
    expect(out.pay_campaigns).toBe(1);
    const left = await store.get(span.campaignId);
    expect(left.runIds).toEqual(['PSIM-KEPT']);
    expect(left.members.map(m => m.runId)).toEqual(['PSIM-KEPT', 'PSIM-KEPT']);
    expect(left.checkouts.map(c => c.checkoutId)).toEqual(['CHK-K1']);
    expect(left.runId).toBe('PSIM-KEPT');
    expect(await countRunRows({ getDb: () => db, runId: 'PSIM-KEPT' })).toMatchObject({ pay_campaigns: 1 });
  });
  it('a mixed (live + simulated) campaign is detached, never deleted, and never blocks the cleanup', async () => {
    const db = fakeQueryDb();
    const store = new CampaignStore({ getDb: () => db });
    const mixed = campaign({ simulated: false, members: [{ key: key('pia', 'b'), runId: 'PSIM-C' }, { key: key('pia', 'c'), runId: null }, { key: key('pia', 'd'), runId: null }] });
    await store.upsert(mixed);
    await expect(cleanupRun({ getDb: () => db, runId: 'PSIM-C' })).resolves.toMatchObject({ pay_campaigns: 1 });
    expect((await store.get(mixed.campaignId)).members.map(m => m.runId)).toEqual([null, null]);
  });
  it('a missing 029 table holds no campaign; any other read error propagates', async () => {
    const base = fakeQueryDb();
    const no029 = { ...base, query: async (t, ...a) => { if (t === 'pay_campaigns') throw missing('pay_campaigns'); return base.query(t, ...a); } };
    expect(await countRunRows({ getDb: () => no029, runId: 'PSIM-C' })).toMatchObject({ pay_campaigns: 0 });
    const broken = { ...base, query: async (t, ...a) => { if (t === 'pay_campaigns') throw new Error('connection refused'); return base.query(t, ...a); } };
    await expect(countRunRows({ getDb: () => broken, runId: 'PSIM-C' })).rejects.toThrow(/connection refused/);
  });
  it('the graph hook runs after Postgres and is failure-isolated; no graph -> no neo4j key', async () => {
    const db = fakeQueryDb();
    const ok = { deleteRun: vi.fn(async () => 7) };
    expect(await cleanupRun({ getDb: () => db, runId: 'PSIM-C', graph: ok })).toMatchObject({ neo4j: { deleted: 7 } });
    expect(ok.deleteRun).toHaveBeenCalledWith('PSIM-C');
    const bad = { deleteRun: vi.fn(async () => { throw Object.assign(new Error('bolt down 10.0.0.1'), { code: 'ServiceUnavailable' }); }) };
    const out = await cleanupRun({ getDb: () => db, runId: 'PSIM-C', graph: bad });
    expect(out.neo4j).toEqual({ error: 'ServiceUnavailable' });
    expect(JSON.stringify(out)).not.toMatch(/10\.0\.0\.1/);
    expect(Object.keys(await cleanupRun({ getDb: () => db, runId: 'PSIM-C' }))).not.toContain('neo4j');
  });
});
