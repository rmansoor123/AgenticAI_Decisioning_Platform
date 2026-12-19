// Plan P4 rulings 11-12 (R4): keyed infrastructure keys, Redis velocity counters (failure-soft), the campaign config, the
// ingestion hook, its boot (OFF with a code, never stops ingestion) and the open /status.campaigns whitelist.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import { createKeyedHasher, INFRA_KEY_RE, KEYED_HASH_RE } from '../../../agents/core/payment-risk/hashing.js';
import { CAMPAIGN_CONFIG, validateCampaignConfig } from '../campaigns/config.js';
import { infraKeysOf, eventKeySource, storedKeySource } from '../campaigns/keys.js';
import { createRedisCounterStore, createVelocityCounters, COUNTER_PREFIX } from '../campaigns/counters.js';
import { IntelligenceHook } from '../campaigns/hook.js';
import { MemoryCounterStore } from '../../../evaluation/shared/memory-counter-store.js';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { createPaymentsIngestion } from '../ingestion.js';
import { PaymentsExecutor } from '../executor.js';
import { PAYMENTS_POLICIES, PAYMENTS_MODEL_POLICY } from '../policies/payments-pack.js';
import { ACTIONS_CONFIG } from '../actions-config.js';
import { startPaymentsServices, stopPaymentsServices } from '../boot.js';
import { setPaymentsRuntime } from '../runtime.js';
import { createPaymentsRiskRouter } from '../api.js';
import { CAMPAIGNS_STATUS_KEYS } from '../status-view.js';
import { TEST_KEY, checkoutEvent } from './helpers/events.js';

const hasher = createKeyedHasher(TEST_KEY);
const stored = { buyerId: 'BYR-ABCDEFGHIJ', cardFingerprint: 'cfp_' + 'c'.repeat(32), deviceKey: 'dvk_' + 'd'.repeat(32), ipKey: 'ipk_' + 'i'.repeat(32), bin: '990001', shippingHash: 'adr_' + 's'.repeat(32) };

describe('infrastructure keys (ruling 11)', () => {
  it('one prefix per kind, digit-free, keyed, never a stored hash, null for empty', () => {
    const keys = infraKeysOf(hasher, storedKeySource(stored));
    expect(Object.keys(keys)).toEqual(['account', 'card', 'device', 'ip', 'bin', 'shipping']);
    for (const v of Object.values(keys)) { expect(v).toMatch(INFRA_KEY_RE); expect(v).not.toMatch(KEYED_HASH_RE); expect(v).not.toMatch(/\d/); }
    expect(keys.bin).not.toContain('990001');
    // A5: TEST_KEY is 'ab'.repeat(32), so another key must differ from it
    expect(infraKeysOf(createKeyedHasher('cd'.repeat(32)), storedKeySource(stored)).device).not.toBe(keys.device);
    expect(hasher.infraKey('device', '')).toBeNull();
    expect(() => hasher.infraKey('email', 'x')).toThrow(/infra_kind_unknown/);
    const e = { accountId: stored.buyerId, card: { fingerprint: stored.cardFingerprint, bin: stored.bin }, deviceKey: stored.deviceKey, ipKey: stored.ipKey, shipping: { hash: stored.shippingHash } };
    expect(infraKeysOf(hasher, eventKeySource(e))).toEqual(keys);     // the live event and the stored row give the same keys
  });
  it('each kind has its own HMAC namespace: the same value under two kinds gives unrelated bodies', () => {
    const a = hasher.infraKey('device', 'same-value');
    const b = hasher.infraKey('ip', 'same-value');
    expect(a.slice(4)).not.toBe(b.slice(4));
    expect(a.slice(4)).not.toBe(hasher.hash('device', 'same-value').slice(4, 28));
    expect(infraKeysOf(hasher, storedKeySource({}))).toEqual({ account: null, card: null, device: null, ip: null, bin: null, shipping: null });
  });
});

