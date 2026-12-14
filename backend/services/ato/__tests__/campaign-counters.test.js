// Plan ATO-4 rulings 13-14, 23: the Redis store's commands (prefix, TTL, cap) and failure codes; the config's guards; the
// secret resolution (explicit, derived, missing; never the raw admin token); the ingestion hook (keys, observe, fail-soft).
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { RedisCounterStore } from '../campaigns/redis-counter-store.js';
import { CAMPAIGN_CONFIG, validateCampaignConfig } from '../campaigns/config.js';
import { resolveInfraSecret } from '../campaigns/hash-key.js';
import { createInfraHasher, INFRA_KEY_RE, infraSecretBytes, INFRA_SECRET_MIN_BYTES } from '../../../agents/core/account-security/infra-hash.js';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { IdentityStore } from '../identity-store.js';
import { IpReputationStore } from '../../../agents/core/account-security/ip-reputation.js';
import { createAtoIngestion, CAMPAIGN_OBSERVE_MAX_MS } from '../ingestion.js';

describe('RedisCounterStore', () => {
  const fakeRedis = () => {
    const cmds = [];
    const chain = { zadd: (...a) => { cmds.push(['zadd', ...a]); return chain; }, zremrangebyrank: (...a) => { cmds.push(['zremrangebyrank', ...a]); return chain; }, expire: (...a) => { cmds.push(['expire', ...a]); return chain; }, zcount: (...a) => { cmds.push(['zcount', ...a]); return chain; }, exec: async () => [[null, 1], [null, 0], [null, 1], [null, 2]] };
    return { cmds, client: { pipeline: () => chain, zcount: vi.fn(async () => 4) } };
  };
  it('adds the member with the event time, caps, sets the TTL and counts inside the window', async () => {
    const r = fakeRedis();
    const s = new RedisCounterStore({ getRedis: () => r.client, isAvailable: () => true });
    expect(await s.addAndCount('ip:ip:0123456789abcdef01234567', 'account:aaaaaaaaaaaaaaaaaaaaaaaa', 5000, { windowMs: 3600000, ttlSec: 7200, cap: 500 })).toBe(2);
    expect(r.cmds).toEqual([
      ['zadd', 'ato:infra:v1:ip:ip:0123456789abcdef01234567', 'GT', 5000, 'account:aaaaaaaaaaaaaaaaaaaaaaaa'],
      ['zremrangebyrank', 'ato:infra:v1:ip:ip:0123456789abcdef01234567', 0, -501],
      ['expire', 'ato:infra:v1:ip:ip:0123456789abcdef01234567', 7200],
      ['zcount', 'ato:infra:v1:ip:ip:0123456789abcdef01234567', 5000 - 3600000, '+inf']
    ]);
    expect(await s.count('bank:bank:0123456789abcdef01234567', 1)).toBe(4);
  });
  it('fails fast with codes: no client / not ready -> redis_unavailable; a command error -> redis_error', async () => {
    await expect(new RedisCounterStore({ getRedis: () => null, isAvailable: () => false }).count('k', 0)).rejects.toMatchObject({ code: 'redis_unavailable' });
    const bad = { pipeline: () => ({ zadd() { return this; }, zremrangebyrank() { return this; }, expire() { return this; }, zcount() { return this; }, exec: async () => [[new Error('OOM secret'), null], [null, 0], [null, 1], [null, 0]] }) };
    await expect(new RedisCounterStore({ getRedis: () => bad, isAvailable: () => true }).addAndCount('k', 'm', 1, { windowMs: 1, ttlSec: 1, cap: 1 })).rejects.toMatchObject({ code: 'redis_error' });
  });
});

