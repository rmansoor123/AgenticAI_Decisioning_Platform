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
const DEFAULT_DAILY_CAP = 200;

/** A positive daily cap; unset → 200, invalid (NaN, <= 0) → 200 with a warning. */
function normalizeCap(raw) {
  if (raw === undefined || raw === null || raw === '') return DEFAULT_DAILY_CAP;
  const n = Number(raw);
  if (Number.isFinite(n) && n > 0) return n;
  console.warn(`[review-sampler] invalid SAFETY_REVIEW_SAMPLE_DAILY_CAP (${String(raw).slice(0, 40)}); using ${DEFAULT_DAILY_CAP}`);
  return DEFAULT_DAILY_CAP;
}
const verdictKey = (verdictId) => `safety:review-sample:v:${verdictId}`;
const dayCounterKey = (day) => `safety:review-sample:day:${day}`;

export class ReviewSampler {
  constructor({
    createReviewCase,
    rates = parseSampleRates(process.env.SAFETY_REVIEW_SAMPLE_RATES),
    dailyCap = process.env.SAFETY_REVIEW_SAMPLE_DAILY_CAP,
    redisProvider = () => null,
    random = Math.random,
    clock = Date.now
  } = {}) {
    this.createReviewCase = createReviewCase;
    this.rates = rates;
    this.dailyCap = normalizeCap(dailyCap);
    this.redisProvider = redisProvider;
    this.random = random;
    this.clock = clock;
    // Memory mode: day → Set of sampled verdictIds, and day → count. Only the current day is kept.
    this._seen = new Map();
    this._days = new Map();
  }

  _rollDay(day) {
    for (const k of this._days.keys()) if (k !== day) this._days.delete(k);
    for (const k of this._seen.keys()) if (k !== day) this._seen.delete(k);
  }

  async _firstTime(verdictId, redis, day) {
    if (redis) return (await redis.set(verdictKey(verdictId), '1', 'EX', TTL_SECONDS, 'NX')) === 'OK';
    this._rollDay(day);
    if (!this._seen.has(day)) this._seen.set(day, new Set());
    const seen = this._seen.get(day);
    if (seen.has(verdictId)) return false;
    seen.add(verdictId);
    return true;
  }

  async _withinCap(redis, day) {
    if (redis) {
      const key = dayCounterKey(day);
      const n = await redis.incr(key);
      if (n === 1) await redis.expire(key, TTL_SECONDS);
      return n <= this.dailyCap;
    }
    this._rollDay(day);
    const n = (this._days.get(day) || 0) + 1;
    this._days.set(day, n);
    return n <= this.dailyCap;
  }

  /** Undo _firstTime + _withinCap after a failed case write, so the verdict can be sampled again. */
  async _release(verdictId, redis, day) {
    if (redis) {
      await redis.del(verdictKey(verdictId));
      await redis.decr(dayCounterKey(day));
      return;
    }
    this._seen.get(day)?.delete(verdictId);
    const n = this._days.get(day);
    if (n) this._days.set(day, n - 1);
  }

  async maybeSample({ kind, verdict, sellerId, entityId, entityType, content, extra = {} } = {}) {
    try {
      if (!verdict || verdict.dryRun || !verdict.verdictId || !verdict.policyResults?.length || verdict.partial) return null;
      if (verdict.action === 'escalate' || verdict.action === 'block') return null;
      const stratum = verdict.wouldBeAction;
      const rate = this.rates[stratum];
      if (!Object.hasOwn(this.rates, stratum) || !(this.random() < rate)) return null;
      const redis = this.redisProvider();
      const day = dayKey(this.clock());
      if (!(await this._firstTime(verdict.verdictId, redis, day))) return null;
      if (!(await this._withinCap(redis, day))) return null;
      let created;
      try {
        created = await this.createReviewCase({
          kind, verdict, sellerId, entityId, entityType, content,
          extra: { ...extra, sampled: true, sampleStratum: stratum, sampleRate: rate }
        });
      } catch (err) {
        try { await this._release(verdict.verdictId, redis, day); } catch (releaseErr) {
          console.warn('[review-sampler] releasing the sample slot failed:', String(releaseErr?.message || releaseErr).slice(0, 200));
        }
        throw err;
      }
      return { caseId: created?.caseId ?? null, stratum };
    } catch (err) {
      console.warn('[review-sampler] sampling failed:', err.message);
      return null;
    }
  }
}