describe('config', () => {
  it('validates; boost capped at grey; seeds well-formed', () => {
    expect(CAMPAIGN_CONFIG.version).toBe('pay-campaign-v1');
    expect(CAMPAIGN_CONFIG.boost.capBand).toBe('grey');
    expect(() => validateCampaignConfig({ ...CAMPAIGN_CONFIG, boost: { ...CAMPAIGN_CONFIG.boost, capBand: 'high' } })).toThrow(/campaign_config/);
    expect(() => validateCampaignConfig({ ...CAMPAIGN_CONFIG, seeds: { x: { key: 'email', member: 'card', windowMinutes: 5, minDistinct: 2 } } })).toThrow(/campaign_config/);
  });
  it('carries the ruling-12 values verbatim and is frozen deeply', () => {
    expect(CAMPAIGN_CONFIG.counters).toEqual({ cap: 500, ttlSlackMinutes: 60, timeoutMs: 50, maxInFlight: 256 });
    expect(CAMPAIGN_CONFIG.seeds).toEqual({
      device_cards: { key: 'device', member: 'card', windowMinutes: 1440, minDistinct: 5 },
      ip_cards: { key: 'ip', member: 'card', windowMinutes: 60, minDistinct: 6 },
      bin_small_cards: { key: 'bin', member: 'card', windowMinutes: 15, minDistinct: 8, smallAmountOnly: true },
      card_accounts: { key: 'card', member: 'account', windowMinutes: 10080, minDistinct: 3 }
    });
    expect(Object.isFrozen(CAMPAIGN_CONFIG.seeds.device_cards)).toBe(true);
    expect(Object.isFrozen(CAMPAIGN_CONFIG.graph.reportOnly)).toBe(true);
    expect(() => validateCampaignConfig({ ...CAMPAIGN_CONFIG, counters: { ...CAMPAIGN_CONFIG.counters, timeoutMs: 500 } })).toThrow(/campaign_config:counters/);
    expect(() => validateCampaignConfig({ ...CAMPAIGN_CONFIG, version: 'pay-campaign-v2' })).toThrow(/campaign_config:version/);
  });
});

describe('the Redis store holds keyed values only, under the payments prefix', () => {
  it('pipeline keys and members', async () => {
    const seen = [];
    const pipe = { zadd: (...a) => (seen.push(['zadd', ...a]), pipe), zremrangebyrank: () => pipe, expire: (...a) => (seen.push(['expire', ...a]), pipe), zcount: () => pipe, exec: async () => [[null, 1], [null, 0], [null, 1], [null, 1]] };
    const redis = { pipeline: () => pipe, zcount: async () => 0 };
    const counters = createVelocityCounters({ store: createRedisCounterStore({ getRedis: () => redis, isAvailable: () => true }), config: CAMPAIGN_CONFIG });
    const keys = infraKeysOf(hasher, storedKeySource(stored));
    await counters.observe({ ts: '2026-12-10T12:00:00.000Z', keys, small: true });
    const text = JSON.stringify(seen);
    expect(seen.some(([op, k]) => op === 'zadd' && k.startsWith(`${COUNTER_PREFIX}:device_cards:pid_`))).toBe(true);
    expect(text).not.toMatch(/BYR-|dvk_|cfp_|ipk_|adr_|990001/);
    expect(seen.filter(([op]) => op === 'expire').every(([, , ttl]) => ttl > 0)).toBe(true);
    expect(COUNTER_PREFIX).toBe('pay:infra:v1');
  });
  it('Redis not configured or down: unavailable with a code, never a throw', async () => {
    const counters = createVelocityCounters({ store: createRedisCounterStore({ getRedis: () => null, isAvailable: () => false }), config: CAMPAIGN_CONFIG });
    expect(await counters.observe({ ts: '2026-12-10T12:00:00.000Z', keys: infraKeysOf(hasher, storedKeySource(stored)) })).toMatchObject({ status: 'unavailable', reason: 'redis_unavailable' });
  });
});

