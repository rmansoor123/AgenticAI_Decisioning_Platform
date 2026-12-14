// Plan ATO-4 rulings 13-14: distinct accounts per keyed infrastructure value over a window; hot when the seed rule is met;
// hashed members only; failure-soft (a broken or slow store never throws and never blocks); ASN is reported, never a hit.
import { describe, it, expect, vi } from 'vitest';
import { InfraCounters } from '../infra-counters.js';
import { createInfraHasher, INFRA_KEY_RE } from '../infra-hash.js';
import { MemoryCounterStore } from '../../../../evaluation/shared/memory-counter-store.js';
import { CAMPAIGN_CONFIG } from '../../../../services/ato/campaigns/config.js';

const h = createInfraHasher('k'.repeat(32));
const T0 = Date.parse('2026-12-12T10:00:00.000Z');
const at = (min) => new Date(T0 + min * 60000).toISOString();
const ev = (over) => ({ eventId: `E${Math.random()}`, accountId: 'A1', type: 'LOGIN_FAILED', ip: '203.0.113.9', asn: 'AS1', networkType: 'vpn', deviceKey: null, bankKey: null, ts: at(0), ...over });
const make = (store = new MemoryCounterStore(), over = {}) => new InfraCounters({ store, hasher: h, config: CAMPAIGN_CONFIG, ...over });

