// plan K1 Task 8 (R4): the Redis nonce store (SET NX PX, TTL = window, unavailable never "claimed") and the rate limiter
// (Redis INCR + PEXPIRE, in-memory fallback, keyed hashes only) against a fake ioredis client.
import { describe, it, expect } from 'vitest';
import { RedisNonceStore, NONCE_PREFIX } from '../nonce-store.js';
import { RateLimiter, RATE_PREFIX } from '../rate-limit.js';
import { MemoryNonceStore } from '../../../evaluation/kya/memory-nonce-store.js';
import { NONCE_TTL_MS } from '../../../agents/core/agent-identity/signature-base.js';

function fakeRedis({ fail = false, hang = false } = {}) {
  const kv = new Map(); const calls = [];
  return {
    kv, calls,
    set: async (k, v, px, ttl, nx) => { calls.push(['set', k, px, ttl, nx]); if (hang) return new Promise(() => {}); if (fail) throw Object.assign(new Error('boom'), { code: 'ECONNRESET' }); if (kv.has(k)) return null; kv.set(k, v); return 'OK'; },
    multi() { const ops = []; const m = { incr: (k) => { ops.push(['incr', k]); return m; }, pexpire: (k, ms) => { ops.push(['pexpire', k, ms]); return m; }, exec: async () => { calls.push(['multi', ...ops]); if (fail) throw new Error('boom'); const k = ops[0][1]; kv.set(k, (kv.get(k) || 0) + 1); return [[null, kv.get(k)], [null, 1]]; } }; return m; }
  };
}

describe('RedisNonceStore', () => {
  it('first sight claims with SET NX PX <window>; a second sight is a replay; keys hold the hash only', async () => {
    const r = fakeRedis();
    const s = new RedisNonceStore({ getRedis: () => r, isAvailable: () => true });
    expect(await s.claim('knc_' + 'a'.repeat(32), NONCE_TTL_MS)).toBe('claimed');
    expect(await s.claim('knc_' + 'a'.repeat(32), NONCE_TTL_MS)).toBe('seen');
    expect(r.calls[0]).toEqual(['set', `${NONCE_PREFIX}:knc_${'a'.repeat(32)}`, 'PX', 70000, 'NX']);
  });
  it('not configured, not ready, an error or a hang are "unavailable" (the verifier answers unverified)', async () => {
    expect(await new RedisNonceStore({ getRedis: () => null, isAvailable: () => true }).claim('x', 1)).toBe('unavailable');
    expect(await new RedisNonceStore({ getRedis: () => fakeRedis(), isAvailable: () => false }).claim('x', 1)).toBe('unavailable');
    const e = new RedisNonceStore({ getRedis: () => fakeRedis({ fail: true }), isAvailable: () => true });
    expect(await e.claim('x', 1)).toBe('unavailable');
    expect(e.status().lastFailureCode).toBe('ECONNRESET');
    const h = new RedisNonceStore({ getRedis: () => fakeRedis({ hang: true }), isAvailable: () => true, timeoutMs: 5 });
    expect(await h.claim('x', 1)).toBe('unavailable');
    expect(h.status().lastFailureCode).toBe('redis_timeout');
  });
});

describe('RedisNonceStore fails closed', () => {
  const store = (client, over = {}) => new RedisNonceStore({ getRedis: () => client, isAvailable: () => true, ...over });
  it('any reply but OK or null is "unavailable"', async () => {
    for (const reply of [undefined, '', 'QUEUED', 1, true, {}]) expect(await store({ set: async () => reply }).claim('x', 1), String(reply)).toBe('unavailable');
  });
  it('a hash or TTL that could not protect anything never reaches Redis', async () => {
    const r = fakeRedis();
    for (const [hash, ttl] of [[null, 1], [undefined, 1], ['', 1], [7, 1], ['x', NaN], ['x', 0], ['x', -1], ['x', 1.5], ['x', undefined], ['x', '70000']]) {
      expect(await store(r).claim(hash, ttl)).toBe('unavailable');
      expect(await new MemoryNonceStore().claim(hash, ttl)).toBe('unavailable');
    }
    expect(r.calls).toEqual([]);
  });
  it('a lookup or client that throws is "unavailable", with a code and no message', async () => {
    const thrower = () => { throw new Error('redis://user:pw@host'); };
    for (const s of [store(null, { isAvailable: thrower }), store(null, { getRedis: thrower }), store({ set: thrower }), store({})]) {
      expect(await s.claim('x', 1)).toBe('unavailable');
      expect(JSON.stringify(s.stats)).not.toContain('pw@');
    }
    expect(store(null, { isAvailable: thrower }).status().available).toBe(false);
  });
});

