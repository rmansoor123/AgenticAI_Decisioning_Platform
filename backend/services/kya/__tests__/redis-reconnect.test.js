// final review I3: the shared Redis client gives up for good after three failed retries (status `end`). KYA then starts one
// connection attempt every few seconds itself; requests stay refused until Redis answers, and never wait for the attempt.
import { describe, it, expect, afterEach } from 'vitest';
import { EventEmitter } from 'events';
import { fakeQueryDb } from '../../../evaluation/shared/memory-query-db.js';
import { reconnectingRedis, RECONNECT_EVERY_MS } from '../redis-reconnect.js';
import { buildKyaServices } from '../services.js';
import { loadIngressConfig, startKyaServices, stopKyaServices } from '../boot.js';
import { setKyaRuntime } from '../runtime.js';

const tick = () => new Promise(r => setTimeout(r, 1));
/** Behaves as the shared ioredis client does around `connect()`. */
class FakeClient extends EventEmitter {
  constructor(status = 'end') { super(); Object.assign(this, { status, attempts: 0, up: false, kv: new Map(), hang: false }); }
  connect() {
    if (['connecting', 'connect', 'ready'].includes(this.status)) return Promise.reject(new Error('Redis is already connecting/connected'));
    this.attempts++;
    this.status = 'connecting';
    if (this.hang) return new Promise((_r, reject) => { this.fail = () => { this.status = 'end'; reject(new Error('Connection is closed.')); }; });
    return Promise.resolve().then(() => { this.status = this.up ? 'ready' : 'end'; if (!this.up) throw new Error('Connection is closed.'); });
  }
  async set(k, v) { if (this.kv.has(k)) return null; this.kv.set(k, v); return 'OK'; }
  multi() { const ops = []; const m = { incr: (k) => { ops.push(() => { const n = (this.kv.get(k) ?? 0) + 1; this.kv.set(k, n); return n; }); return m; }, pexpire: () => { ops.push(() => 1); return m; }, exec: async () => ops.map(o => [null, o()]) }; return m; }
}
function world(client = new FakeClient()) {
  const t = { now: 0 };
  const redis = reconnectingRedis({ getRedis: () => client, isRedisAvailable: () => client.status === 'ready', now: () => t.now });
  return { t, client, redis };
}
const unhandled = [];
const note = (e) => unhandled.push(e);
process.on('unhandledRejection', note);
afterEach(async () => { await tick(); expect(unhandled.splice(0)).toEqual([]); });

describe('reconnectingRedis', () => {
  it('a client that ended is connected again, at most once per interval, and its failure is swallowed', async () => {
    const { t, client, redis } = world();
    for (let i = 0; i < 100; i++) expect(redis.isRedisAvailable()).toBe(false);
    expect(client.attempts).toBe(1);
    await tick();
    t.now = RECONNECT_EVERY_MS - 1; redis.isRedisAvailable();
    expect(client.attempts).toBe(1);
    t.now = RECONNECT_EVERY_MS; client.up = true;
    expect(redis.isRedisAvailable()).toBe(false);   // not awaited: this caller is still refused
    expect(client.attempts).toBe(2);
    await tick();
    expect(redis.isRedisAvailable()).toBe(true);
    t.now *= 10; redis.isRedisAvailable();
    expect(client.attempts).toBe(2);
  });
  it('one attempt at a time, however long it takes', async () => {
    const { t, client, redis } = world();
    client.hang = true;
    redis.isRedisAvailable();
    client.status = 'end';   // as if another attempt were possible
    t.now = 10 * RECONNECT_EVERY_MS; redis.isRedisAvailable();
    expect(client.attempts).toBe(1);
    client.fail(); await tick();
    redis.isRedisAvailable();
    expect(client.attempts).toBe(2);
    client.fail();
  });
  it('only from `end`: while the client retries by itself, or has none, nothing is started', () => {
    for (const status of ['wait', 'connecting', 'connect', 'ready', 'close', 'reconnecting', undefined]) {
      const client = Object.assign(new FakeClient(), { status });
      reconnectingRedis({ getRedis: () => client, isRedisAvailable: () => false }).isRedisAvailable();
      expect(client.attempts, String(status)).toBe(0);
    }
    expect(reconnectingRedis({ getRedis: () => null, isRedisAvailable: () => false }).isRedisAvailable()).toBe(false);
  });
  it('a throw from the client is swallowed too, and counts as the attempt', () => {
    let calls = 0;
    const t = { now: 0 };
    const client = { status: 'end', connect: () => { calls++; throw new Error('x'); } };
    const redis = reconnectingRedis({ getRedis: () => client, isRedisAvailable: () => false, now: () => t.now });
    for (let i = 0; i < 5; i++) expect(redis.isRedisAvailable()).toBe(false);
    expect(calls).toBe(1);
    expect(reconnectingRedis({ getRedis: () => { throw new Error('x'); }, isRedisAvailable: () => false }).isRedisAvailable()).toBe(false);
  });
  it('after stop() nothing is started, and the shared client is not even asked for', () => {
    let asked = 0;
    const client = new FakeClient();
    const redis = reconnectingRedis({ getRedis: () => { asked++; return client; }, isRedisAvailable: () => false });
    redis.stop();
    expect(redis.isRedisAvailable()).toBe(false);
    expect([asked, client.attempts]).toEqual([0, 0]);
  });
});