describe('IntelligenceHook', () => {
  it('returns counter hits as codes and never throws', async () => {
    const hook = new IntelligenceHook({ hasher, counters: createVelocityCounters({ store: new MemoryCounterStore(), config: CAMPAIGN_CONFIG }), config: CAMPAIGN_CONFIG });
    let r;
    for (let i = 0; i < 6; i++) r = await hook.observe({ ts: `2026-12-10T12:0${i}:00.000Z`, amount: 2, accountId: 'BYR-ABCDEFGHIJ', card: { fingerprint: `cfp_${'abcdefghijklmnop'[i].repeat(32)}`, bin: '990001' }, deviceKey: stored.deviceKey, ipKey: stored.ipKey, shipping: { hash: null } });
    expect(r.hits).toContain('counter:device_cards');
    expect(r.version).toBe('pay-campaign-v1');
    const broken = new IntelligenceHook({ hasher, counters: { observe: async () => { throw new Error('boom'); }, status: () => ({}) }, config: CAMPAIGN_CONFIG });
    expect(await broken.observe({ ts: '2026-12-10T12:00:00.000Z', accountId: 'BYR-ABCDEFGHIJ', card: {}, shipping: {} })).toMatchObject({ hits: [], counterStatus: 'unavailable' });
    expect(await new IntelligenceHook({ hasher, config: CAMPAIGN_CONFIG }).observe({ ts: '2026-12-10T12:00:00.000Z', card: {}, shipping: {} })).toMatchObject({ hits: [], counterStatus: 'off' });
  });
  it('graph hits (Task 8 seam) are codes; a throwing campaign index or a garbage hit never leaks; status is counts only', async () => {
    const hook = new IntelligenceHook({ hasher, config: CAMPAIGN_CONFIG });
    const seenKeys = [];
    hook.setCampaigns({ hitsFor: (keys) => { seenKeys.push(keys); return ['shipping', 'device', 'BYR-ABCDEFGHIJ leaked']; } });
    const r = await hook.observe({ ts: '2026-12-10T12:00:00.000Z', accountId: 'BYR-ABCDEFGHIJ', card: {}, deviceKey: stored.deviceKey, shipping: { hash: stored.shippingHash } });
    expect(r.hits).toEqual(['graph:device', 'graph:shipping']);
    expect(seenKeys[0].device).toMatch(INFRA_KEY_RE);
    hook.setCampaigns({ hitsFor: () => { throw new Error('BYR-ABCDEFGHIJ'); } });
    const r2 = await hook.observe({ ts: '2026-12-10T12:00:00.000Z', accountId: 'BYR-ABCDEFGHIJ', card: {}, shipping: {} });
    expect(r2.hits).toEqual([]);
    expect(JSON.stringify([r, r2, hook.status()])).not.toMatch(/BYR-|pid_|pis_|dvk_/);
    expect(hook.status()).toMatchObject({ observed: 2, graphHits: 2 });
  });
});

const ALL = [...PAYMENTS_POLICIES, PAYMENTS_MODEL_POLICY];
const registry = () => ({ get: (id) => { const p = ALL.find(x => x.policyId === id); return p ? { ...p, mode: 'shadow', version: 1 } : null; } });

