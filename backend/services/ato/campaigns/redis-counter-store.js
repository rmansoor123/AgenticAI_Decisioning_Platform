// backend/services/ato/campaigns/redis-counter-store.js
/** Redis store for the infrastructure counters (plan ATO-4 ruling 13): one sorted set per counter key, member = keyed
 *  account hash, score = event time (ms). ZADD GT (an out-of-order older event never lowers a member's score; Redis >= 6.2) -> ZREMRANGEBYRANK (keep the newest `cap`) -> EXPIRE (window + slack) ->
 *  ZCOUNT [since, +inf], in one pipeline. Fails fast with a code (redis_unavailable | redis_error); never logs values.
 *  Key layout (final fix minor 9, documented, deliberately unchanged): `<prefix>:<kind>:<infraKey>` where InfraCounters
 *  passes `${kind}:${infraKey}` and the keyed hash itself starts with its kind, so a live key reads
 *  `ato:infra:v1:device:device:<24 hex>`. The repetition is cosmetic; live keys exist in this format (and the integration
 *  test's candidateCounterKeys builds it), so any change must move both together and accept that old keys expire by TTL. */
export class RedisCounterStore {
  constructor({ getRedis, isAvailable, prefix = 'ato:infra:v1' }) { Object.assign(this, { getRedis, isAvailable, prefix }); }

  _client() {
    const c = this.isAvailable() ? this.getRedis() : null;
    if (!c) throw Object.assign(new Error('redis unavailable'), { code: 'redis_unavailable' });
    return c;
  }

  async addAndCount(key, member, tsMs, { windowMs, ttlSec, cap }) {
    const k = `${this.prefix}:${key}`;
    const res = await this._client().pipeline().zadd(k, 'GT', tsMs, member).zremrangebyrank(k, 0, -(cap + 1)).expire(k, ttlSec).zcount(k, tsMs - windowMs, '+inf').exec();
    if (!Array.isArray(res) || res.some(([err]) => err)) throw Object.assign(new Error('redis command failed'), { code: 'redis_error' });
    return Number(res[3][1]) || 0;
  }

  async count(key, sinceMs) {
    try { return Number(await this._client().zcount(`${this.prefix}:${key}`, sinceMs, '+inf')) || 0; } catch (err) {
      if (err?.code === 'redis_unavailable') throw err;
      throw Object.assign(new Error('redis command failed'), { code: 'redis_error' });
    }
  }
}
