// Plan ATO-4 rulings 14-15, 21: the campaign service on a real seeded ring run (in-memory db, memory graph and counter
// store): the tick writes an ACX- campaign holding every ring account; observe() reports index hits; a graph failure is
// fail-soft (index kept, counted); stale campaigns close; without migration 025 the tick is skipped.
// Amendments: C-F-S2 (superseded ACTIVE campaigns are closed each tick with a pointer to the survivor), C-F-S1 (the key id,
// never the key, is on every row and in status), F-m2 (a truncated shared-infrastructure read is flagged).
import { describe, it, expect, vi } from 'vitest';
import express from 'express';
import { createInfraHasher } from '../../../agents/core/account-security/infra-hash.js';
import { InfraCounters } from '../../../agents/core/account-security/infra-counters.js';
import { MemoryCounterStore } from '../../../evaluation/shared/memory-counter-store.js';
import { MemoryCampaignGraph } from '../../../evaluation/shared/memory-campaign-graph.js';
import { replayPlan } from '../../../evaluation/ato/replay.js';
import { planFor } from '../../../evaluation/ato/datasets.js';
import { ATO_WEIGHTS } from '../scoring.js';
import { ALL_CAMPAIGN_TYPES, RING_CAMPAIGN } from '../simulator/plan.js';
import { CampaignService, createCampaignService, SHARED_INFRA_LIMIT } from '../campaigns/service.js';
import { CampaignStore } from '../campaigns/store.js';
import { CAMPAIGN_CONFIG } from '../campaigns/config.js';
import { CAMPAIGN_ID_RE } from '../constants.js';
import { createAtoSecurityRouter } from '../api.js';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';

const hasher = createInfraHasher('t'.repeat(32));
async function ringRun({ graph = new MemoryCampaignGraph() } = {}) {
  const plan = planFor(9101, { sellers: 14, minutes: 60, historyDays: 6, campaigns: ALL_CAMPAIGN_TYPES });
  let nowMs = Date.parse(plan.windows.anchor);
  let svc;
  const { db, getDb } = await replayPlan({ plan, weights: ATO_WEIGHTS, beforeIngest: async ({ getDb: g, ingestion }) => {
    const counters = new InfraCounters({ store: new MemoryCounterStore(), hasher, config: CAMPAIGN_CONFIG, accountField: 'sellerId' });
    svc = new CampaignService({ getDb: g, counters, hasher, graph, store: new CampaignStore({ getDb: g }), clock: () => nowMs, log: () => {} });
    ingestion.setCampaigns(svc);
  } });
  return { plan, db, getDb, svc, setNow: (ms) => { nowMs = ms; } };
}
const ringOf = (plan) => plan.labels.filter(l => l.attackType === RING_CAMPAIGN).map(l => l.sellerId).sort();
const findRing = async (getDb, ring) => (await new CampaignStore({ getDb }).listSince({ sinceIso: '2026-01-01T00:00:00.000Z' })).campaigns.find(c => ring.every(s => c.members.includes(s)));

