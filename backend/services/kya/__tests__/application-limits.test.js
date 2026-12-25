// final review I2: anonymous applications are bounded: per address and hour (Redis, no memory fallback) and by the number of
// pending operators. Both are asked only for an application that is signed, new and well formed, before any row or KYB work;
// a retry is never refused, and counting never loads the database.
import { describe, it, expect, afterEach } from 'vitest';
import { testKey } from '../../../agents/core/agent-identity/__tests__/helpers.js';
import { isKnownCode, classOf } from '../../../agents/core/agent-identity/reason-codes.js';
import { CODE_TEXT } from '../../../../src/components/kya/kyaFormat.js';
import { loadIngressConfig, checkIngressConfig } from '../boot.js';
import { RESPONSE_ONLY_CODES } from '../ingress.js';
import { PendingCap } from '../pending-cap.js';
import { publicCode, KYA_CODES } from '../public-codes.js';
import { operatorIdFor } from '../ids.js';
import { startKyaWorld, APPLICATION } from './helpers/kya-world.js';

const REVIEWER = { reviewerId: 'rev-a' };
let w;
afterEach(async () => { await w?.close(); w = null; });
const pendingRows = () => w.stores.operators.listWhere('status', 'pending');
const request = (label, over = {}) => {
  const key = testKey(label);
  return ['POST', '/api/kya/agent/operators/apply', { key, opId: operatorIdFor(key.keyid), run: null, body: { ...APPLICATION, rootKey: key.publicJwk }, ...over }];
};
const apply = (label, over) => w.send(...request(label, over));
const outcome = (r) => [r.status, r.verdict, r.codes];
const PENDING = [200, 'verified', ['operator_pending']];
const EXISTS = [200, 'verified', ['operator_exists']];
const LIMITED = [429, 'unverified', ['application_rate_limited']];
const FULL = [503, 'unverified', ['applications_full']];
const DOWN = [403, 'unverified', ['dependency_unavailable']];
const tick = () => new Promise(r => setTimeout(r, 1));

describe('applications per address', () => {
  it('the shipped limit: 100 an hour; the rest is 429, leaves no row, no log entry and no event', async () => {
    const t = { now: Date.parse('2026-12-21T12:00:00.000Z') };
    w = await startKyaWorld({ slow: false, clock: () => t.now, limits: loadIngressConfig().rateLimits });
    const seen = [];
    for (let i = 0; i < 130; i++) seen.push(outcome(await apply(`flood-${i}`)));
    expect(seen.slice(0, 100).every(o => JSON.stringify(o) === JSON.stringify(PENDING))).toBe(true);
    expect(seen.slice(100)).toEqual(Array(30).fill(LIMITED));
    expect(await pendingRows()).toHaveLength(100);
    expect(await w.stores.keys.listWhere('status', 'pending')).toHaveLength(100);
    expect(w.db.tables.get('kya_requests').size).toBe(100);
    await tick();
    expect(w.produced).toHaveLength(200);
    const s = w.runtime.verifier.status();
    expect([s.rateLimited, s.codes.application_rate_limited]).toEqual([30, 30]);
    expect(outcome(await apply('flood-7'))).toEqual(EXISTS);   // a retry is not a new application
    t.now += 3600e3;
    expect(outcome(await apply('flood-100'))).toEqual(PENDING);
  });
  it('only a signed, new, well-formed application is charged', async () => {
    w = await startKyaWorld({ limits: { apply: { limit: 1, windowSec: 3600 } } });
    const forged = testKey('somebody-else');
    expect((await apply('charge-1', { key: { ...forged, keyid: testKey('charge-1').keyid } })).codes).toEqual(['signature_invalid']);
    expect((await apply('charge-1', { body: { rootKey: testKey('charge-1').publicJwk } })).codes).toEqual(['body_invalid']);
    const sent = w.sign(...request('charge-1'));
    expect(outcome(await w.resend(sent))).toEqual(PENDING);
    for (let i = 0; i < 3; i++) expect((await w.resend(sent)).codes).toEqual(['replay']);
    expect(outcome(await apply('charge-1'))).toEqual(EXISTS);
    expect([...w.redis.counters].filter(([k]) => k.includes(':apply:')).map(([, c]) => c.n)).toEqual([1]);
    expect(outcome(await apply('charge-2'))).toEqual(LIMITED);
  });
  it('without Redis no application is accepted and nothing is stored', async () => {
    w = await startKyaWorld();
    w.redis.available = false;
    expect(outcome(await apply('down-1'))).toEqual(DOWN);
    expect(await pendingRows()).toEqual([]);
    expect(w.db.tables.get('kya_keys')?.size ?? 0).toBe(0);
    w.redis.available = true;
    expect(outcome(await apply('down-1'))).toEqual(PENDING);
  });
});