describe('InfraCounters', () => {
  it('ip: 3 accounts failing from one vpn/hosting/tor IP within 1 h make it hot; a later success from it is a hit', async () => {
    const c = make();
    expect((await c.observe(ev({ accountId: 'A1', ts: at(0) }))).hits).toEqual([]);
    expect((await c.observe(ev({ accountId: 'A2', ts: at(5) }))).hits).toEqual([]);
    expect(await c.observe(ev({ accountId: 'A3', ts: at(10) }))).toMatchObject({ hits: ['ip'], counts: { ip: 3 }, status: 'ok' });
    expect((await c.observe(ev({ accountId: 'A4', type: 'LOGIN_SUCCESS', ts: at(12) }))).hits).toEqual(['ip']);
  });
  it('ip: residential failures never count; failures 2 h apart do not accumulate', async () => {
    const c = make();
    for (const [i, m] of [[1, 0], [2, 1], [3, 2]]) expect((await c.observe(ev({ accountId: `A${i}`, networkType: 'residential', ts: at(m) }))).hits).toEqual([]);
    const d = make();
    for (const [i, m] of [[1, 0], [2, 120], [3, 240]]) expect((await d.observe(ev({ accountId: `A${i}`, ts: at(m) }))).hits).toEqual([]);
  });
  it('device: a second account on one device key is a hit; bank: a second account changing to or paying out to one account', async () => {
    const c = make();
    const dk = h.key('device', 'fp:shared');
    expect((await c.observe(ev({ accountId: 'A1', type: 'LOGIN_SUCCESS', networkType: 'residential', deviceKey: dk }))).hits).toEqual([]);
    expect((await c.observe(ev({ accountId: 'A2', type: 'LOGIN_SUCCESS', networkType: 'residential', deviceKey: dk, ts: at(12) }))).hits).toEqual(['device']);
    const bk = h.key('bank', 'btok_mule');
    expect((await c.observe(ev({ accountId: 'B1', type: 'BANK_CHANGED', networkType: 'residential', bankKey: bk }))).hits).toEqual([]);
    expect((await c.observe(ev({ accountId: 'B2', type: 'PAYOUT_REQUESTED', networkType: 'residential', bankKey: bk, ts: at(30) }))).hits).toEqual(['bank']);
  });
  it('a blocked bank change (account recovering) does not contribute', async () => {
    const c = make();
    const bk = h.key('bank', 'btok_x');
    await c.observe(ev({ accountId: 'B1', type: 'BANK_CHANGED', bankKey: bk, blocked: 'account_recovering' }));
    expect((await c.observe(ev({ accountId: 'B2', type: 'BANK_CHANGED', bankKey: bk }))).hits).toEqual([]);
  });
  it('asn is counted and reported, never a hit', async () => {
    const c = make();
    let r;
    for (let i = 0; i < 9; i++) r = await c.observe(ev({ accountId: `A${i}`, ip: `203.0.113.${i + 1}`, ts: at(i) }));
    expect(r.counts.asn).toBe(9);
    expect(r.hits).not.toContain('asn');
  });
  it('the store only ever sees keyed hashes (no raw IP, account id or token)', async () => {
    const seen = [];
    const spy = { addAndCount: vi.fn(async (k, m) => { seen.push(k, m); return 1; }), count: vi.fn(async (k) => { seen.push(k); return 0; }) };
    await make(spy).observe(ev({ accountId: 'SELLER-RAW-1', type: 'PAYOUT_REQUESTED', bankKey: h.key('bank', 'btok_secret') }));
    expect(seen.length).toBeGreaterThan(0);
    for (const s of seen) {
      expect(String(s)).not.toMatch(/203\.0\.113|SELLER-RAW|btok_/);
      expect(String(s).split(':').slice(-2).join(':')).toMatch(INFRA_KEY_RE);
    }
  });
  it('failure-soft: a throwing store -> unavailable with a code; a hung store -> timeout within the bound', async () => {
    const broken = { addAndCount: async () => { throw Object.assign(new Error('READONLY secret'), { code: 'redis_error' }); }, count: async () => 0 };
    expect(await make(broken).observe(ev({}))).toEqual({ hits: [], counts: {}, status: 'unavailable', reason: 'redis_error' });
    const hung = { addAndCount: () => new Promise(() => {}), count: () => new Promise(() => {}) };
    const t0 = Date.now();
    const c = make(hung, { timeoutMs: 30 });
    expect(await c.observe(ev({}))).toMatchObject({ status: 'unavailable', reason: 'timeout' });
    expect(Date.now() - t0).toBeLessThan(500);
    expect(c.status()).toMatchObject({ countersUnavailable: 1, countersTimeouts: 1 });
  });
  it('an out-of-order older event never lowers a member score (ZADD GT parity), so the count does not drop', async () => {
    const c = make();
    await c.observe(ev({ accountId: 'A1', ts: at(100) }));
    await c.observe(ev({ accountId: 'A2', ts: at(101) }));
    await c.observe(ev({ accountId: 'A1', ts: at(0) }));   // older redelivery for A1
    expect((await c.observe(ev({ accountId: 'A3', ts: at(102) }))).counts.ip).toBe(3);
  });
  it('in-flight cap: while maxInFlight observes are pending (e.g. hung past their timeout) a new one answers overloaded without touching the store', async () => {
    let calls = 0;
    const release = [];
    const hung = { addAndCount: () => { calls++; return new Promise(r => release.push(() => r(1))); }, count: () => { calls++; return new Promise(r => release.push(() => r(0))); } };
    const c = make(hung, { timeoutMs: 10, maxInFlight: 2 });
    expect(await c.observe(ev({}))).toMatchObject({ reason: 'timeout' });
    expect(await c.observe(ev({}))).toMatchObject({ reason: 'timeout' });
    const before = calls;
    expect(await c.observe(ev({}))).toEqual({ hits: [], counts: {}, status: 'unavailable', reason: 'overloaded' });
    expect(calls).toBe(before);
    expect(c.status()).toMatchObject({ countersOverloaded: 1, countersInFlight: 2 });
    release.forEach(f => f());
    await new Promise(r => setTimeout(r, 5));
    expect(c.status().countersInFlight).toBe(0);
    expect((await c.observe(ev({}))).reason).not.toBe('overloaded');
  });
  it('the default in-flight cap comes from the config (counters.maxInFlight)', () => {
    expect(make().maxInFlight).toBe(CAMPAIGN_CONFIG.counters.maxInFlight);
    expect(CAMPAIGN_CONFIG.counters.maxInFlight).toBeGreaterThan(0);
  });
});