describe('CampaignService', () => {
  it('tick: one ACTIVE campaign holds every ring account; observe() then hits through the index', async () => {
    const { plan, svc, getDb } = await ringRun();
    const ring = ringOf(plan);
    expect(ring.length).toBeGreaterThanOrEqual(2);
    await svc.tick();
    const hit = await findRing(getDb, ring);
    expect(hit).toBeTruthy();
    expect(hit).toMatchObject({ status: 'ACTIVE', version: 'ato-campaign-v1', keyId: hasher.keyId });
    expect(hit.campaignId).toMatch(CAMPAIGN_ID_RE);
    expect(hit.seedKinds).toContain('bank');
    expect(svc.status()).toMatchObject({ graph: 'ok', ticks: 1, tickFailed: 0, keyId: hasher.keyId, graphTruncated: false });
    const muleKey = hit.infrastructure.find(i => i.kind === 'bank').key;
    const r = await svc.observe({ sellerId: 'SLR-ELSEWHERE', type: 'PAYOUT_REQUESTED', ts: plan.windows.anchor, bankKey: muleKey, ip: null, deviceKey: null, networkType: null });
    expect(r.hits).toContain('bank');
    expect(svc.status().indexHits).toBe(1);
    // a second tick over the same window is idempotent: same id, detectedAt kept
    await svc.tick();
    const again = await findRing(getDb, ring);
    expect(again.campaignId).toBe(hit.campaignId);
    expect(again.detectedAt).toBe(hit.detectedAt);
  }, 60000);
  it('a failing graph is fail-soft: no throw, campaigns and index unchanged, counted', async () => {
    const { svc } = await ringRun();
    await svc.tick();
    const before = svc.status().active;
    svc.graph = { kind: 'neo4j', upsertEdges: async () => { throw Object.assign(new Error('down'), { code: 'ServiceUnavailable' }); }, sharedInfra: async () => [] };
    await expect(svc.tick()).resolves.toBeDefined();
    expect(svc.status()).toMatchObject({ graph: 'unavailable', graphFailed: 1, active: before, lastFailureCode: 'ServiceUnavailable' });
  }, 60000);
  it('stale campaigns close after activeMinutes; without a store the tick is skipped', async () => {
    const { svc, setNow, plan, getDb } = await ringRun();
    await svc.tick();
    setNow(Date.parse(plan.windows.anchor) + (CAMPAIGN_CONFIG.graph.activeMinutes + 10) * 60000);
    await svc.tick();
    expect((await new CampaignStore({ getDb }).listActiveSince('1970-01-01T00:00:00.000Z'))).toEqual([]);
    expect(svc.status().active).toBe(0);
    const bare = new CampaignService({ getDb, counters: svc.counters, hasher, graph: new MemoryCampaignGraph(), store: null, log: () => {} });
    expect(await bare.tick()).toEqual({ skipped: 'no_store' });
  }, 60000);
  it('C-F-S2: an ACTIVE campaign not re-found whose members overlap a found one is closed as superseded, pointing at the survivor', async () => {
    const { plan, svc, getDb } = await ringRun();
    const ring = ringOf(plan);
    const store = new CampaignStore({ getDb });
    const at = plan.windows.anchor;
    const row = (id, members) => ({ campaignId: id, status: 'ACTIVE', version: 'ato-campaign-v1', members, infrastructure: [{ kind: 'bank', key: hasher.key('bank', `old-${id}`), net: null }], links: members.map(m => ({ member: m, key: hasher.key('bank', `old-${id}`) })), seedKinds: ['bank'], firstSeenAt: at, lastSeenAt: at, detectedAt: at, updatedAt: at, runIds: [], simulated: true });
    await store.upsert(row('ACX-00000000000A', [ring[0], 'SLR-NOT-IN-RING']));
    await store.upsert(row('ACX-00000000000B', ['SLR-UNRELATED-1', 'SLR-UNRELATED-2']));
    await svc.tick();
    const survivor = await findRing(getDb, ring);
    expect(survivor.campaignId).not.toBe('ACX-00000000000A');
    expect(await store.get('ACX-00000000000A')).toMatchObject({ status: 'CLOSED', closedReason: 'superseded', supersededBy: survivor.campaignId });
    expect(await store.get('ACX-00000000000B')).toMatchObject({ status: 'ACTIVE' });   // no overlap: closes only when stale
    expect((await store.get('ACX-00000000000B')).supersededBy).toBeUndefined();
    expect(svc.status().superseded).toBe(1);
    expect(survivor.supersededBy).toBeUndefined();
  }, 60000);
  it('start() never touches the graph (a down Neo4j cannot block boot); the first tick ensures the schema once', async () => {
    const { svc } = await ringRun();
    const ensureSchema = vi.fn(async () => {});
    svc.graph.ensureSchema = ensureSchema;
    svc.config = { ...CAMPAIGN_CONFIG, graph: { ...CAMPAIGN_CONFIG.graph } };
    await svc.start();
    expect(ensureSchema).not.toHaveBeenCalled();
    await svc.stop();
    await svc.tick();
    await svc.tick();
    expect(ensureSchema).toHaveBeenCalledTimes(1);
  }, 60000);
  it('F-m2: a shared-infrastructure read that hits the limit is flagged as truncated', async () => {
    const { svc } = await ringRun();
    const sharedInfra = vi.fn(async () => Array.from({ length: SHARED_INFRA_LIMIT }, () => ({ infra: hasher.key('bank', 'x'), kind: 'bank', net: null, users: [] })));
    svc.graph = { kind: 'memory', upsertEdges: async () => {}, sharedInfra };
    await svc.tick();
    expect(sharedInfra.mock.calls[0][0]).toMatchObject({ limit: SHARED_INFRA_LIMIT });
    expect(svc.status()).toMatchObject({ graphTruncated: true, graphTruncatedTicks: 1 });
  }, 60000);
  it('createCampaignService builds the hasher from the resolved secret and exposes only its key id', () => {
    const secret = Buffer.from('s'.repeat(40));
    const svc = createCampaignService({ getDb: () => null, secret, counterStore: new MemoryCounterStore(), graph: null, withStore: false, log: () => {} });
    expect(svc.hasher.keyId).toBe(createInfraHasher(secret).keyId);
    expect(svc.status()).toMatchObject({ graph: 'off', keyId: svc.hasher.keyId });
    expect(JSON.stringify(svc.status())).not.toContain('s'.repeat(32));
    expect(() => createCampaignService({ getDb: () => null, secret: Buffer.from('short'), counterStore: new MemoryCounterStore() })).toThrow(/infra_secret_short/);
  });
});

