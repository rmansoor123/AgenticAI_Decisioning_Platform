import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { CampaignService } from '../campaigns/service.js';
import { CampaignStore } from '../campaigns/store.js';
import { CAMPAIGN_CONFIG } from '../campaigns/config.js';
import { infraKeysOf, storedKeySource } from '../campaigns/keys.js';
import { MemoryPayGraph } from '../../../evaluation/payments/memory-pay-graph.js';
import { createKeyedHasher } from '../../../agents/core/payment-risk/hashing.js';
import { TEST_KEY } from './helpers/events.js';
import { campaignIdFor } from '../../../agents/core/payment-risk/campaign-ids.js';
import { CAMPAIGNS_STATUS_KEYS } from '../status-view.js';
import { createPaymentsRiskRouter } from '../api.js';
import { IntelligenceHook } from '../campaigns/hook.js';
import { startPaymentsServices, stopPaymentsServices } from '../boot.js';
import { setPaymentsRuntime } from '../runtime.js';

const hasher = createKeyedHasher(TEST_KEY);
const NOW = '2026-12-10T12:00:00.000Z';
const at = (min) => new Date(Date.parse(NOW) - min * 60000).toISOString();
const co = (i, { ship = 'adr_' + 'd'.repeat(32), run = 'PSIM-R', min = 10, dev } = {}) => ({ checkoutId: `CHK-S${i}`, eventId: `PCE-S${i}`, ts: at(min + i), runId: run, simulated: true, buyerId: `BYR-SVC${'ABCDEFGHIJ'[i]}AAAAA`, cardFingerprint: 'cfp_' + 'abcdefghij'[i].repeat(32), deviceKey: dev ?? 'dvk_' + 'abcdefghij'[i].repeat(32), ipKey: 'ipk_' + 'a'.repeat(32), bin: '990001', shippingHash: ship, amount: 300 });
const ship = (c) => 'adr_' + c.repeat(32);
const DEV_X = 'dvk_' + 'x'.repeat(32);
// an account outside co()'s ten letters (own buyer, card and device)
const extra = (L, opts) => ({ ...co(3, opts), checkoutId: `CHK-M${L}`, eventId: `PCE-M${L}`, buyerId: `BYR-SVCM${L}AAAA`, cardFingerprint: 'cfp_' + L.toLowerCase().repeat(32), deviceKey: 'dvk_' + L.toLowerCase().repeat(32) });
async function world(rows) {
  const db = fakeQueryDb();
  for (const r of rows) await db.insert('pay_checkouts', 'checkout_id', r.checkoutId, r);
  const graph = new MemoryPayGraph();
  const svc = new CampaignService({ getDb: () => db, hasher, graph, store: new CampaignStore({ getDb: () => db }), config: CAMPAIGN_CONFIG, clock: () => Date.parse(NOW), log: () => {} });
  return { db, graph, svc };
}

