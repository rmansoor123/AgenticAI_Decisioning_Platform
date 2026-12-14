// Migration 025 (plan ATO-4 rulings 14, 21): ato_campaigns, idempotent, mirrored in init-postgres.sql; the store validates
// every row (ids, kinds, keyed hashes only); cleanup removes a run's simulated campaigns and never real ones.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import migration, { TABLES } from '../../../shared/common/migrations/025-ato-campaigns.js';
import { CAMPAIGN_TABLES, isMissingAtoTable } from '../tables.js';
import { CampaignStore } from '../campaigns/store.js';
import { createInfraHasher } from '../../../agents/core/account-security/infra-hash.js';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { cleanupRun, countRunRows, RUN_TABLES } from '../simulator/cleanup.js';

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const PG = [
  "CREATE TABLE IF NOT EXISTS ato_campaigns (\n    campaign_id TEXT PRIMARY KEY,\n    data JSONB NOT NULL DEFAULT '{}',",
  "CREATE INDEX IF NOT EXISTS idx_ato_campaigns_status_last ON ato_campaigns ((data->>'status'), (data->>'lastSeenAt'));",
  "CREATE INDEX IF NOT EXISTS idx_ato_campaigns_last ON ato_campaigns ((data->>'lastSeenAt'));",
  "CREATE INDEX IF NOT EXISTS idx_ato_campaigns_run ON ato_campaigns ((data->>'runId'));"
];
const h = createInfraHasher('k'.repeat(32));
const row = (over = {}) => ({ campaignId: 'ACX-0123456789AB', status: 'ACTIVE', version: 'ato-campaign-v1', members: ['SLR-1', 'SLR-2'], memberCount: 2,
  infrastructure: [{ kind: 'bank', key: h.key('bank', 'btok_x'), net: null }], links: [{ member: 'SLR-1', key: h.key('bank', 'btok_x') }], seedKinds: ['bank'],
  firstSeenAt: '2026-12-12T10:00:00.000Z', lastSeenAt: '2026-12-12T10:30:00.000Z', detectedAt: '2026-12-12T10:35:00.000Z', updatedAt: '2026-12-12T10:35:00.000Z', unresolvedMembers: 0, runId: 'SIM-4-A', simulated: true, ...over });

describe('025-ato-campaigns migration', () => {
  it('SQLite twin creates and drops only ato_campaigns', () => {
    const sql = [];
    migration.up({ exec: (s) => sql.push(s) });
    expect(TABLES).toEqual({ ato_campaigns: 'campaign_id' });
    expect(CAMPAIGN_TABLES).toEqual(TABLES);
    const down = [];
    migration.down({ exec: (s) => down.push(s) });
    expect(down.join('\n')).toContain('DROP TABLE IF EXISTS ato_campaigns');
    expect(down.join('\n')).not.toMatch(/DROP TABLE IF EXISTS (auth_events|cases)/);
  });
  it('Postgres twin and init-postgres.sql carry the same DDL; idempotent; registered; id map', () => {
    for (const text of [read('../../../shared/common/migrations/025-ato-campaigns.pg.sql'), read('../../../shared/common/init-postgres.sql')]) for (const s of PG) expect(text).toContain(s);
    expect(read('../../../shared/common/migrations/025-ato-campaigns.pg.sql')).not.toMatch(/\bDROP\b|\bTRUNCATE\b|\bDELETE\b/);
    expect(read('../../../shared/common/migrations/index.js')).toMatch(/version: '025', name: 'ato-campaigns'/);
    expect(read('../../../shared/common/database.js')).toContain("ato_campaigns: 'campaign_id'");
    expect(isMissingAtoTable(new Error('relation "ato_campaigns" does not exist'))).toBe(true);
  });
});