describe('campaign config', () => {
  it('is versioned, frozen and refuses a boost that could create high or use a report-only kind', () => {
    expect(CAMPAIGN_CONFIG.version).toBe('ato-campaign-v1');
    expect(Object.isFrozen(CAMPAIGN_CONFIG.boost)).toBe(true);
    expect(() => validateCampaignConfig({ ...CAMPAIGN_CONFIG, boost: { ...CAMPAIGN_CONFIG.boost, capBand: 'high' } })).toThrow(/capBand/);
    expect(() => validateCampaignConfig({ ...CAMPAIGN_CONFIG, boost: { ...CAMPAIGN_CONFIG.boost, kinds: ['asn'] } })).toThrow(/kinds/);
    expect(() => validateCampaignConfig({ ...CAMPAIGN_CONFIG, seeds: { ...CAMPAIGN_CONFIG.seeds, device: { ...CAMPAIGN_CONFIG.seeds.device, minAccounts: 1 } } })).toThrow(/minAccounts/);
  });
  it('Task 9 carry: the counter timeout never exceeds the ingestion observe cap (150 ms); the in-flight cap is bounded', () => {
    expect(CAMPAIGN_CONFIG.counters.timeoutMs).toBeLessThanOrEqual(CAMPAIGN_OBSERVE_MAX_MS);
    expect(() => validateCampaignConfig({ ...CAMPAIGN_CONFIG, counters: { ...CAMPAIGN_CONFIG.counters, timeoutMs: 151 } })).toThrow(/counters/);
    expect(validateCampaignConfig({ ...CAMPAIGN_CONFIG, counters: { ...CAMPAIGN_CONFIG.counters, timeoutMs: 150 } })).toBeTruthy();
    expect(() => validateCampaignConfig({ ...CAMPAIGN_CONFIG, counters: { ...CAMPAIGN_CONFIG.counters, maxInFlight: 0 } })).toThrow(/counters/);
    expect(() => validateCampaignConfig({ ...CAMPAIGN_CONFIG, counters: { ...CAMPAIGN_CONFIG.counters, maxInFlight: 100000 } })).toThrow(/counters/);
  });
  it('the edge kinds and network types are defined once (campaigns/kinds.js) and re-exported by config.js', async () => {
    const kinds = await import('../campaigns/kinds.js');
    const config = await import('../campaigns/config.js');
    expect(config.EDGES).toBe(kinds.EDGES);
    expect(config.NETWORK_KINDS).toBe(kinds.NETWORK_KINDS);
    expect([...kinds.EDGES].sort()).toEqual(['bank', 'fail', 'login', 'payout']);
    expect(kinds.NETWORK_KINDS).toEqual(['residential', 'mobile', 'hosting', 'vpn', 'tor']);
  });
});

describe('resolveInfraSecret', () => {
  it('requires an explicit ATO_INFRA_HASH_KEY (>= 32 chars); there is NO derivation from the admin token (amendment C-F-S1)', () => {
    const key = 'x'.repeat(40);
    const ok = resolveInfraSecret({ ATO_INFRA_HASH_KEY: key, SAFETY_ADMIN_TOKEN: 'tok' });
    expect(ok.source).toBe('explicit');
    expect(ok.secret.equals(Buffer.from(key, 'utf8'))).toBe(true);
    expect(ok.reason).toBeNull();
    // the admin token alone never yields a key, however long it is
    expect(resolveInfraSecret({ SAFETY_ADMIN_TOKEN: 'a'.repeat(64) })).toEqual({ secret: null, source: 'missing', reason: 'infra_key_missing' });
    expect(resolveInfraSecret({})).toEqual({ secret: null, source: 'missing', reason: 'infra_key_missing' });
    expect(resolveInfraSecret({ ATO_INFRA_HASH_KEY: '' })).toEqual({ secret: null, source: 'missing', reason: 'infra_key_missing' });
    expect(resolveInfraSecret({ ATO_INFRA_HASH_KEY: 'short', SAFETY_ADMIN_TOKEN: 'a'.repeat(64) })).toEqual({ secret: null, source: 'invalid', reason: 'infra_key_missing' });
  });
  it('final fix minor 1: one length rule (trimmed >= 32 UTF-8 bytes) shared with createInfraHasher', () => {
    const padded = ' '.repeat(10) + 'a'.repeat(22);                       // 32 chars, 22 bytes once trimmed
    expect(resolveInfraSecret({ ATO_INFRA_HASH_KEY: padded })).toEqual({ secret: null, source: 'invalid', reason: 'infra_key_missing' });
    expect(() => createInfraHasher(padded)).toThrow(/infra_secret_short/);
    const multibyte = '\u00e9'.repeat(16);                                 // 16 chars, 32 bytes
    const ok = resolveInfraSecret({ ATO_INFRA_HASH_KEY: multibyte });
    expect(ok.source).toBe('explicit');
    expect(() => createInfraHasher(ok.secret)).not.toThrow();
    expect(infraSecretBytes(padded)).toBe(22);
    expect(infraSecretBytes(Buffer.alloc(40))).toBe(40);
    expect(INFRA_SECRET_MIN_BYTES).toBe(32);
  });
  it('exposes a key id that is not the key and is stable; the key never appears in an error', () => {
    const key = 'k'.repeat(32);
    const { secret } = resolveInfraSecret({ ATO_INFRA_HASH_KEY: key });
    const id = createInfraHasher(secret).keyId;
    expect(id).toMatch(/^[0-9a-f]{8}$/);
    expect(createInfraHasher(Buffer.from(key)).keyId).toBe(id);
    expect(key).not.toContain(id);
  });
});

