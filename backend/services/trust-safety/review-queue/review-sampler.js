// backend/services/trust-safety/review-queue/review-sampler.js
/**
 * Stratified sampled review stream. Final verdicts that did not hold content (no escalate/block case
 * was opened) are sampled into labelled review cases so auto-demotion gets labelled positives
 * (tp + fp >= 20): 100% of would-be blocks/escalations, 50% of would-be flags, 2% of allows.
 *
 * Known limit: label metrics are unweighted, so recall estimated from sampled allows is biased
 * upward. A stratified (inverse-probability weighted) estimator is deferred to phase e.
 */
const DEFAULT_RATES = Object.freeze({ block: 1, escalate: 1, flag: 0.5, allow: 0.02 });
const TTL_SECONDS = 172800;

export function parseSampleRates(str = 'block:1,escalate:1,flag:0.5,allow:0.02') {
  const rates = { ...DEFAULT_RATES };
  if (typeof str !== 'string') return rates;
  for (const part of str.split(',')) {
    const [rawKey, rawVal, ...rest] = part.split(':');
    const key = rawKey?.trim();
    if (rest.length || rawVal === undefined || !Object.hasOwn(DEFAULT_RATES, key) || rawVal.trim() === '') continue;
    const n = Number(rawVal);
    if (!Number.isFinite(n)) continue;
    rates[key] = Math.min(1, Math.max(0, n));
  }
  return rates;
}

const dayKey = (ms) => new Date(ms).toISOString().slice(0, 10);

export class ReviewSampler {
  constructor({
    createReviewCase,
    rates = parseSampleRates(process.env.SAFETY_REVIEW_SAMPLE_RATES),
    dailyCap = Number(process.env.SAFETY_REVIEW_SAMPLE_DAILY_CAP || 200),
    redisProvider = () => null,
    random = Math.random,
    clock = Date.now
  } = {}) {
    this.createReviewCase = createReviewCase;
    this.rates = rates;
    this.dailyCap = dailyCap;
    this.redisProvider = redisProvider;
    this.random = random;
    this.clock = clock;
    this._seen = new Set();
    this._days = new Map();
  }

  async _firstTime(verdictId, redis) {
    if (redis) return (await redis.set(`safety:review-sample:v:${verdictId}`, '1', 'EX', TTL_SECONDS, 'NX')) === 'OK';
    if (this._seen.has(verdictId)) return false;
    this._seen.add(verdictId);
    return true;
  }

  async _withinCap(redis) {
    const day = dayKey(this.clock());
    if (redis) {
      const key = `safety:review-sample:day:${day}`;
      const n = await redis.incr(key);
      if (n === 1) await redis.expire(key, TTL_SECONDS);
      return n <= this.dailyCap;
    }
    // Keep only the current day so the map cannot grow.
    for (const k of this._days.keys()) if (k !== day) this._days.delete(k);
    const n = (this._days.get(day) || 0) + 1;
    this._days.set(day, n);
    return n <= this.dailyCap;
  }

  async maybeSample({ kind, verdict, sellerId, entityId, entityType, content, extra = {} } = {}) {
    try {
      if (!verdict || verdict.dryRun || !verdict.verdictId || !verdict.policyResults?.length || verdict.partial) return null;
      if (verdict.action === 'escalate' || verdict.action === 'block') return null;
      const stratum = verdict.wouldBeAction;
      const rate = this.rates[stratum];
      if (!Object.hasOwn(this.rates, stratum) || !(this.random() < rate)) return null;
      const redis = this.redisProvider();
      if (!(await this._firstTime(verdict.verdictId, redis))) return null;
      if (!(await this._withinCap(redis))) return null;
      const created = await this.createReviewCase({
        kind, verdict, sellerId, entityId, entityType, content,
        extra: { ...extra, sampled: true, sampleStratum: stratum, sampleRate: rate }
      });
      return { caseId: created?.caseId ?? null, stratum };
    } catch (err) {
      console.warn('[review-sampler] sampling failed:', err.message);
      return null;
    }
  }
}