describe('CampaignService', () => {
  it('a tick finds the drop, stores keys only, indexes the ACTIVE infrastructure and member accounts', async () => {
    const rows = [co(0), co(1), co(2), co(3, { ship: 'adr_' + 'e'.repeat(32) })];
    const { db, svc } = await world(rows);
    const r = await svc.tick({ nowIso: NOW });
    expect(r).toMatchObject({ status: 'ok', found: 1, active: 1 });
    const stored = await new CampaignStore({ getDb: () => db }).listActive();
    expect(stored).toHaveLength(1);
    expect(JSON.stringify(stored)).not.toMatch(/BYR-|dvk_|cfp_|ipk_|adr_|990001/);
    expect(svc.hitsFor(infraKeysOf(hasher, storedKeySource(rows[0])))).toEqual(['account', 'shipping']);
    expect(svc.hitsFor(infraKeysOf(hasher, storedKeySource(rows[3])))).toEqual([]);
  });
  it('a vanished ACTIVE campaign closes as stale, or superseded when a survivor holds its infrastructure; a truncated read never supersedes', async () => {
    // found again past activeHours: CLOSED stale
    const { db, svc } = await world([co(0), co(1), co(2)]);
    await svc.tick({ nowIso: NOW });
    const later = '2026-12-12T13:00:00.000Z';
    await svc.tick({ nowIso: later });
    const [c] = await new CampaignStore({ getDb: () => db }).listClosedSince('2026-12-12T00:00:00.000Z');
    expect(c).toMatchObject({ status: 'CLOSED', closedReason: 'stale' });

    // superseded (A15): a device campaign (4, 5, 6) and a shipping campaign (0, 1, 2); account 2 then uses the device, so the
    // groups union under the device seed (its rule held first) and the shipping campaign vanishes into the survivor
    const w = await world([co(0), co(1), co(2), co(4, { dev: DEV_X, ship: ship('k') }), co(5, { dev: DEV_X, ship: ship('l') }), co(6, { dev: DEV_X, ship: ship('m') })]);
    expect(await w.svc.tick({ nowIso: NOW })).toMatchObject({ status: 'ok', found: 2, active: 2 });
    const store = new CampaignStore({ getDb: () => w.db });
    const shipId = campaignIdFor(hasher.infraKey('shipping', ship('d')));
    const devId = campaignIdFor(hasher.infraKey('device', DEV_X));
    expect((await store.listActive()).map(x => x.campaignId).sort()).toEqual([devId, shipId].sort());
    await w.db.insert('pay_checkouts', 'checkout_id', 'CHK-S7', { ...co(7, { dev: DEV_X, ship: ship('n'), min: 1 }), buyerId: co(2).buyerId });
    expect(await w.svc.tick({ nowIso: NOW })).toMatchObject({ status: 'ok', found: 1, active: 1, truncated: false });
    expect(await store.get(shipId)).toMatchObject({ status: 'CLOSED', closedReason: 'superseded', supersededBy: devId, updatedAt: NOW });
    expect((await store.get(devId)).members).toHaveLength(6);
    expect(w.svc.status().campaignsClosed).toBe(1);

    // truncated read (A15): readLimit hit -> the campaign is not re-found, and nothing is closed
    const t = await world([co(0), co(1), co(2)]);
    await t.svc.tick({ nowIso: NOW });
    const [active] = await new CampaignStore({ getDb: () => t.db }).listActive();
    const small = { ...CAMPAIGN_CONFIG, graph: { ...CAMPAIGN_CONFIG.graph, readLimit: 1 } };
    const cut = new CampaignService({ getDb: () => t.db, hasher, graph: t.graph, store: new CampaignStore({ getDb: () => t.db }), config: small, clock: () => Date.parse(NOW), log: () => {} });
    expect(await cut.tick({ nowIso: NOW })).toMatchObject({ status: 'ok', found: 0, truncated: true });
    expect(await new CampaignStore({ getDb: () => t.db }).get(active.campaignId)).toEqual(active);
    expect(cut.status()).toMatchObject({ graphTruncated: 1, campaignsClosed: 0 });
    // a truncated read still closes, as stale, a campaign last seen more than activeHours ago (time alone; never a supersede)
    const o = await world([co(0), co(1), co(2)]);
    await o.svc.tick({ nowIso: NOW });
    const [old] = await new CampaignStore({ getDb: () => o.db }).listActive();
    const cutOld = new CampaignService({ getDb: () => o.db, hasher, graph: o.graph, store: new CampaignStore({ getDb: () => o.db }), config: small, clock: () => Date.parse(NOW), log: () => {} });
    expect(await cutOld.tick({ nowIso: later })).toMatchObject({ status: 'ok', found: 0, truncated: true });
    expect(await new CampaignStore({ getDb: () => o.db }).get(old.campaignId)).toMatchObject({ status: 'CLOSED', closedReason: 'stale', updatedAt: later });
    // the same campaign vanishing on a complete read (its rows are past readDays) closes as stale, with no supersededBy
    const far = '2027-02-01T00:00:00.000Z';
    expect(await t.svc.tick({ nowIso: far })).toMatchObject({ status: 'ok', found: 0, truncated: false });
    const gone = await new CampaignStore({ getDb: () => t.db }).get(active.campaignId);
    expect(gone).toMatchObject({ status: 'CLOSED', closedReason: 'stale', updatedAt: far });
    expect(gone).not.toHaveProperty('supersededBy');
  });
  it('an ACTIVE campaign left below the detection minimum (a cleanup detach) closes below_min_members, even on a truncated read (A17)', async () => {
    for (const readLimit of [CAMPAIGN_CONFIG.graph.readLimit, 1]) {
      const { db, graph, svc } = await world([co(0, { run: 'PSIM-K' }), co(1, { run: 'PSIM-K' }), co(2)]);
      await svc.tick({ nowIso: NOW });
      const store = new CampaignStore({ getDb: () => db });
      const [c] = await store.listActive();
      expect(c.runIds).toEqual(['PSIM-K', 'PSIM-R']);
      // what cleanupRun(PSIM-R) does to a campaign spanning a kept run: detach (members 3 -> 2) and delete the run's checkouts
      await store.upsert(store.detachRun(c, 'PSIM-R'));
      await db.delete('pay_checkouts', 'checkout_id', co(2).checkoutId);
      expect((await store.get(c.campaignId)).members).toHaveLength(2);
      const cfg = { ...CAMPAIGN_CONFIG, graph: { ...CAMPAIGN_CONFIG.graph, readLimit } };
      const next = new CampaignService({ getDb: () => db, hasher, graph, store, config: cfg, clock: () => Date.parse(NOW), log: () => {} });
      const r = await next.tick({ nowIso: NOW });
      expect(r).toMatchObject({ status: 'ok', found: 0, truncated: readLimit === 1 });
      expect(await store.get(c.campaignId)).toMatchObject({ status: 'CLOSED', closedReason: 'below_min_members', updatedAt: NOW, memberCount: 2 });
      expect(next.hitsFor(infraKeysOf(hasher, storedKeySource(co(0))))).toEqual([]);
    }
  });
  it('fails soft: a graph error keeps the previous index and counts a code', async () => {
    const { svc, graph } = await world([co(0), co(1), co(2)]);
    await svc.tick({ nowIso: NOW });
    const before = svc.hitsFor(infraKeysOf(hasher, storedKeySource(co(0))));
    graph.sharedInfra = async () => { throw Object.assign(new Error('bolt 10.0.0.9'), { code: 'ServiceUnavailable' }); };
    expect(await svc.tick({ nowIso: NOW })).toMatchObject({ status: 'failed', code: 'ServiceUnavailable' });
    expect(svc.hitsFor(infraKeysOf(hasher, storedKeySource(co(0))))).toEqual(before);
    expect(JSON.stringify(svc.status())).not.toMatch(/10\.0\.0\.9/);
  });
  it('a run-scoped tick reconciles only that run\'s campaigns (live, other-run and mixed-run rows untouched)', async () => {
    const live = [co(0, { run: null }), co(1, { run: null }), co(2, { run: null })].map(r => ({ ...r, runId: undefined, simulated: false }));
    const mine = [co(4, { ship: 'adr_' + 'f'.repeat(32) }), co(5, { ship: 'adr_' + 'f'.repeat(32) }), co(6, { ship: 'adr_' + 'f'.repeat(32) })];
    const other = [co(7, { run: 'PSIM-Q', ship: ship('g') }), co(8, { run: 'PSIM-Q', ship: ship('g') }), co(9, { run: 'PSIM-Q', ship: ship('g') })];
    const mixed = [extra('K', { run: 'PSIM-R', ship: ship('h') }), extra('L', { run: 'PSIM-Q', ship: ship('h') }), extra('M', { run: 'PSIM-Q', ship: ship('h') })];
    const { db } = await world([...live, ...mine, ...other, ...mixed]);
    const store = new CampaignStore({ getDb: () => db });
    const full = new CampaignService({ getDb: () => db, hasher, graph: new MemoryPayGraph(), store, config: CAMPAIGN_CONFIG, clock: () => Date.parse(NOW), log: () => {} });
    expect(await full.tick({ nowIso: NOW })).toMatchObject({ status: 'ok', found: 4, active: 4 });
    const rows = await store.listActive();
    const liveRow = rows.find(c => c.simulated === false);
    const otherRow = rows.find(c => JSON.stringify(c.runIds) === '["PSIM-Q"]');
    const mixedRow = rows.find(c => c.runIds.length === 2);
    const mineRow = rows.find(c => JSON.stringify(c.runIds) === '["PSIM-R"]');
    expect([liveRow, otherRow, mixedRow, mineRow].every(Boolean)).toBe(true);
    const scoped = new CampaignService({ getDb: () => db, hasher, graph: new MemoryPayGraph(), store, config: CAMPAIGN_CONFIG, clock: () => Date.parse(NOW), log: () => {}, scopeRunId: 'PSIM-R' });
    const scopedNow = '2026-12-13T12:00:00.000Z';
    expect(await scoped.tick({ nowIso: scopedNow })).toMatchObject({ status: 'ok' });
    expect(await store.get(liveRow.campaignId)).toEqual(liveRow);
    expect(await store.get(otherRow.campaignId)).toEqual(otherRow);
    expect(await store.get(mixedRow.campaignId)).toEqual(mixedRow);
    expect(await store.get(mineRow.campaignId)).toMatchObject({ status: 'CLOSED', closedReason: 'stale', updatedAt: scopedNow });
  });
  it('a scoped tick never rewrites a live or other-run campaign that its own run\'s accounts also name (found-side guard, review I1)', async () => {
    // the live accounts 0-2 and the run's accounts 4-6 ship to ONE drop: the full tick finds one mixed campaign; the run-scoped
    // tick, seeing only 4-6, detects the SAME PCX- id from the same seed; it must leave the stored row byte-identical
    for (const otherRun of [null, 'PSIM-Q']) {
      const base = [co(0), co(1), co(2)].map(r => (otherRun ? { ...r, runId: otherRun } : { ...r, runId: undefined, simulated: false }));
      const mine = [co(4), co(5), co(6)];
      const { db } = await world([...base, ...mine]);
      const store = new CampaignStore({ getDb: () => db });
      const full = new CampaignService({ getDb: () => db, hasher, graph: new MemoryPayGraph(), store, config: CAMPAIGN_CONFIG, clock: () => Date.parse(NOW), log: () => {} });
      expect(await full.tick({ nowIso: NOW })).toMatchObject({ status: 'ok', found: 1, active: 1 });
      const [row] = await store.listActive();
      expect(row.members).toHaveLength(6);
      expect(row.campaignId).toBe(campaignIdFor(hasher.infraKey('shipping', ship('d'))));
      for (const at of [NOW, '2026-12-13T12:00:00.000Z']) {   // found ACTIVE (would be rewritten), then found CLOSED (would be closed)
        const scoped = new CampaignService({ getDb: () => db, hasher, graph: new MemoryPayGraph(), store, config: CAMPAIGN_CONFIG, clock: () => Date.parse(NOW), log: () => {}, scopeRunId: 'PSIM-R' });
        const r = await scoped.tick({ nowIso: at });
        expect(r).toMatchObject({ status: 'ok', found: 1 });
        expect(await store.get(row.campaignId)).toEqual(row);
      }
    }
  });
  it('a CLOSED campaign found again keeps its stored reason and supersededBy, and is not rewritten when unchanged (review M1)', async () => {
    const { db, svc } = await world([co(0), co(1), co(2)]);
    const store = new CampaignStore({ getDb: () => db });
    const t1 = '2026-12-12T13:00:00.000Z';
    await svc.tick({ nowIso: NOW });
    await svc.tick({ nowIso: t1 });
    const [c] = await store.listClosedSince(t1);
    expect(c).toMatchObject({ status: 'CLOSED', closedReason: 'stale', updatedAt: t1 });
    // unchanged: the row (updatedAt included) is not rewritten
    await svc.tick({ nowIso: '2026-12-13T13:00:00.000Z' });
    expect(await store.get(c.campaignId)).toEqual(c);
    // a superseded row found again CLOSED with different content keeps superseded + supersededBy
    const other = campaignIdFor(hasher.infraKey('device', DEV_X));
    await store.upsert({ ...c, closedReason: 'superseded', supersededBy: other, lastSeenAt: '2026-12-10T11:00:00.000Z' });
    const t3 = '2026-12-14T13:00:00.000Z';
    await svc.tick({ nowIso: t3 });
    expect(await store.get(c.campaignId)).toMatchObject({ status: 'CLOSED', closedReason: 'superseded', supersededBy: other, updatedAt: t3, lastSeenAt: c.lastSeenAt });
  });
  it('the boost index is rebuilt from the stored ACTIVE rows seen within activeHours (review M1)', async () => {
    const { db, graph, svc } = await world([co(0), co(1), co(2)]);
    await svc.tick({ nowIso: NOW });
    const keys = infraKeysOf(hasher, storedKeySource(co(0)));
    // a fresh service after a truncated tick that did not find the campaign: still indexed (it was not closed)
    const small = { ...CAMPAIGN_CONFIG, graph: { ...CAMPAIGN_CONFIG.graph, readLimit: 1 } };
    const cut = new CampaignService({ getDb: () => db, hasher, graph, store: new CampaignStore({ getDb: () => db }), config: small, clock: () => Date.parse(NOW), log: () => {} });
    expect(await cut.tick({ nowIso: NOW })).toMatchObject({ status: 'ok', found: 0, truncated: true });
    expect(cut.hitsFor(keys)).toEqual(['account', 'shipping']);
    // an ACTIVE row last seen more than activeHours before the refresh instant is not indexed
    await svc.refreshIndex(Date.parse('2026-12-12T13:00:00.000Z'));
    expect(svc.hitsFor(keys)).toEqual([]);
    expect(svc.status()).toMatchObject({ indexSize: 0, campaignsActive: 0 });
    await svc.refreshIndex(Date.parse(NOW));
    expect(svc.hitsFor(keys)).toEqual(['account', 'shipping']);
  });
  it('final review I2: with Neo4j failing, a failed tick re-reads the index from Postgres, so an expired campaign stops boosting', async () => {
    const { db, graph, svc } = await world([co(0), co(1), co(2)]);
    expect(await svc.tick({ nowIso: NOW })).toMatchObject({ status: 'ok', active: 1 });
    const keys = infraKeysOf(hasher, storedKeySource(co(0)));
    expect(svc.hitsFor(keys)).toEqual(['account', 'shipping']);
    // Neo4j goes down: every tick fails at the graph write; the stored row stays ACTIVE (no reconcile runs)
    vi.spyOn(graph, 'upsertEdges').mockRejectedValue(Object.assign(new Error('down'), { code: 'neo4j_unavailable' }));
    // within activeHours the campaign still boosts (its last activity is recent)
    expect(await svc.tick({ nowIso: '2026-12-10T12:05:00.000Z' })).toMatchObject({ status: 'failed', code: 'neo4j_unavailable' });
    expect(svc.hitsFor(keys)).toEqual(['account', 'shipping']);
    // four days later: still failing, but the campaign's last activity is older than activeHours -> no longer indexed
    expect(await svc.tick({ nowIso: '2026-12-14T12:00:00.000Z' })).toMatchObject({ status: 'failed', code: 'neo4j_unavailable' });
    expect(svc.hitsFor(keys)).toEqual([]);
    expect(svc.status()).toMatchObject({ indexSize: 0, campaignsActive: 0, tickFailed: 2, lastTickCode: 'neo4j_unavailable' });
    const [row] = await new CampaignStore({ getDb: () => db }).listActive();
    expect(row.status).toBe('ACTIVE');   // nothing was written while the graph was down
  });
  it('final review I2: when the Postgres re-read also fails after a failed tick, the index is cleared (deterministic band stands)', async () => {
    const { graph, svc } = await world([co(0), co(1), co(2)]);
    await svc.tick({ nowIso: NOW });
    const keys = infraKeysOf(hasher, storedKeySource(co(0)));
    expect(svc.hitsFor(keys)).toEqual(['account', 'shipping']);
    vi.spyOn(graph, 'upsertEdges').mockRejectedValue(new Error('down'));
    vi.spyOn(svc.store, 'listActive').mockRejectedValue(new Error('pg down'));
    expect(await svc.tick({ nowIso: '2026-12-10T12:05:00.000Z' })).toMatchObject({ status: 'failed' });
    expect(svc.hitsFor(keys)).toEqual([]);
    expect(svc.status()).toMatchObject({ indexSize: 0, campaignsActive: 0 });
  });
  it('start never touches the graph at boot; the first tick is delayed', async () => {
    vi.useFakeTimers();
    const { svc, graph } = await world([]);
    const spy = vi.spyOn(graph, 'ensureSchema');
    svc.start();
    expect(spy).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(CAMPAIGN_CONFIG.graph.firstTickMs + 10);
    expect(spy).toHaveBeenCalledTimes(1);
    await svc.stop();
    vi.useRealTimers();
  });
});