describe('CampaignStore', () => {
  it('upserts and reads back; refuses raw values, bad ids, bad kinds and oversize lists', async () => {
    const db = fakeQueryDb();
    const s = new CampaignStore({ getDb: () => db });
    await s.upsert(row());
    await s.upsert(row({ status: 'CLOSED' }));   // upsert, one row
    expect((await s.get('ACX-0123456789AB')).status).toBe('CLOSED');
    await expect(s.upsert(row({ campaignId: 'CMP-1' }))).rejects.toMatchObject({ code: 'campaign_invalid' });
    await expect(s.upsert(row({ infrastructure: [{ kind: 'ip', key: '203.0.113.9', net: 'vpn' }] }))).rejects.toMatchObject({ code: 'campaign_invalid' });
    await expect(s.upsert(row({ infrastructure: [{ kind: 'email', key: h.key('ip', '1.1.1.1'), net: null }] }))).rejects.toMatchObject({ code: 'campaign_invalid' });
    await expect(s.upsert(row({ members: Array.from({ length: 201 }, (_, i) => `SLR-${i}`) }))).rejects.toMatchObject({ code: 'campaign_invalid' });
    await expect(s.upsert(row({ links: [{ member: 'SLR-1', key: 'btok_raw' }] }))).rejects.toMatchObject({ code: 'campaign_invalid' });
  });
  it('listSince bounds lastSeenAt in the WHERE clause; listActiveSince is exhaustive', async () => {
    const db = fakeQueryDb();
    const s = new CampaignStore({ getDb: () => db });
    await s.upsert(row({ campaignId: 'ACX-00000000000A', lastSeenAt: '2026-12-01T00:00:00.000Z' }));
    await s.upsert(row({ campaignId: 'ACX-00000000000B' }));
    const { campaigns } = await s.listSince({ sinceIso: '2026-12-10T00:00:00.000Z' });
    expect(campaigns.map(c => c.campaignId)).toEqual(['ACX-00000000000B']);
    expect(db.calls.find(c => c.op === 'query' && c.table === 'ato_campaigns').where).toContain("data->>'lastSeenAt' >= ?");
    expect((await s.listActiveSince('2026-11-01T00:00:00.000Z')).map(c => c.campaignId).sort()).toEqual(['ACX-00000000000A', 'ACX-00000000000B']);
  });
});