describe('RateLimiter', () => {
  const limits = { key: { limit: 3, windowSec: 10 }, ip: { limit: 2, windowSec: 10 }, apply: { limit: 2, windowSec: 3600 } };
  it('Redis fixed window per kind and hash', async () => {
    const r = fakeRedis();
    const t = { now: Date.parse('2026-12-21T12:00:00.000Z') };
    const l = new RateLimiter({ getRedis: () => r, isAvailable: () => true, limits, clock: () => t.now });
    const res = [];
    for (let i = 0; i < 4; i++) res.push((await l.hit('key', 'kkh_x')).allowed);
    expect(res).toEqual([true, true, true, false]);
    expect([...r.kv.keys()][0]).toMatch(new RegExp(`^${RATE_PREFIX}:key:kkh_x:\\d+$`));
    t.now += 10000;
    expect((await l.hit('key', 'kkh_x')).allowed).toBe(true);
    expect(l.status()).toMatchObject({ redis: 5, memory: 0, limited: 1 });
  });
  it('falls back to memory (bounded) when Redis is absent or failing', async () => {
    const l = new RateLimiter({ getRedis: () => fakeRedis({ fail: true }), isAvailable: () => true, limits, maxMemoryKeys: 2 });
    expect((await l.hit('ip', 'a')).backend).toBe('memory');
    await l.hit('ip', 'a');
    expect((await l.hit('ip', 'a')).allowed).toBe(false);
    await l.hit('ip', 'b'); await l.hit('ip', 'c');
    expect(l.status().memoryKeys).toBeLessThanOrEqual(2);
    expect(l.status().redisFailures).toBeGreaterThan(0);
  });
  it('refuses a malformed limits config', () => {
    expect(() => new RateLimiter({ limits: { key: { limit: 0, windowSec: 10 } } })).toThrow(/rate_limits_invalid/);
  });
  it('refuses limits that would never limit', () => {
    for (const over of [{ limits: undefined }, { limits: { key: limits.key } }, { limits: { key: limits.key, ip: limits.ip } }, { limits: { ...limits, ip: { limit: '5', windowSec: 10 } } }, { limits: { ...limits, ip: { limit: 5, windowSec: NaN } } }, { limits, maxMemoryKeys: 0 }, { limits, maxMemoryKeys: NaN }]) {
      expect(() => new RateLimiter(over)).toThrow(/rate_limits_invalid/);
    }
  });
  it('a Redis reply without a count falls back to memory instead of letting everything through', async () => {
    for (const reply of [null, [], [[null, 'x']], [[null, null], [null, 1]], [[null, 0], [null, 1]], [[new Error('WRONGTYPE'), null], [null, 1]], [[null, 1], [new Error('x'), null]]]) {
      const m = { incr: () => m, pexpire: () => m, exec: async () => reply };
      const l = new RateLimiter({ getRedis: () => ({ multi: () => m }), isAvailable: () => true, limits });
      const seen = [];
      for (let i = 0; i < 3; i++) seen.push(await l.hit('ip', 'a'));
      expect(seen.map(r => r.allowed)).toEqual([true, true, false]);
      expect(seen[0].backend).toBe('memory');
    }
    const down = new RateLimiter({ getRedis: () => { throw new Error('x'); }, isAvailable: () => true, limits });
    expect(await down.hit('ip', 'a')).toEqual({ allowed: true, backend: 'memory' });
  });
  it('applications are counted in Redis or not at all: no memory allowance, also after an error or a reply without a count', async () => {
    const m = { incr: () => m, pexpire: () => m, exec: async () => [[null, 'x']] };
    for (const [client, available] of [[null, true], [fakeRedis(), false], [fakeRedis({ fail: true }), true], [{ multi: () => m }, true]]) {
      const l = new RateLimiter({ getRedis: () => client, isAvailable: () => available, limits });
      await expect(l.hit('apply', 'kip_x')).rejects.toMatchObject({ code: 'redis_unavailable' });
      expect(l.status()).toMatchObject({ memory: 0, memoryKeys: 0 });
    }
    const l = new RateLimiter({ getRedis: ((r) => () => r)(fakeRedis()), isAvailable: () => true, limits });
    expect([await l.hit('apply', 'a'), await l.hit('apply', 'a'), await l.hit('apply', 'a')].map(r => r.allowed)).toEqual([true, true, false]);
  });
  it('memory keeps one map per kind: many key hashes never push out an IP bucket', async () => {
    const l = new RateLimiter({ limits, maxMemoryKeys: 2 });
    await l.hit('ip', 'a'); await l.hit('ip', 'a');
    for (const h of ['k1', 'k2', 'k3', 'k4']) await l.hit('key', h);
    expect((await l.hit('ip', 'a')).allowed).toBe(false);
  });
  it('memory purges when the window changes, and a full map does not evict for a hash it already holds', async () => {
    const t = { now: Date.parse('2026-12-21T12:00:00.000Z') };
    const l = new RateLimiter({ limits, maxMemoryKeys: 2, clock: () => t.now });
    await l.hit('ip', 'a'); await l.hit('ip', 'b');
    await l.hit('ip', 'b');
    await l.hit('ip', 'a');
    expect((await l.hit('ip', 'a')).allowed).toBe(false);
    expect((await l.hit('ip', 'b')).allowed).toBe(false);
    t.now += 10000;
    expect((await l.hit('ip', 'a')).allowed).toBe(true);
    expect(l.status().memoryKeys).toBe(1);
  });
  it('an unknown kind, a missing hash or an unreadable clock throws, never counts', async () => {
    const l = new RateLimiter({ limits });
    for (const [kind, hash] of [['constructor', 'a'], ['other', 'a'], ['ip', null], ['ip', ''], ['key', undefined]]) await expect(l.hit(kind, hash)).rejects.toThrow(/rate_hit_invalid/);
    await expect(new RateLimiter({ limits, clock: () => NaN }).hit('ip', 'a')).rejects.toThrow(/rate_hit_invalid/);
  });
});