describe('ingestion runs the hook beside the model step; the executor records the hit (Task 6 seam)', () => {
  const ingest = async (intelligence, over = {}) => {
    const db = fakeQueryDb();
    const ing = createPaymentsIngestion({ getDb: () => db, secret: TEST_KEY, linkage: null, riskEventsEnabled: false, log: () => {}, ...(intelligence ? { intelligence } : {}), ...over });
    const admit = vi.fn(() => ({ admitted: true, done: Promise.resolve([]) }));
    ing.setPrevention({ admitCheckout: admit, admitIssuer: vi.fn() });
    const ev = checkoutEvent();
    const res = await ing.ingest('payments.checkout', JSON.stringify(ev));
    return { res, admit, ev };
  };
  it('the hook sees the enriched event (keyed device / ip, no raw IP or fingerprint); admit and the shadow record carry the codes', async () => {
    const campaign = { version: 'pay-campaign-v1', hits: ['counter:device_cards'], counterStatus: 'ok', reason: null };
    const intelligence = { observe: vi.fn(async () => campaign) };
    const { res, admit, ev } = await ingest(intelligence);
    expect(res.status).toBe('ingested');
    const seen = intelligence.observe.mock.calls[0][0];
    expect(seen.deviceKey).toMatch(/^dvk_[a-p]{32}$/);
    expect(seen.ipKey).toMatch(/^ipk_[a-p]{32}$/);
    expect(seen).not.toHaveProperty('ip');
    expect(JSON.stringify(seen)).not.toContain(ev.ip);
    expect(JSON.stringify(seen)).not.toContain(ev.device.fingerprint);
    expect(admit.mock.calls[0][0].campaign).toEqual(campaign);
    const exec = new PaymentsExecutor({ getDb: () => fakeQueryDb(), getRegistry: registry, getControls: () => ({ isKillSwitchOn: () => false }), getAudit: () => null, config: ACTIONS_CONFIG, log: () => {} });
    const checkout = { checkoutId: 'CHK-CAMP-000001', eventId: 'PCE-CAMP-000001', ts: '2026-12-10T12:00:00.000Z', runId: 'PSIM-C', simulated: true, buyerId: 'BYR-ABCDEFGHIJ', amount: 250, issuer: null, cardFingerprint: 'cfp_' + 'c'.repeat(32), deviceKey: 'dvk_' + 'd'.repeat(32), bin: '990001' };
    const base = await exec.decide({ checkout, score: { value: 40, band: 'grey', weightsVersion: 'pay-weights-v0', factors: [] }, band: 'grey', raw: null });
    const exec2 = new PaymentsExecutor({ getDb: () => fakeQueryDb(), getRegistry: registry, getControls: () => ({ isKillSwitchOn: () => false }), getAudit: () => null, config: ACTIONS_CONFIG, log: () => {} });
    const recs = await exec2.decide({ checkout, score: { value: 40, band: 'grey', weightsVersion: 'pay-weights-v0', factors: [] }, band: 'grey', raw: null, campaign: admit.mock.calls[0][0].campaign });
    expect(recs.length).toBeGreaterThan(0);
    expect(recs[0].campaign).toEqual({ version: 'pay-campaign-v1', hits: ['counter:device_cards'] });
    expect(recs.map(r => [r.policyId, r.band, r.outcome])).toEqual(base.map(r => [r.policyId, r.band, r.outcome]));
  });
  it('a throwing, rejecting or hanging hook never fails or stalls the ingest (campaign null)', async () => {
    for (const intelligence of [{ observe: () => { throw new Error('sync boom'); } }, { observe: async () => { throw new Error('async boom'); } }]) {
      const { res, admit } = await ingest(intelligence);
      expect(res.status).toBe('ingested');
      expect(admit.mock.calls[0][0].campaign).toBeNull();
    }
    const t0 = Date.now();
    const { res, admit } = await ingest({ observe: () => new Promise(() => {}) }, { intelligenceTimeoutMs: 30 });
    expect(res.status).toBe('ingested');
    expect(admit.mock.calls[0][0].campaign).toBeNull();
    expect(Date.now() - t0).toBeLessThan(2000);
  });
  it('without a hook the admit shape is unchanged (campaign null)', async () => {
    const { admit } = await ingest(null);
    expect(admit.mock.calls[0][0].campaign ?? null).toBeNull();
  });
});