describe('cleanup', () => {
  it('RUN_TABLES lists ato_campaigns; a run\'s simulated campaigns are counted and deleted; untagged ones stay', async () => {
    expect(RUN_TABLES).toContainEqual(['ato_campaigns', 'campaign_id', 'campaignId']);
    const db = fakeQueryDb();
    const s = new CampaignStore({ getDb: () => db });
    await s.upsert(row());
    await s.upsert(row({ campaignId: 'ACX-FFFFFFFFFFFF', runId: null, simulated: false }));
    expect(await countRunRows({ getDb: () => db, runId: 'SIM-4-A' })).toMatchObject({ ato_campaigns: 1 });
    await cleanupRun({ getDb: () => db, runId: 'SIM-4-A' });
    expect(await s.get('ACX-0123456789AB')).toBeNull();
    expect(await s.get('ACX-FFFFFFFFFFFF')).not.toBeNull();
  });
  it('a campaign spanning runs (runIds) is detached from a cleaned run: its sellers, links and run id go, others stay; the last run deletes it', async () => {
    const db = fakeQueryDb();
    const s = new CampaignStore({ getDb: () => db });
    await db.insert('seller_identities', 'seller_id', 'SLR-1', { sellerId: 'SLR-1', runId: 'SIM-4-A' });
    await db.insert('seller_identities', 'seller_id', 'SLR-2', { sellerId: 'SLR-2', runId: 'SIM-4-B' });
    const k2 = h.key('device', 'fp-1');
    await s.upsert(row({ runId: 'SIM-4-A', runIds: ['SIM-4-A', 'SIM-4-B'], infrastructure: [{ kind: 'bank', key: h.key('bank', 'btok_x'), net: null }, { kind: 'device', key: k2, net: null }],
      links: [{ member: 'SLR-1', key: h.key('bank', 'btok_x') }, { member: 'SLR-2', key: k2 }] }));
    expect((await s.get('ACX-0123456789AB')).runIds).toEqual(['SIM-4-A', 'SIM-4-B']);
    expect(await countRunRows({ getDb: () => db, runId: 'SIM-4-A' })).toMatchObject({ ato_campaigns: 1 });
    expect(await countRunRows({ getDb: () => db, runId: 'SIM-4-B' })).toMatchObject({ ato_campaigns: 1 });
    await cleanupRun({ getDb: () => db, runId: 'SIM-4-A' });
    const left = await s.get('ACX-0123456789AB');
    expect(left).toMatchObject({ runIds: ['SIM-4-B'], runId: 'SIM-4-B', members: ['SLR-2'], memberCount: 1 });
    expect(left.links).toEqual([{ member: 'SLR-2', key: k2 }]);
    expect(left.infrastructure.map(i => i.key)).toEqual([k2]);
    expect(await countRunRows({ getDb: () => db, runId: 'SIM-4-A' })).toMatchObject({ ato_campaigns: 0 });
    await cleanupRun({ getDb: () => db, runId: 'SIM-4-B' });
    expect(await s.get('ACX-0123456789AB')).toBeNull();
  });
  it('a cleanup that failed after deleting identities and is re-run leaves no dangling members (campaigns are detached first)', async () => {
    const inner = fakeQueryDb();
    let failOnce = true;
    const db = { ...inner, delete: async (t, ...r) => { if (t === 'auth_events' && failOnce) { failOnce = false; throw new Error('boom'); } return inner.delete(t, ...r); } };
    const s = new CampaignStore({ getDb: () => db });
    await db.insert('seller_identities', 'seller_id', 'SLR-1', { sellerId: 'SLR-1', runId: 'SIM-4-A' });
    await db.insert('seller_identities', 'seller_id', 'SLR-2', { sellerId: 'SLR-2', runId: 'SIM-4-B' });
    await db.insert('auth_events', 'event_id', 'AEV-1', { eventId: 'AEV-1', runId: 'SIM-4-A' });
    const k1 = h.key('device', 'fp-1'); const k2 = h.key('device', 'fp-2');
    await s.upsert(row({ runIds: ['SIM-4-A', 'SIM-4-B'], members: ['SLR-1', 'SLR-2'], infrastructure: [{ kind: 'device', key: k1, net: null }, { kind: 'device', key: k2, net: null }],
      links: [{ member: 'SLR-1', key: k1 }, { member: 'SLR-2', key: k2 }] }));
    await expect(cleanupRun({ getDb: () => db, runId: 'SIM-4-A' })).rejects.toThrow(/boom/);
    await cleanupRun({ getDb: () => db, runId: 'SIM-4-A' });
    const left = await s.get('ACX-0123456789AB');
    expect(left.members).toEqual(['SLR-2']);
    expect(left.links.map(l => l.member)).toEqual(['SLR-2']);
    expect(left.infrastructure.map(i => i.key)).toEqual([k2]);
    expect(left.runIds).toEqual(['SIM-4-B']);
  });
  it('listSince validates its inputs; listByRun has spanning semantics; upsert keeps only whitelisted fields', async () => {
    const db = fakeQueryDb();
    const s = new CampaignStore({ getDb: () => db });
    await s.upsert(row({ runIds: ['SIM-4-A', 'SIM-4-B'], extra: 'x', rawIp: '203.0.113.9' }));
    expect(await s.get('ACX-0123456789AB')).not.toHaveProperty('extra');
    expect(await s.get('ACX-0123456789AB')).not.toHaveProperty('rawIp');
    expect((await s.listByRun('SIM-4-B')).map(c => c.campaignId)).toEqual(['ACX-0123456789AB']);
    await expect(s.listSince({ sinceIso: "x' OR 1=1" })).rejects.toMatchObject({ code: 'campaign_invalid' });
    await expect(s.listSince({ sinceIso: '2026-12-01T00:00:00.000Z', status: 'BOGUS' })).rejects.toMatchObject({ code: 'campaign_invalid' });
    expect((await s.listSince({ sinceIso: '2026-12-01T00:00:00.000Z', limit: 99999 })).campaigns).toHaveLength(1);
    expect((await s.listSince({ sinceIso: '2026-12-01T00:00:00.000Z', limit: -5 })).campaigns).toHaveLength(1);
    await expect(s.upsert(row({ seedKinds: ['email'] }))).rejects.toMatchObject({ code: 'campaign_invalid' });
    await expect(s.upsert(row({ unresolvedMembers: -1 }))).rejects.toMatchObject({ code: 'campaign_invalid' });
    await expect(s.upsert(row({ version: 5 }))).rejects.toMatchObject({ code: 'campaign_invalid' });
  });
  it('the GIN run-ids index is in both SQL files', () => {
    const g = "CREATE INDEX IF NOT EXISTS idx_ato_campaigns_runids ON ato_campaigns USING GIN ((data->'runIds') jsonb_path_ops);";
    for (const f of ['../../../shared/common/migrations/025-ato-campaigns.pg.sql', '../../../shared/common/init-postgres.sql']) expect(read(f)).toContain(g);
  });
  it('a real (non-simulated) campaign tagged with the run stops the cleanup before anything is deleted', async () => {
    const db = fakeQueryDb();
    const s = new CampaignStore({ getDb: () => db });
    await db.insert('auth_events', 'event_id', 'AEV-1', { eventId: 'AEV-1', runId: 'SIM-4-C' });
    await s.upsert(row({ runId: 'SIM-4-C', simulated: false }));
    await expect(cleanupRun({ getDb: () => db, runId: 'SIM-4-C' })).rejects.toMatchObject({ code: 'shared_row_not_simulated' });
    expect(db.tables.get('auth_events').size).toBe(1);
  });
  it('a missing ato_campaigns table (025 not applied) counts as 0', async () => {
    const inner = fakeQueryDb();
    const db = { ...inner, query: async (t, ...r) => { if (t === 'ato_campaigns') throw Object.assign(new Error('relation "ato_campaigns" does not exist'), { code: '42P01' }); return inner.query(t, ...r); } };
    expect(await countRunRows({ getDb: () => db, runId: 'SIM-4-B' })).toMatchObject({ ato_campaigns: 0 });
  });
});