describe('claim and count in one step', () => {
  // What the script does, on a map: the real script runs in the integration suite.
  const scripted = () => {
    const nonces = new Set(); const counts = new Map(); const calls = [];
    return { calls, counts, eval: async (script, n, nonceKey, rateKey, ttl, windowMs) => {
      calls.push([n, nonceKey, rateKey, ttl, windowMs]);
      if (nonces.has(nonceKey)) return 0;
      nonces.add(nonceKey); counts.set(rateKey, (counts.get(rateKey) ?? 0) + 1); return counts.get(rateKey);
    } };
  };
  const limits = { key: { limit: 2, windowSec: 10 }, ip: { limit: 5, windowSec: 10 }, apply: { limit: 5, windowSec: 10 } };
  const on = (client) => ({ store: new RedisNonceStore({ getRedis: () => client, isAvailable: () => true, log: () => {} }), limiter: new RateLimiter({ getRedis: () => client, isAvailable: () => true, limits, clock: () => 20000 }) });

  it('counts a new nonce, never a copy, and refuses over the limit', async () => {
    const client = scripted(); const { store, limiter } = on(client);
    const go = async (hash) => { const c = limiter.counterFor('key', 'kkh_x'); const claim = await store.claim(hash, 70000, c); return [claim, c.count === undefined ? null : limiter.countedHit(c).allowed]; };
    expect(await go('n1')).toEqual(['claimed', true]);
    for (let i = 0; i < 5; i++) expect(await go('n1')).toEqual(['seen', null]);
    expect(await go('n2')).toEqual(['claimed', true]);
    expect(await go('n3')).toEqual(['claimed', false]);
    expect(client.calls[0]).toEqual([2, 'kya:nonce:v1:n1', 'kya:rl:v1:key:kkh_x:2', 70000, 20000]);
    expect(limiter.status()).toMatchObject({ redis: 3, limited: 1 });
  });
  it('an unexpected reply, an error or a hanging script is unavailable, never claimed', async () => {
    for (const reply of [null, undefined, 'OK', '1', -1, 1.5, true, {}]) {
      const { store, limiter } = on({ eval: async () => reply }); const c = limiter.counterFor('key', 'kkh_x');
      expect(await store.claim('n', 1000, c), String(reply)).toBe('unavailable');
      expect(c.count).toBeUndefined();
    }
    for (const evalFn of [async () => { throw new Error('x'); }, () => new Promise(() => {})]) {
      const { store, limiter } = on({ eval: evalFn });
      expect(await store.claim('n', 1000, limiter.counterFor('key', 'kkh_x'))).toBe('unavailable');
    }
  });
  it('a count that is not one is refused by the limiter', () => {
    const { limiter } = on({});
    for (const count of [undefined, 0, -1, NaN, '1']) expect(() => limiter.countedHit({ kind: 'key', count })).toThrow('rate_hit_invalid');
    expect(() => limiter.counterFor('nope', 'x')).toThrow('rate_hit_invalid');
  });
});