describe('boot: prepareIntelligence (OFF with a code; never stops ingestion)', () => {
  beforeEach(() => setPaymentsRuntime(null));
  const okDb = () => ({ count: vi.fn(async () => 0) });
  const opts = (env = {}, over = {}) => ({ env: { PAYMENTS_HASH_KEY: TEST_KEY, PAYMENTS_PREVENTION: 'false', PAYMENTS_DISPUTES: 'false', ...env }, getDb: okDb, getStreaming: vi.fn(async () => ({ createConsumerGroup: vi.fn() })), getStreamingBackendType: () => 'kafka', createIngestion: vi.fn(() => ({ start: vi.fn(async () => {}), stop: vi.fn(async () => {}), status: () => ({ keyId: 'abcd1234' }) })), log: vi.fn(), ...over });
  const logs = (o) => o.log.mock.calls.map(c => c[0]);

  it('PAYMENTS_CAMPAIGNS=false: OFF disabled_by_env, nothing passed to the ingestion', async () => {
    const o = opts({ PAYMENTS_CAMPAIGNS: 'false' }, { loadIntelligence: async () => { throw new Error('should not load'); } });
    const rt = await startPaymentsServices(o);
    expect(rt.campaignsStatus).toEqual({ enabled: false, reason: 'disabled_by_env', countersEnabled: false, countersReason: 'disabled_by_env', graphEnabled: false, graphReason: 'disabled_by_env' });
    expect(rt.intelligence).toBeNull();
    expect(o.createIngestion.mock.calls[0][0]).not.toHaveProperty('intelligence');
    expect(logs(o)).toContain('[payments] campaigns OFF: disabled_by_env');
  });
  it('a bad campaign module is config_invalid:<code>; ingestion and the model are unaffected', async () => {
    const o = opts({}, { loadIntelligence: async () => { throw Object.assign(new Error('x'), { code: 'campaign_config:boost' }); } });
    const rt = await startPaymentsServices(o);
    expect(rt.campaignsStatus).toMatchObject({ enabled: false, reason: 'config_invalid:campaign_config:boost' });
    expect(rt.ingestionStatus).toEqual({ enabled: true, reason: null });
    expect(o.createIngestion.mock.calls[0][0]).not.toHaveProperty('intelligence');
  });
  it('no Redis configured (CACHE_BACKEND=memory in unit tests): the hook runs without counters (redis_not_configured)', async () => {
    const o = opts();
    const rt = await startPaymentsServices(o);
    expect(rt.campaignsStatus).toEqual({ enabled: true, reason: null, countersEnabled: false, countersReason: 'redis_not_configured', graphEnabled: false, graphReason: 'graph_backend_not_neo4j' });
    expect(rt.intelligence).toBeInstanceOf(IntelligenceHook);
    expect(rt.intelligence.counters).toBeNull();
    expect(o.createIngestion.mock.calls[0][0].intelligence).toBe(rt.intelligence);
    expect(logs(o)).toContain('[payments] campaigns on (counters off: redis_not_configured; graph OFF: graph_backend_not_neo4j)');
  });
  it('Redis present: counters on under the payments prefix; the key never reaches a log', async () => {
    const redis = { pipeline: vi.fn(), zcount: vi.fn() };
    const o = opts({}, { getRedis: () => redis, redisAvailable: () => true });
    const rt = await startPaymentsServices(o);
    expect(rt.campaignsStatus).toEqual({ enabled: true, reason: null, countersEnabled: true, countersReason: null, graphEnabled: false, graphReason: 'graph_backend_not_neo4j' });
    expect(rt.intelligence.counters).not.toBeNull();
    expect(logs(o)).toContain('[payments] campaigns on (counters redis pay:infra:v1; graph OFF: graph_backend_not_neo4j)');
    expect(JSON.stringify(o.log.mock.calls)).not.toContain(TEST_KEY);
    expect(redis.pipeline).not.toHaveBeenCalled();   // boot never writes to Redis
  });
  it('a throwing Redis getter leaves the counters off (redis_not_configured), never the hook', async () => {
    const rt = await startPaymentsServices(opts({}, { getRedis: () => { throw new Error('ECONNREFUSED 10.0.0.1'); }, redisAvailable: () => false }));
    expect(rt.campaignsStatus).toMatchObject({ enabled: true, countersEnabled: false, countersReason: 'redis_not_configured' });
  });
  it('an ingestion that never starts leaves the hook off (ingestion_off); stop turns it off (stopped)', async () => {
    const o = opts();
    o.createIngestion = vi.fn(() => ({ start: vi.fn(async () => { throw Object.assign(new Error('x'), { code: 'KAFKA_DOWN' }); }), stop: vi.fn(async () => {}), status: () => ({}) }));
    const rt = await startPaymentsServices(o);
    expect(rt.intelligence).toBeNull();
    expect(rt.campaignsStatus).toMatchObject({ enabled: false, reason: 'ingestion_off' });
    setPaymentsRuntime(null);
    const rt2 = await startPaymentsServices(opts());
    expect(rt2.intelligence).not.toBeNull();
    await stopPaymentsServices({ log: () => {} });
    expect(rt2.intelligence).toBeNull();
    expect(rt2.campaignsStatus).toMatchObject({ enabled: false, reason: 'stopped' });
  });
});