describe('/status.campaigns (open, whitelisted)', () => {
  const statusOf = async (runtime) => {
    const a = express();
    a.use(createAtoSecurityRouter({ getDb: () => fakeQueryDb(), getRuntime: () => runtime }));
    const server = a.listen(0);
    try { return (await (await fetch(`http://127.0.0.1:${server.address().port}/status`)).json()).data; } finally { server.close(); }
  };
  it('shows the off state with its code (infra_key_missing) and, when on, the key id and counts; extra fields are dropped', async () => {
    expect((await statusOf({ ingestionStatus: { enabled: true, reason: null }, campaignsStatus: { enabled: false, reason: 'infra_key_missing' } })).campaigns).toEqual({ enabled: false, reason: 'infra_key_missing' });
    const svc = createCampaignService({ getDb: () => null, secret: Buffer.from('s'.repeat(40)), counterStore: new MemoryCounterStore(), graph: new MemoryCampaignGraph(), withStore: false, log: () => {} });
    svc.status = ((orig) => () => ({ ...orig(), secret: 'nope', members: ['SLR-1'] }))(svc.status.bind(svc));
    const c = (await statusOf({ ingestionStatus: { enabled: true, reason: null }, campaignsStatus: { enabled: true, reason: 'migration_025_missing', keyId: svc.hasher.keyId }, campaigns: svc })).campaigns;
    expect(c).toMatchObject({ enabled: true, reason: 'migration_025_missing', keyId: svc.hasher.keyId, graph: 'memory', ticks: 0, countersObserved: 0 });
    expect(c.secret).toBeUndefined();
    expect(c.members).toBeUndefined();
    // a runtime without a campaigns component keeps its exact body
    expect(await statusOf({ ingestionStatus: { enabled: false, reason: 'stopped' }, schedulerStatus: { enabled: false, reason: 'stopped' } })).toEqual({ ingestion: { enabled: false, reason: 'stopped' }, scheduler: { enabled: false, reason: 'stopped' } });
  });
});
