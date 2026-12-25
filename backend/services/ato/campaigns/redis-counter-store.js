// backend/services/ato/campaigns/redis-counter-store.js
/** Redis store for the infrastructure counters (plan ATO-4 ruling 13): one sorted set per counter key, member = keyed
 *  account hash, score = event time (ms). ZADD GT (an out-of-order older event never lowers a member's score; Redis >= 6.2) -> ZREMRANGEBYRANK (keep the newest `cap`) -> EXPIRE (window + slack) ->
 *  ZCOUNT [since, +inf], in one pipeline. Fails fast with a code (redis_unavailable | redis_error); never logs values.
 *  An optional `bound` { untilMs, once, cap } ends the count at a time of its own, for a caller whose events can arrive out of order
 *  (KYA): see boundedCount. Without it the commands and answers are those above.
 *  Key layout (final fix minor 9, documented, deliberately unchanged): `<prefix>:<kind>:<infraKey>` where InfraCounters
 *  passes `${kind}:${infraKey}` and the keyed hash itself starts with its kind, so a live key reads
 *  `ato:infra:v1:device:device:<24 hex>`. The repetition is cosmetic; live keys exist in this format (and the integration
 *  test's candidateCounterKeys builds it), so any change must move both together and accept that old keys expire by TTL. */
/** The members of [since, until], or null when members seen after `until` make that uncertain: a member is kept with its latest time
 *  only, so one of them may have been seen inside as well (not with `once`: each member occurs one time), and in a full set whose
 *  oldest member is inside they may have pushed out others of that time. Without such members a full set answers `cap`. */
export function boundedCount({ inside, later, size, oldestMs }, { sinceMs, once, cap }) {
  return later > 0 && (!once || (size >= cap && oldestMs >= sinceMs)) ? null : inside;
}
const failed = () => Object.assign(new Error('redis command failed'), { code: 'redis_error' });

export class RedisCounterStore {
  constructor({ getRedis, isAvailable, prefix = 'ato:infra:v1' }) { Object.assign(this, { getRedis, isAvailable, prefix }); }

  _client() {
    const c = this.isAvailable() ? this.getRedis() : null;
    if (!c) throw Object.assign(new Error('redis unavailable'), { code: 'redis_unavailable' });
    return c;
  }

  /** Queues the reads of a bounded count. */
  _bounded(pipeline, k, sinceMs, { untilMs }) { return pipeline.zcount(k, sinceMs, untilMs).zcount(k, `(${untilMs}`, '+inf').zcard(k).zrange(k, 0, 0, 'WITHSCORES'); }
  _answer(res, bound) {
    if (!Array.isArray(res) || res.length < 4 || res.some(([err]) => err)) throw failed();
    const [inside, later, size, oldest] = res.slice(-4).map(([, v]) => v);
    return boundedCount({ inside: Number(inside) || 0, later: Number(later) || 0, size: Number(size) || 0, oldestMs: Number(oldest?.[1]) }, bound);
  }

  async addAndCount(key, member, tsMs, { windowMs, ttlSec, cap, bound = null }) {
    const k = `${this.prefix}:${key}`;
    const added = this._client().pipeline().zadd(k, 'GT', tsMs, member).zremrangebyrank(k, 0, -(cap + 1)).expire(k, ttlSec);
    if (bound) return this._answer(await this._bounded(added, k, tsMs - windowMs, bound).exec(), { ...bound, sinceMs: tsMs - windowMs });
    const res = await added.zcount(k, tsMs - windowMs, '+inf').exec();
    if (!Array.isArray(res) || res.some(([err]) => err)) throw failed();
    return Number(res[3][1]) || 0;
  }

  async count(key, sinceMs, bound = null) {
    if (bound) return this._answer(await this._bounded(this._client().pipeline(), `${this.prefix}:${key}`, sinceMs, bound).exec(), { ...bound, sinceMs });
    try { return Number(await this._client().zcount(`${this.prefix}:${key}`, sinceMs, '+inf')) || 0; } catch (err) {
      if (err?.code === 'redis_unavailable') throw err;
      throw failed();
    }
  }
}
