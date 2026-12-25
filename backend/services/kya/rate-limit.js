// backend/services/kya/rate-limit.js — fixed-window rate limits per key id hash and per IP hash (spec §5, plan K1 R4,
// ruling 9). Redis INCR + PEXPIRE when Redis is ready; otherwise (or on any Redis error, timeout or reply without a count) an
// in-memory fallback of at most maxMemoryKeys buckets per kind (per process, reset on restart: documented). Each kind has its
// own map, so a flood of one kind never evicts the other's buckets. Keys carry keyed hashes only. `apply` counts new
// applications per IP over an hour and has no fallback: without Redis it is refused, like a signed request without a replay check.
import { isIPv4, isIPv6 } from 'net';
import { withTimeout } from './nonce-store.js';

export const RATE_PREFIX = 'kya:rl:v1';
const KINDS = Object.freeze(['key', 'ip', 'apply']);
/** Kinds that need Redis: a restart or an outage must not hand out a new allowance. hit() throws for them instead. */
const REDIS_ONLY = Object.freeze(['apply']);
const isCount = (n) => Number.isSafeInteger(n) && n > 0;
const fault = (code) => Object.assign(new Error(code), { code });

/** What the IP limit counts: an IPv4 address, or the /64 of an IPv6 address (one network is one caller: it can pick any of its
 *  2^64 addresses for each request). An IPv4-mapped address counts as its IPv4 address, every spelling of one address alike;
 *  anything that is not an address shares one bucket. */
export function rateAddress(address) {
  const ip = typeof address === 'string' ? address.split('%')[0] : '';   // without a zone id
  if (isIPv4(ip)) return ip;
  if (!isIPv6(ip)) return 'unknown';
  const [head, tail] = new URL(`http://[${ip}]`).hostname.slice(1, -1).split('::').map(part => (part ? part.split(':') : []));   // URL gives the one canonical spelling, in hex
  const groups = tail ? [...head, ...Array(8 - head.length - tail.length).fill('0'), ...tail] : head;
  if (groups.slice(0, 6).join(':') === '0:0:0:0:0:ffff') return groups.slice(6).flatMap(g => { const n = parseInt(g, 16); return [n >> 8, n & 255]; }).join('.');
  return `${groups.slice(0, 4).join(':')}::/64`;
}

export class RateLimiter {
  constructor({ getRedis = null, isAvailable = () => false, limits, prefix = RATE_PREFIX, clock = Date.now, timeoutMs = 50, maxMemoryKeys = 10000 }) {
    if (!isCount(maxMemoryKeys) || !KINDS.every(k => isCount(limits?.[k]?.limit) && isCount(limits[k].windowSec))) throw fault('rate_limits_invalid');
    Object.assign(this, { getRedis, isAvailable, limits, prefix, clock, timeoutMs, maxMemoryKeys });
    this.memory = Object.fromEntries(KINDS.map(k => [k, { bucket: null, counts: new Map() }]));
    this.stats = { redis: 0, memory: 0, limited: 0, redisFailures: 0 };
  }
  _bucket(kind) { return Math.floor(this.clock() / (this.limits[kind].windowSec * 1000)); }

  _memoryHit(kind, hash) {
    const m = this.memory[kind];
    const bucket = this._bucket(kind);   // read now, not before the Redis attempt: a late hit must not bring an old window back
    if (m.bucket !== bucket) { m.counts.clear(); m.bucket = bucket; }
    const n = (m.counts.get(hash) ?? 0) + 1;
    if (n === 1 && m.counts.size >= this.maxMemoryKeys) m.counts.delete(m.counts.keys().next().value);
    m.counts.set(hash, n);
    return n;
  }
  _key(kind, hash, bucket) { return `${this.prefix}:${kind}:${hash}:${bucket}`; }
  /** The Redis counter of this window, for whoever counts it in a step of its own (nonce-store.js claim), then countedHit(). */
  counterFor(kind, hash) {
    const bucket = KINDS.includes(kind) ? this._bucket(kind) : NaN;
    if (!Number.isFinite(bucket) || typeof hash !== 'string' || hash === '') throw fault('rate_hit_invalid');
    return { kind, key: this._key(kind, hash, bucket), ttlMs: this.limits[kind].windowSec * 2000 };
  }
  countedHit({ kind, count }) {
    if (!KINDS.includes(kind) || !isCount(count)) throw fault('rate_hit_invalid');
    return this._decide(kind, count, 'redis');
  }
  _decide(kind, n, backend) {
    this.stats[backend]++;
    const allowed = n <= this.limits[kind].limit;
    if (!allowed) this.stats.limited++;
    return { allowed, backend };
  }
  async _redisHit(kind, hash, bucket) {
    const client = this.isAvailable?.() ? this.getRedis?.() : null;
    if (!client) return null;
    const key = this._key(kind, hash, bucket);
    const res = await withTimeout(client.multi().incr(key).pexpire(key, this.limits[kind].windowSec * 2000).exec(), this.timeoutMs);
    if (!Array.isArray(res) || res.some(r => !Array.isArray(r) || r[0]) || !isCount(res[0]?.[1])) throw fault('redis_error');
    return res[0][1];
  }
  async hit(kind, hash) {
    const bucket = KINDS.includes(kind) ? this._bucket(kind) : NaN;
    if (!Number.isFinite(bucket) || typeof hash !== 'string' || hash === '') throw fault('rate_hit_invalid');
    let n = null;
    try { n = await this._redisHit(kind, hash, bucket); } catch { this.stats.redisFailures++; }
    if (n === null && REDIS_ONLY.includes(kind)) throw fault('redis_unavailable');
    const backend = n === null ? 'memory' : 'redis';
    if (n === null) n = this._memoryHit(kind, hash);
    return this._decide(kind, n, backend);
  }
  status() { return { ...this.stats, memoryKeys: KINDS.reduce((sum, k) => sum + this.memory[k].counts.size, 0) }; }
}
