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
import { campaignOutcomes } from '../../../evaluation/ato/campaign-outcomes.js';
import { campaignIdFor } from '../campaigns/detect.js';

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
    expect([...hit.members].sort()).toEqual(ring);   // fix 2: exactly the ring accounts, not a superset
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
  it('fix 2: the baits are measured, not hidden: the benign shared-business pair forms one false ACTIVE campaign (bank + device), counted', async () => {
    const { plan, svc, getDb } = await ringRun();
    await svc.tick();
    const { campaigns } = await new CampaignStore({ getDb }).listSince({ sinceIso: '2026-01-01T00:00:00.000Z' });
    // the bait pair, from the plan (the partner adopts the owner's initial payout account; both unlabelled)
    const labelled = new Set(plan.labels.flatMap(l => l.eventIds));
    const initial = new Map(plan.identities.map(i => [i.bank.token, i.sellerId]));
    const adopt = plan.events.find(e => e.type === 'BANK_CHANGED' && !labelled.has(e.eventId) && initial.has(e.change.after.token) && initial.get(e.change.after.token) !== e.sellerId);
    const pair = [adopt.sellerId, initial.get(adopt.change.after.token)].sort();
    const out = campaignOutcomes(campaigns, plan.labels);
    expect(out.falseCampaigns).toBe(1);
    const bait = campaigns.find(c => c.campaignId === out.falseCampaignIds[0]);
    expect([...bait.members].sort()).toEqual(pair);
    expect(bait).toMatchObject({ status: 'ACTIVE', seedKinds: ['bank', 'device'] });
    expect(out.attackCampaigns).toBe(2);   // the ring and the credential-stuffing burst
    expect(out.mixedCampaigns).toBe(0);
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
  it('C-F-S2: an ACTIVE campaign not re-found whose naming seed now belongs to a found one is closed as superseded, pointing at the survivor', async () => {
    const { plan, svc, getDb } = await ringRun();
    const ring = ringOf(plan);
    const store = new CampaignStore({ getDb });
    const at = plan.windows.anchor;
    await svc.tick();
    const survivor = await findRing(getDb, ring);
    // an older campaign that was named by the ring's OTHER seed (e.g. detected before the two seeds merged)
    const other = survivor.infrastructure.find(i => campaignIdFor(i.key) !== survivor.campaignId);
    const row = (id, members, key) => ({ campaignId: id, status: 'ACTIVE', version: 'ato-campaign-v1', members, infrastructure: [{ kind: key.split(':')[0], key, net: null }], links: members.map(m => ({ member: m, key })), seedKinds: [key.split(':')[0]], firstSeenAt: at, lastSeenAt: at, detectedAt: at, updatedAt: at, runIds: [], simulated: true });
    const mergedId = campaignIdFor(other.key);
    await store.upsert(row(mergedId, [ring[0], ring[1]], other.key));
    await store.upsert(row('ACX-00000000000B', [ring[0], 'SLR-UNRELATED-2'], hasher.key('bank', 'unrelated')));   // shares a member only
    await svc.tick();
    expect(await store.get(mergedId)).toMatchObject({ status: 'CLOSED', closedReason: 'superseded', supersededBy: survivor.campaignId });
    expect(await store.get('ACX-00000000000B')).toMatchObject({ status: 'ACTIVE' });   // closes only when stale
    expect((await store.get('ACX-00000000000B')).supersededBy).toBeUndefined();
    expect(svc.status().superseded).toBe(1);
    expect((await store.get(survivor.campaignId)).supersededBy).toBeUndefined();
  }, 60000);
  it('final fix I3: a run-scoped tick reconciles only that run\'s campaigns: live ACTIVE rows (stale or superseded-looking) are never rewritten', async () => {
    const { plan, db, getDb } = await ringRun();
    const ring = ringOf(plan);
    const store = new CampaignStore({ getDb });
    const counters = new InfraCounters({ store: new MemoryCounterStore(), hasher, config: CAMPAIGN_CONFIG, accountField: 'sellerId' });
    let nowMs = Date.parse(plan.windows.anchor);
    const scoped = new CampaignService({ getDb, counters, hasher, graph: new MemoryCampaignGraph(), store, clock: () => nowMs, log: () => {}, scopeRunId: plan.runId });
    await scoped.tick();
    const survivor = await findRing(getDb, ring);
    expect(survivor.runIds).toEqual([plan.runId]);
    const old = new Date(nowMs - (CAMPAIGN_CONFIG.graph.activeMinutes + 30) * 60000).toISOString();
    const at = plan.windows.anchor;
    const row = (id, key, over) => ({ campaignId: id, status: 'ACTIVE', version: 'ato-campaign-v1', members: ['SLR-LIVE-1', 'SLR-LIVE-2'], infrastructure: [{ kind: key.split(':')[0], key, net: null }], links: [{ member: 'SLR-LIVE-1', key }], seedKinds: [key.split(':')[0]], firstSeenAt: at, lastSeenAt: at, detectedAt: at, updatedAt: at, runIds: [], simulated: false, ...over });
    const other = survivor.infrastructure.find(i => campaignIdFor(i.key) !== survivor.campaignId);
    const liveStale = row('ACX-0000000000A1', hasher.key('bank', 'live-stale'), { lastSeenAt: old, firstSeenAt: old });
    const liveMerged = row(campaignIdFor(other.key), other.key, {});                       // its seed is now held by the run's survivor
    const otherRun = row('ACX-0000000000A2', hasher.key('bank', 'other-run'), { lastSeenAt: old, firstSeenAt: old, runIds: ['SIM-OTHER'], simulated: true });
    const runStale = row('ACX-0000000000A3', hasher.key('bank', 'run-stale'), { lastSeenAt: old, firstSeenAt: old, runIds: [plan.runId], simulated: true });
    for (const r of [liveStale, liveMerged, otherRun, runStale]) await store.upsert(r);
    const snapshot = async (ids) => Promise.all(ids.map(id => store.get(id).then(r => JSON.stringify(r))));
    const keep = [liveStale.campaignId, liveMerged.campaignId, otherRun.campaignId];
    const before = await snapshot(keep);
    await scoped.tick();
    expect(await snapshot(keep)).toEqual(before);                                           // byte-equal: never rewritten
    expect(await store.get(runStale.campaignId)).toMatchObject({ status: 'CLOSED', closedReason: 'stale' });   // the run's own still reconciles
    expect(db).toBeTruthy();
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

// Fix round 1: small hand-built windows (an in-memory db of auth events, the memory graph) for id stability, supersession,
// unchanged closed rows and the schema retry.
const T0 = Date.parse('2026-12-12T10:00:00.000Z');
const atMin = (m) => new Date(T0 + m * 60000).toISOString();
function miniWorld() {
  const db = fakeQueryDb({ recordCalls: false });
  const getDb = () => db;
  let nowMs = T0 + 300 * 60000;
  let n = 0;
  const graph = new MemoryCampaignGraph();
  const store = new CampaignStore({ getDb });
  const counters = new InfraCounters({ store: new MemoryCounterStore(), hasher, config: CAMPAIGN_CONFIG, accountField: 'sellerId' });
  const svc = new CampaignService({ getDb, counters, hasher, graph, store, clock: () => nowMs, log: () => {} });
  const add = async (sellerId, type, min, over = {}) => { const eventId = `AEV-T${++n}`; await db.insert('auth_events', 'event_id', eventId, { eventId, sellerId, type, ts: atMin(min), ip: null, asn: null, networkType: null, deviceKey: null, bankKey: null, runId: 'SIM-9', simulated: true, ...over }); };
  const row = (id, members, keys, over = {}) => ({ campaignId: id, status: 'ACTIVE', version: 'ato-campaign-v1', members, infrastructure: keys.map(k => ({ kind: k.split(':')[0], key: k, net: null })), links: members.map(m => ({ member: m, key: keys[0] })), seedKinds: [...new Set(keys.map(k => k.split(':')[0]))], firstSeenAt: atMin(250), lastSeenAt: atMin(250), detectedAt: atMin(250), updatedAt: atMin(250), runIds: ['SIM-9'], simulated: true, ...over });
  return { db, getDb, graph, store, svc, add, row, setNow: (m) => { nowMs = T0 + m * 60000; } };
}
const dev = hasher.key('device', 'fp:shared');
const pay = hasher.key('bank', 'btok_pay');

describe('CampaignService fix round 1', () => {
  it('fix 1: a long-standing payout account joining later neither renames the campaign nor supersedes it', async () => {
    const w = miniWorld();
    await w.add('V2', 'PAYOUT_REQUESTED', 0, { bankKey: pay });
    await w.add('V1', 'LOGIN_SUCCESS', 95, { deviceKey: dev });
    await w.add('V2', 'LOGIN_SUCCESS', 100, { deviceKey: dev });
    await w.svc.tick();
    const [first] = await w.store.listActiveSince('1970-01-01T00:00:00.000Z');
    expect(first.campaignId).toBe(campaignIdFor(dev));
    await w.add('V3', 'BANK_CHANGED', 200, { bankKey: pay });
    await w.svc.tick();
    const all = (await w.store.listSince({ sinceIso: '1970-01-01T00:00:00.000Z' })).campaigns;
    expect(all.map(c => c.campaignId)).toEqual([first.campaignId]);
    expect(all[0]).toMatchObject({ status: 'ACTIVE', seedKinds: ['bank', 'device'] });
    expect(all[0].members).toEqual(['V1', 'V2', 'V3']);
    expect(w.svc.status().superseded).toBe(0);
  });
  it('fix 3: infra-only overlap supersedes when the survivor holds the closed campaign\'s naming seed', async () => {
    const w = miniWorld();
    const bank = hasher.key('bank', 'btok_early');
    await w.add('V1', 'BANK_CHANGED', 10, { bankKey: bank });
    await w.add('V2', 'BANK_CHANGED', 15, { bankKey: bank });
    await w.add('V2', 'LOGIN_SUCCESS', 50, { deviceKey: dev });
    await w.add('V3', 'LOGIN_SUCCESS', 55, { deviceKey: dev });
    const old = campaignIdFor(dev);
    await w.store.upsert(w.row(old, ['X1', 'X2'], [dev]));   // no shared member, only the device key
    await w.svc.tick();
    expect(await w.store.get(old)).toMatchObject({ status: 'CLOSED', closedReason: 'superseded', supersededBy: campaignIdFor(bank) });
    expect(w.svc.status().superseded).toBe(1);
  });
  it('fix 3: a campaign whose naming seed lapsed is not superseded by one that merely shares members', async () => {
    const w = miniWorld();
    const ipKey = hasher.key('ip', '203.0.113.77');
    await w.add('V1', 'LOGIN_SUCCESS', 250, { deviceKey: dev });
    await w.add('V2', 'LOGIN_SUCCESS', 255, { deviceKey: dev });
    const lapsed = campaignIdFor(ipKey);
    await w.store.upsert(w.row(lapsed, ['V1', 'V2'], [ipKey]));
    await w.svc.tick();
    expect(await w.store.get(lapsed)).toMatchObject({ status: 'ACTIVE' });
    expect(w.svc.status().superseded).toBe(0);
  });
  it('fix 3: a truncated tick never supersedes (it may not have seen the campaign\'s own seed)', async () => {
    const w = miniWorld();
    const bank = hasher.key('bank', 'btok_early');
    await w.add('V1', 'BANK_CHANGED', 10, { bankKey: bank });
    await w.add('V2', 'BANK_CHANGED', 15, { bankKey: bank });
    await w.add('V2', 'LOGIN_SUCCESS', 50, { deviceKey: dev });
    await w.add('V3', 'LOGIN_SUCCESS', 55, { deviceKey: dev });
    const old = campaignIdFor(dev);
    await w.store.upsert(w.row(old, ['X1', 'X2'], [dev]));
    const real = w.graph.sharedInfra.bind(w.graph);
    w.graph.sharedInfra = async (q) => { const rows = await real(q); return [...rows, ...Array.from({ length: SHARED_INFRA_LIMIT - rows.length }, (_, i) => ({ infra: hasher.key('bank', `pad${i}`), kind: 'bank', net: null, users: [] }))]; };
    await w.svc.tick();
    expect(w.svc.status().graphTruncated).toBe(true);
    expect(await w.store.get(old)).toMatchObject({ status: 'ACTIVE' });
    expect(w.svc.status().superseded).toBe(0);
  });
  it('fix 4: an unchanged CLOSED campaign is not rewritten on later ticks', async () => {
    const w = miniWorld();
    await w.add('V1', 'BANK_CHANGED', 0, { bankKey: pay });
    await w.add('V2', 'BANK_CHANGED', 5, { bankKey: pay });
    w.setNow(5 + CAMPAIGN_CONFIG.graph.activeMinutes + 60);   // past activeMinutes, still inside the bank window and horizon
    await w.svc.tick();
    const closed = await w.store.get(campaignIdFor(pay));
    expect(closed).toMatchObject({ status: 'CLOSED', closedReason: 'stale' });
    const upsert = vi.spyOn(w.store, 'upsert');
    w.setNow(5 + CAMPAIGN_CONFIG.graph.activeMinutes + 120);
    await w.svc.tick();
    expect(upsert).not.toHaveBeenCalled();
    expect((await w.store.get(campaignIdFor(pay))).updatedAt).toBe(closed.updatedAt);
  });
  it('fix 7: a schema step that throws is retried on the next tick, then not again', async () => {
    const w = miniWorld();
    await w.add('V1', 'LOGIN_SUCCESS', 250, { deviceKey: dev });
    await w.add('V2', 'LOGIN_SUCCESS', 255, { deviceKey: dev });
    let calls = 0;
    w.graph.ensureSchema = async () => { calls++; if (calls === 1) throw Object.assign(new Error('down'), { code: 'ServiceUnavailable' }); };
    expect(await w.svc.tick()).toEqual({ skipped: 'graph_unavailable' });
    expect(w.svc.status()).toMatchObject({ graph: 'unavailable', graphFailed: 1, lastFailureCode: 'ServiceUnavailable' });
    expect(await w.svc.tick()).toEqual({ campaigns: 1 });
    await w.svc.tick();
    expect(calls).toBe(2);
    expect(w.svc.status().graph).toBe('ok');
  });
});

describe('campaignOutcomes (evaluation only: campaigns vs simulator labels)', () => {
  it('classifies each campaign as attack, false (every member benign) or mixed', () => {
    const labels = [{ sellerId: 'A1', attackType: 'x' }, { sellerId: 'A2', attackType: 'y' }];
    const c = (id, members) => ({ campaignId: id, members });
    const out = campaignOutcomes([c('ACX-1', ['A1', 'A2']), c('ACX-2', ['B1', 'B2']), c('ACX-3', ['A1', 'B3'])], labels);
    expect(out).toMatchObject({ attackCampaigns: 1, falseCampaigns: 1, mixedCampaigns: 1, falseCampaignIds: ['ACX-2'], mixedCampaignIds: ['ACX-3'], benignMembersInCampaigns: 3 });
    expect(campaignOutcomes([], labels)).toMatchObject({ attackCampaigns: 0, falseCampaigns: 0, mixedCampaigns: 0 });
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