describe('ingestion campaign hook', () => {
  const h = createInfraHasher('k'.repeat(32));
  let db, prevention;
  const identity = { sellerId: 'SLR-T1', country: 'NL', email: 'slr-t1@example.test', phone: '+1-555-0101', mfa: { enabled: false, method: null, enrolledAt: null }, bank: { token: 'btok_initial_0001', last4: '1111' }, passwordChangedAt: '2026-10-01T00:00:00.000Z', state: 'ACTIVE', lockReason: null, watchUntil: null, runId: 'R1', simulated: true, createdAt: '2026-11-26T00:00:00.000Z' };
  const raw = (n, over = {}) => ({ schemaVersion: 1, eventId: `AEV-C-${n}`, type: 'LOGIN_SUCCESS', sellerId: 'SLR-T1', sessionId: 'SES-C-1', deviceFingerprint: 'fp:dev-raw', ip: '198.19.0.7', geo: { city: 'Amsterdam', country: 'NL' }, outcome: 'success', ts: '2026-12-10T10:00:00.000Z', simulated: true, runId: 'R1', ...over });
  beforeEach(async () => {
    db = fakeQueryDb({ appendOnly: [{ table: 'account_change_journal', allowDelete: (d) => d.simulated === true }] });
    await new IdentityStore({ getDb: () => db }).provision({ ...identity });
    await new IpReputationStore({ getDb: () => db }).save({ ip: '198.19.0.7', asn: 'AS64503', networkType: 'hosting', abuseScore: 70, source: 'simulated', runIds: ['R1'], runId: 'R1', simulated: true });
    prevention = { handle: vi.fn(async () => null) };
  });
  const ingestion = (observe) => {
    const ing = createAtoIngestion({ getDb: () => db, log: () => {} });
    ing.setPrevention(prevention);
    ing.setCampaigns({ hasher: h, observe });
    return ing;
  };
  it('stores keyed deviceKey / bankKey (never the fingerprint or token) and hands the hits to prevention', async () => {
    const observe = vi.fn(async () => ({ hits: ['device'], status: 'ok', reason: null }));
    const ing = ingestion(observe);
    await ing.ingest(raw(1));
    await ing.ingest(raw(2, { type: 'PAYOUT_REQUESTED', amount: 300, ts: '2026-12-10T10:05:00.000Z' }));
    const rows = [...db.tables.get('auth_events').values()].map(r => r.data);
    expect(rows[0].deviceKey).toBe(h.key('device', 'fp:dev-raw'));
    expect(rows[1].bankKey).toBe(h.key('bank', 'btok_initial_0001'));
    for (const r of rows) expect(JSON.stringify(r)).not.toMatch(/fp:dev-raw|btok_initial/);
    expect(prevention.handle.mock.calls[0][1]).toMatchObject({ campaign: { hits: ['device'], status: 'ok' } });
    expect(observe.mock.calls[0][0].deviceKey).toMatch(INFRA_KEY_RE);
    expect(ing.status()).toMatchObject({ campaignObserved: 2, campaignHits: 2, campaignUnavailable: 0 });
  });
  it('a throwing or hung observe never fails or stalls the ingest; prevention still runs with no hits', async () => {
    const ing = ingestion(async () => { throw new Error('boom'); });
    expect((await ing.ingest(raw(3))).status).toBe('ingested');
    expect(prevention.handle.mock.calls.at(-1)[1].campaign).toMatchObject({ hits: [], status: 'unavailable' });
    const t0 = Date.now();
    const slow = ingestion(() => new Promise(() => {}));
    expect((await slow.ingest(raw(4))).status).toBe('ingested');
    expect(Date.now() - t0).toBeLessThan(1000);
  });
  it('without a service: no keys stored and the prevention call keeps its ATO-3 shape', async () => {
    const ing = createAtoIngestion({ getDb: () => db, log: () => {} });
    ing.setPrevention(prevention);
    await ing.ingest(raw(5));
    const row = db.tables.get('auth_events').get('AEV-C-5').data;
    expect(row.deviceKey).toBeUndefined();
    expect(Object.keys(prevention.handle.mock.calls[0][1]).sort()).toEqual(['raw', 'watchUntil']);
  });
});
