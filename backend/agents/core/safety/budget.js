// backend/agents/core/safety/budget.js
/**
 * SafetyBudget — daily spend cap shared by every paid safety LLM call.
 * Redis keeps one counter per UTC day so the cap holds across gateway
 * replicas; without Redis a per-process counter keeps the cap per replica.
 * The provider may be async. Spend counted while Redis was unreachable is flushed
 * into Redis on the next successful record. A Redis error makes canSpend() return false (fail closed on spend).
 */
const DAY_SECONDS = 172800;

export class SafetyBudget {
  constructor({ dailyCapUsd, redisProvider = () => null, clock = () => Date.now() }) {
    this.dailyCapUsd = Number.isFinite(dailyCapUsd) && dailyCapUsd >= 0 ? dailyCapUsd : 5;
    this.redisProvider = redisProvider;
    this.clock = clock;
    this.local = new Map();
  }

  _key() {
    return `safety:spend:${new Date(this.clock()).toISOString().slice(0, 10)}`;
  }

  async spentToday() {
    const key = this._key();
    const redis = await this.redisProvider();
    const pending = this.local.get(key) || 0;
    if (!redis) return pending;
    const raw = await redis.get(key);
    const value = Number(raw);
    return (Number.isFinite(value) ? value : 0) + pending;
  }

  async canSpend(estimateUsd = 0) {
    try {
      return (await this.spentToday()) + Math.max(0, Number(estimateUsd) || 0) <= this.dailyCapUsd;
    } catch {
      return false;
    }
  }

  async record(costUsd) {
    const amount = Number(costUsd);
    if (!Number.isFinite(amount) || amount <= 0) return;
    const key = this._key();
    let redis = null;
    try { redis = await this.redisProvider(); } catch { redis = null; }
    if (!redis) {
      this.local.set(key, (this.local.get(key) || 0) + amount);
      return;
    }
    // Claim pending local spend synchronously (before any await) so concurrent
    // records cannot flush it twice or have a fallback add wiped.
    const pending = this.local.get(key) || 0;
    if (pending) this.local.delete(key);
    try {
      await redis.incrbyfloat(key, amount + pending);
    } catch (err) {
      this.local.set(key, (this.local.get(key) || 0) + amount + pending);
      console.warn('[safety] budget record fell back to local counter:', err.message);
      return;
    }
    try {
      await redis.expire(key, DAY_SECONDS);
    } catch (err) {
      console.warn('[safety] budget expire failed:', err.message);
    }
  }
}

export function createSafetyBudget(redisProvider) {
  return new SafetyBudget({ dailyCapUsd: Number(process.env.SAFETY_DAILY_BUDGET_USD || 5), redisProvider });
}