describe('status: counts and codes only, inside the open whitelist', () => {
  it('every real status key of the service is whitelisted; the open route merges hook and service', async () => {
    const { svc } = await world([co(0), co(1), co(2)]);
    await svc.tick({ nowIso: NOW });
    const real = Object.keys(svc.status());
    expect(real.length).toBeGreaterThan(8);
    expect(real.filter(k => !(k in CAMPAIGNS_STATUS_KEYS))).toEqual([]);
    expect(JSON.stringify(svc.status())).not.toMatch(/pi[a-z]_|PCX-|BYR-|[0-9a-f]{8}/);
    const a = express();
    const hook = { status: () => ({ observed: 3, failed: 0, counterHits: 0, graphHits: 1 }) };
    const rt = { campaignsStatus: { enabled: true, reason: null, countersEnabled: false, countersReason: 'redis_not_configured', graphEnabled: true, graphReason: null }, intelligence: hook, campaigns: svc };
    a.use('/api/payments/risk', createPaymentsRiskRouter({ getDb: () => fakeQueryDb(), getRuntime: () => rt, adminRead: (_req, res) => res.status(401).json({ success: false }) }));
    const srv = await new Promise(r => { const s2 = a.listen(0, () => r(s2)); });
    try {
      const body = await fetch(`http://127.0.0.1:${srv.address().port}/api/payments/risk/status`).then(r => r.json());
      expect(body.data.campaigns).toMatchObject({ enabled: true, graphEnabled: true, graphReason: null, observed: 3, graphHits: 1, ticks: 1, tickFailed: 0, campaignsFound: 1, campaignsActive: 1, indexSize: 4, lastTickAt: NOW });
      expect(JSON.stringify(body)).not.toMatch(/pi[a-z]_|PCX-/);
    } finally { await new Promise(r => srv.close(r)); }
  });
});