describe('the services', () => {
  const build = (client) => buildKyaServices({ getDb: () => fakeQueryDb(), secret: 'ab'.repeat(32), origin: 'http://localhost:3001', config: loadIngressConfig(), getStreaming: () => null, getRedis: () => client, isRedisAvailable: () => client.status === 'ready', getAudit: () => null });
  it('replay store, applications and rate limits recover by themselves; until then they answer as without Redis', async () => {
    const client = new FakeClient();
    client.up = true;
    const { nonceStore, rateLimiter } = build(client);
    const t0 = Date.now();
    expect(await nonceStore.claim('knc_a', 1000)).toBe('unavailable');
    expect(Date.now() - t0).toBeLessThan(50);
    await tick();
    expect(client.attempts).toBe(1);
    expect(await nonceStore.claim('knc_a', 1000)).toBe('claimed');
    expect(await rateLimiter.hit('apply', 'kip_a')).toEqual({ allowed: true, backend: 'redis' });
  });
  it('the rate limiter alone starts it as well, and so does reading the status', async () => {
    const one = new FakeClient(); const two = new FakeClient();
    expect((await build(one).rateLimiter.hit('ip', 'kip_a')).backend).toBe('memory');
    expect(build(two).nonceStore.status().available).toBe(false);
    expect([one.attempts, two.attempts]).toEqual([1, 1]);
  });
});

describe('shutdown', () => {
  const start = (client, over = {}) => startKyaServices({ env: { KYA_HASH_KEY: 'ab'.repeat(32) }, getDb: () => fakeQueryDb(), getStreaming: async () => null, getStreamingBackendType: () => 'memory', getRedis: () => client, isRedisAvailable: () => client.status === 'ready', log: () => {}, ...over });
  it('stopKyaServices ends the attempts before it waits for anything', async () => {
    setKyaRuntime(null);
    const client = new FakeClient('ready');
    const rt = await start(client);
    const stopped = stopKyaServices({ log: () => {} });
    client.status = 'end';
    expect(await rt.nonceStore.claim('knc_a', 1000)).toBe('unavailable');
    await stopped;
    rt.nonceStore.status();
    expect(client.attempts).toBe(0);
  });
  it('a start that was still running is covered too', async () => {
    setKyaRuntime(null);
    const client = new FakeClient('end');
    const starting = start(client);
    await stopKyaServices({ log: () => {} });
    const rt = await starting;
    rt.nonceStore.status();
    expect(client.attempts).toBe(0);
  });
});