describe('/status.campaigns (open, whitelisted: counts and codes only)', () => {
  const serve = async (rt) => {
    const a = express();
    a.use('/api/payments/risk', createPaymentsRiskRouter({ getDb: () => fakeQueryDb(), getRuntime: () => rt, adminRead: (_req, res) => res.status(401).json({ success: false }) }));
    const srv = await new Promise(r => { const s2 = a.listen(0, () => r(s2)); });
    const url = `http://127.0.0.1:${srv.address().port}/api/payments/risk/status`;
    return { get: () => fetch(url).then(r => r.json()), close: () => new Promise(r => srv.close(r)) };
  };
  it('serves the hook and counter counters; drops keys, key ids and anything else', async () => {
    const live = { status: () => ({ observed: 4, failed: 0, counterHits: 2, graphHits: 0, countersObserved: 4, countersUnavailable: 1, countersTimeouts: 1, countersOverloaded: 0, countersLastFailureCode: 'timeout', countersInFlight: 0, hotHits: { device_cards: 2, 'pid_aaaaaaaaaaaaaaaaaaaaaaaa x': 1 }, keyId: 'abcd1234', lastKey: 'pid_' + 'a'.repeat(24) }) };
    const s = await serve({ campaignsStatus: { enabled: true, reason: null, countersEnabled: true, countersReason: null }, intelligence: live });
    try {
      const body = await s.get();
      expect(body.data.campaigns).toEqual({ enabled: true, reason: null, countersEnabled: true, countersReason: null, observed: 4, failed: 0, counterHits: 2, graphHits: 0, countersObserved: 4, countersUnavailable: 1, countersTimeouts: 1, countersOverloaded: 0, countersLastFailureCode: 'timeout', countersInFlight: 0, hotHits: { device_cards: 2 } });
      expect(JSON.stringify(body)).not.toMatch(/pid_|abcd1234/);
    } finally { await s.close(); }
    const off = await serve({ campaignsStatus: { enabled: false, reason: 'disabled_by_env', countersEnabled: false, countersReason: 'disabled_by_env' }, intelligence: null });
    try { expect((await off.get()).data.campaigns).toEqual({ enabled: false, reason: 'disabled_by_env', countersEnabled: false, countersReason: 'disabled_by_env' }); } finally { await off.close(); }
  });
  it('the whitelist pins every real status key of the hook and the counters (nothing an identity could ride on)', () => {
    const hook = new IntelligenceHook({ hasher, counters: createVelocityCounters({ store: new MemoryCounterStore(), config: CAMPAIGN_CONFIG }), config: CAMPAIGN_CONFIG });
    const real = Object.keys(hook.status());
    expect(real.length).toBeGreaterThan(8);
    expect(real.filter(k => !(k in CAMPAIGNS_STATUS_KEYS))).toEqual([]);
  });
});