describe('boot: the graph service (OFF with a code; started only after ingestion; never touches the graph at boot)', () => {
  beforeEach(() => setPaymentsRuntime(null));
  const okDb = () => ({ count: vi.fn(async () => 0) });
  const services = [];
  class FakeService {
    constructor(o) { this.o = o; this.start = vi.fn(); this.stop = vi.fn(async () => {}); this.refreshIndex = vi.fn(async () => {}); this.hitsFor = () => []; services.push(this); }
    status() { return { ticks: 0 }; }
  }
  const opts = (env = {}, over = {}) => ({ env: { PAYMENTS_HASH_KEY: TEST_KEY, PAYMENTS_PREVENTION: 'false', PAYMENTS_DISPUTES: 'false', ...env }, getDb: okDb, getStreaming: vi.fn(async () => ({ createConsumerGroup: vi.fn() })), getStreamingBackendType: () => 'kafka', createIngestion: vi.fn(() => ({ start: vi.fn(async () => {}), stop: vi.fn(async () => {}), status: () => ({ keyId: 'abcd1234' }) })), log: vi.fn(), ...over });
  const logs = (o) => o.log.mock.calls.map(c => c[0]);
  const realLoadGraph = async () => ({ ...(await import('../campaigns/service.js')), ...(await import('../campaigns/neo4j-graph.js')), ...(await import('../campaigns/store.js')) });

  it('GRAPH_BACKEND unset: graph OFF graph_backend_not_neo4j; the hook and its counters are unaffected', async () => {
    const o = opts({}, { loadGraph: async () => { throw new Error('should not load'); } });
    const rt = await startPaymentsServices(o);
    expect(rt.campaignsStatus).toEqual({ enabled: true, reason: null, countersEnabled: false, countersReason: 'redis_not_configured', graphEnabled: false, graphReason: 'graph_backend_not_neo4j' });
    expect(rt.campaigns).toBeNull();
    expect(rt.intelligence).toBeInstanceOf(IntelligenceHook);
    expect(logs(o)).toContain('[payments] campaigns on (counters off: redis_not_configured; graph OFF: graph_backend_not_neo4j)');
  });
  it('pay_campaigns missing: migration_029_missing; another probe error is db_probe_failed:<code>; a bad graph module is config_invalid', async () => {
    const missing = () => ({ count: vi.fn(async (t) => { if (t === 'pay_campaigns') throw Object.assign(new Error('relation "pay_campaigns" does not exist'), { code: '42P01' }); return 0; }) });
    const rt = await startPaymentsServices(opts({ GRAPH_BACKEND: 'neo4j' }, { getDb: missing, loadGraph: realLoadGraph }));
    expect(rt.campaignsStatus).toMatchObject({ enabled: true, graphEnabled: false, graphReason: 'migration_029_missing' });
    expect(rt.ingestionStatus).toEqual({ enabled: true, reason: null });
    setPaymentsRuntime(null);
    const down = () => ({ count: vi.fn(async (t) => { if (t === 'pay_campaigns') throw Object.assign(new Error('10.0.0.7 refused'), { code: 'ECONNREFUSED' }); return 0; }) });
    const o2 = opts({ GRAPH_BACKEND: 'neo4j' }, { getDb: down, loadGraph: realLoadGraph });
    expect((await startPaymentsServices(o2)).campaignsStatus).toMatchObject({ graphEnabled: false, graphReason: 'db_probe_failed:ECONNREFUSED' });
    expect(JSON.stringify(o2.log.mock.calls)).not.toMatch(/10\.0\.0\.7/);
    setPaymentsRuntime(null);
    const rt3 = await startPaymentsServices(opts({ GRAPH_BACKEND: 'neo4j' }, { loadGraph: async () => ({}) }));
    expect(rt3.campaignsStatus).toMatchObject({ enabled: true, graphEnabled: false, graphReason: 'config_invalid:graph_module_invalid' });
  });
  it('graph on: a real CampaignService wired to the hook, started after ingestion, index refreshed in the background, no driver call at boot; stop stops it', async () => {
    const getNeo4jDriver = vi.fn(() => { throw new Error('boot must not open a session'); });
    const o = opts({ GRAPH_BACKEND: 'neo4j' }, { loadGraph: realLoadGraph, getNeo4jDriver, getDb: () => fakeQueryDb() });
    const rt = await startPaymentsServices(o);
    expect(rt.campaignsStatus).toMatchObject({ enabled: true, graphEnabled: true, graphReason: null });
    expect(rt.campaigns).toBeInstanceOf(CampaignService);
    expect(rt.intelligence.campaigns).toBe(rt.campaigns);
    expect(rt.campaigns.graph.kind).toBe('neo4j');
    expect(rt.campaigns.first).not.toBeNull();   // the delayed first tick is armed; nothing ran yet
    expect(rt.campaigns.status().ticks).toBe(0);
    expect(getNeo4jDriver).not.toHaveBeenCalled();
    expect(logs(o).some(l => /^\[payments\] campaigns on \(counters off: redis_not_configured; graph neo4j, key id [0-9a-f]{8}, first tick in 30 s\)$/.test(l))).toBe(true);
    expect(JSON.stringify(o.log.mock.calls)).not.toContain(TEST_KEY);
    const svc = rt.campaigns;
    expect(await stopPaymentsServices({ log: () => {} })).toBe('stopped');
    expect(rt.campaigns).toBeNull();
    expect(svc.first).toBeNull();
    expect(svc.timer).toBeNull();
    expect(rt.campaignsStatus).toMatchObject({ enabled: false, reason: 'stopped', graphEnabled: false, graphReason: 'stopped' });
  });
  it('the Neo4j transaction bound is the campaign config\'s graph.txTimeoutMs (one definition; review M3)', async () => {
    const o = opts({ GRAPH_BACKEND: 'neo4j' }, { loadGraph: realLoadGraph, getNeo4jDriver: () => null, getDb: () => fakeQueryDb() });
    expect((await startPaymentsServices(o)).campaigns.graph.timeoutMs).toBe(CAMPAIGN_CONFIG.graph.txTimeoutMs);
    await stopPaymentsServices({ log: () => {} });
    setPaymentsRuntime(null);
    const tuned = { ...CAMPAIGN_CONFIG, graph: { ...CAMPAIGN_CONFIG.graph, txTimeoutMs: 1234 } };
    const loadIntelligence = async () => ({ ...(await import('../campaigns/config.js')), ...(await import('../campaigns/counters.js')), ...(await import('../campaigns/hook.js')), ...(await import('../../../agents/core/payment-risk/hashing.js')), CAMPAIGN_CONFIG: tuned });
    const rt = await startPaymentsServices(opts({ GRAPH_BACKEND: 'neo4j' }, { loadGraph: realLoadGraph, loadIntelligence, getNeo4jDriver: () => null, getDb: () => fakeQueryDb() }));
    expect(rt.campaigns.graph.timeoutMs).toBe(1234);
    expect(rt.campaigns.config).toBe(tuned);
    await stopPaymentsServices({ log: () => {} });
  });
  it('the service is started and its index refreshed only when ingestion started; an ingestion that never starts leaves it null (ingestion_off)', async () => {
    services.length = 0;
    const mod = async () => ({ ...(await realLoadGraph()), CampaignService: FakeService });
    const bad = opts({ GRAPH_BACKEND: 'neo4j' }, { loadGraph: mod });
    bad.createIngestion = vi.fn(() => ({ start: vi.fn(async () => { throw Object.assign(new Error('x'), { code: 'KAFKA_DOWN' }); }), stop: vi.fn(async () => {}), status: () => ({}) }));
    const rt = await startPaymentsServices(bad);
    expect(services).toHaveLength(1);
    expect(services[0].start).not.toHaveBeenCalled();
    expect(services[0].refreshIndex).not.toHaveBeenCalled();
    expect(rt.campaigns).toBeNull();
    expect(rt.campaignsStatus).toMatchObject({ enabled: false, reason: 'ingestion_off', graphEnabled: false, graphReason: 'ingestion_off' });
    setPaymentsRuntime(null);
    const rt2 = await startPaymentsServices(opts({ GRAPH_BACKEND: 'neo4j' }, { loadGraph: mod }));
    expect(services).toHaveLength(2);
    expect(rt2.campaigns).toBe(services[1]);
    expect(services[1].start).toHaveBeenCalledTimes(1);
    expect(services[1].refreshIndex).toHaveBeenCalledTimes(1);
    await stopPaymentsServices({ log: () => {} });
    expect(services[1].stop).toHaveBeenCalledTimes(1);
  });
});