// Task 9: with a graph (the Neo4j campaign graph) cleanup also deletes the run's graph nodes, failure-isolated and reported.
describe('cleanup with a campaign graph', () => {
  it('reports neo4j { deleted, error }; a throwing graph is reported by code and the cleanup still completes; no graph -> no key', async () => {
    const db = fakeQueryDb();
    const s = new CampaignStore({ getDb: () => db });
    await s.upsert(row());
    const calls = [];
    const ok = await cleanupRun({ getDb: () => db, runId: 'SIM-4-A', graph: { deleteRun: async (r) => { calls.push(r); return 3; } } });
    expect(ok.neo4j).toEqual({ deleted: 3, error: null });
    expect(calls).toEqual(['SIM-4-A']);
    expect(await s.get('ACX-0123456789AB')).toBeNull();
    await s.upsert(row());
    const down = await cleanupRun({ getDb: () => db, runId: 'SIM-4-A', graph: { deleteRun: async () => { throw Object.assign(new Error('neo4j:secret@host down'), { code: 'ServiceUnavailable' }); } } });
    expect(down.neo4j).toEqual({ deleted: 0, error: 'ServiceUnavailable' });
    expect(await s.get('ACX-0123456789AB')).toBeNull();
    const none = await cleanupRun({ getDb: () => db, runId: 'SIM-4-A' });
    expect('neo4j' in none).toBe(false);
  });
});

// Task 9 (C-F-S1, C-F-S2): rows carry the key id; a superseded row carries its survivor; both validated and whitelisted.
describe('CampaignStore: keyId and supersession fields', () => {
  it('keeps a valid keyId / supersededBy / closedReason and refuses malformed ones', async () => {
    const db = fakeQueryDb();
    const s = new CampaignStore({ getDb: () => db });
    const saved = await s.upsert(row({ status: 'CLOSED', keyId: h.keyId, supersededBy: 'ACX-FFFFFFFFFFFF', closedReason: 'superseded' }));
    expect(saved).toMatchObject({ keyId: h.keyId, supersededBy: 'ACX-FFFFFFFFFFFF', closedReason: 'superseded' });
    expect(await s.get('ACX-0123456789AB')).toMatchObject({ keyId: h.keyId, supersededBy: 'ACX-FFFFFFFFFFFF' });
    for (const bad of [{ keyId: 'k'.repeat(32) }, { supersededBy: 'CMP-1' }, { closedReason: 'phishing campaign' }, { supersededBy: 'ACX-0123456789AB' }]) {
      await expect(s.upsert(row({ status: 'CLOSED', ...bad }))).rejects.toMatchObject({ code: 'campaign_invalid' });
    }
    const plain = await s.upsert(row());
    expect('supersededBy' in plain).toBe(false);
    expect('keyId' in plain).toBe(false);
  });
});