describe('the cap on pending operators', () => {
  it('holds under parallel applications; a retry passes; a review frees a place', async () => {
    const t = { now: 0 };
    w = await startKyaWorld({ maxPendingOperators: 3, capNow: () => t.now });
    const labels = Array.from({ length: 10 }, (_, i) => `cap-${i}`);
    const res = await Promise.all(labels.map(l => apply(l).then(r => [l, outcome(r)])));
    const taken = res.filter(([, o]) => o[0] === 200).map(([l]) => l);
    expect(taken).toHaveLength(3);
    expect(res.filter(([, o]) => o[0] !== 200).map(([, o]) => o)).toEqual(Array(7).fill(FULL));
    expect(await pendingRows()).toHaveLength(3);
    expect(w.db.tables.get('kya_requests').size).toBe(3);   // a refusal is counted, not logged
    expect(w.runtime.verifier.status()).toMatchObject({ rateLimited: 0, codes: { applications_full: 7 } });
    expect(outcome(await apply(taken[0]))).toEqual(EXISTS);
    await w.registry.activateOperator({ operatorId: operatorIdFor(testKey(taken[0]).keyid), reasonCode: 'kyb_verified', reviewer: REVIEWER });
    expect(outcome(await apply('cap-later'))).toEqual(FULL);   // the count is up to 10 s old
    t.now += 10000;
    expect(outcome(await apply('cap-later'))).toEqual(PENDING);
    expect(outcome(await apply('cap-last'))).toEqual(FULL);
  });
  it('an application that stopped half way is completed although both limits are used up', async () => {
    w = await startKyaWorld({ maxPendingOperators: 1, limits: { apply: { limit: 1, windowSec: 3600 } } });
    const insert = w.db.insert;
    w.db.insert = async (table, ...a) => { if (table === 'kya_operators') throw Object.assign(new Error('db_down'), { code: 'db_down' }); return insert(table, ...a); };
    expect(outcome(await apply('half-1'))).toEqual(DOWN);
    w.db.insert = insert;
    expect(outcome(await apply('half-1'))).toEqual(PENDING);
    expect(outcome(await apply('half-2'))).toEqual(LIMITED);
  });
});

describe('PendingCap reads', () => {
  /** A database count that the test settles; `reads` is how often it was asked. */
  function counting(answer) {
    const s = { reads: 0, limits: [] };
    s.operators = { countUpTo: (_f, _v, max, { watch }) => { s.reads++; s.limits.push(max); const p = Promise.resolve().then(answer); watch(p); return p; } };
    return s;
  }
  it('1,000 parallel applications share one bounded read, and 10,000 over the cap cause none', async () => {
    const t = { now: 0 };
    const stores = counting(() => 1990);
    const cap = new PendingCap({ stores, max: 2000, now: () => t.now });
    const got = await Promise.all(Array.from({ length: 1000 }, () => cap.reserve()));
    expect(got.filter(Boolean)).toHaveLength(10);
    for (let i = 0; i < 10000; i++) expect(await cap.reserve()).toBeNull();
    expect([stores.reads, stores.limits]).toEqual([1, [2000]]);
  });
  it('places taken while a count runs are not lost, whether or not their row was in it', async () => {
    const t = { now: 0 }; let settle; let next = () => 0;
    const cap = new PendingCap({ stores: counting(() => next()), max: 3, now: () => t.now });
    const release = await cap.reserve();          // in flight, its row not written yet
    t.now = 10000;
    next = () => new Promise(r => { settle = r; });
    const waiting = cap.reserve();
    await tick();
    settle(0);                                    // the count did not see it
    expect(await waiting).toBeTypeOf('function');
    release();
    expect(await cap.reserve()).toBeTypeOf('function');
    expect(await cap.reserve()).toBeNull();
  });
  it('a failing or hanging count refuses, and is not repeated for 10 s nor while it still runs', async () => {
    const t = { now: 0 }; let answer = () => { throw Object.assign(new Error('x'), { code: 'db_down' }); };
    const stores = counting(() => answer());
    const cap = new PendingCap({ stores, max: 3, now: () => t.now });
    for (let i = 0; i < 50; i++) await expect(cap.reserve()).rejects.toMatchObject({ code: i === 0 ? 'db_down' : 'pending_count_unavailable' });
    expect(stores.reads).toBe(1);
    t.now = 10000;
    let settle; answer = () => new Promise(r => { settle = r; });
    // the wait ends before the read does, as the store's timeout does it
    const count = stores.operators.countUpTo;
    stores.operators.countUpTo = (...a) => { count(...a); return Promise.reject(Object.assign(new Error('t'), { code: 'kya_store_timeout' })); };
    await expect(cap.reserve()).rejects.toMatchObject({ code: 'kya_store_timeout' });
    t.now = 60000;
    await expect(cap.reserve()).rejects.toMatchObject({ code: 'pending_count_unavailable' });
    expect(stores.reads).toBe(2);
    settle(0); await tick();
    stores.operators.countUpTo = count; answer = () => 0;
    expect(await cap.reserve()).toBeTypeOf('function');
  });
  it('an unusable cap is refused', () => {
    for (const max of [undefined, 0, -1, 1.5, '5', NaN, Infinity]) expect(() => new PendingCap({ stores: {}, max }), String(max)).toThrow('pending_cap_invalid');
  });
});

describe('configuration and codes', () => {
  it('both limits are shipped and validated like the others', () => {
    const good = loadIngressConfig();
    expect([good.rateLimits.apply, good.maxPendingOperators]).toEqual([{ limit: 100, windowSec: 3600 }, 2000]);
    for (const apply of [undefined, {}, { limit: 0, windowSec: 3600 }, { limit: 100 }, { limit: '100', windowSec: 3600 }]) expect(() => checkIngressConfig({ ...good, rateLimits: { ...good.rateLimits, apply } })).toThrow('ingress_config_invalid');
    for (const maxPendingOperators of [undefined, 0, -1, 1.5, '2000', null]) expect(() => checkIngressConfig({ ...good, maxPendingOperators })).toThrow('ingress_config_invalid');
  });
  it('the two codes are known, public, never logged, and have a sentence in the UI', () => {
    for (const code of ['application_rate_limited', 'applications_full']) {
      expect([isKnownCode(code), classOf(code), publicCode(code)], code).toEqual([true, 'unverified', code]);
      expect(KYA_CODES).toContain(code);
      expect(RESPONSE_ONLY_CODES).toContain(code);
      expect(CODE_TEXT[code]).toMatch(/application/);
    }
  });
});
