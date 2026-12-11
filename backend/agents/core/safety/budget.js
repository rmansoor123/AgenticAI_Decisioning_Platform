// backend/agents/core/safety/budget.js
/**
 * SafetyBudget — daily spend cap for paid safety LLM calls (one per partition;
 * see PartitionedSafetyBudget below).
 * Redis keeps one counter per UTC day so the cap holds across gateway
 * replicas; without Redis a per-process counter keeps the cap per replica.
 * The provider may be async. Spend counted while Redis was unreachable is flushed
 * into Redis on the next successful record. A Redis error makes canSpend() return false (fail closed on spend).
 */
const DAY_SECONDS = 172800;

export class SafetyBudget {
  constructor({ dailyCapUsd, redisProvider = () => null, clock = () => Date.now(), keyPrefix = 'safety:spend', defaultCapUsd = 5 }) {
    this.dailyCapUsd = Number.isFinite(dailyCapUsd) && dailyCapUsd >= 0 ? dailyCapUsd : defaultCapUsd;
    this.redisProvider = redisProvider;
    this.clock = clock;
    this.keyPrefix = keyPrefix;
    this.local = new Map();
  }

  _key() {
    return `${this.keyPrefix}:${new Date(this.clock()).toISOString().slice(0, 10)}`;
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

/**
 * Checkpoint-partitioned budget. Callers that know their checkpoint select a
 * partition with forCheckpoint() (partitionFor in constants.js); everything
 * else (and every checkpoint without its own partition) uses the base budget.
 * Untrusted end-user traffic (the `message` checkpoint) gets its own cap so it
 * can never exhaust the budget agent checkpoints depend on.
 */
export class PartitionedSafetyBudget {
  constructor({ base, partitions = {} }) {
    this.base = base;
    this.partitions = partitions;
  }

  forCheckpoint(checkpoint) {
    return (checkpoint && Object.hasOwn(this.partitions, checkpoint)) ? this.partitions[checkpoint] : this.base;
  }

  get dailyCapUsd() { return this.base.dailyCapUsd; }
  spentToday() { return this.base.spentToday(); }
  canSpend(estimateUsd) { return this.base.canSpend(estimateUsd); }
  record(costUsd) { return this.base.record(costUsd); }

  /** { [partition]: { capUsd, spentTodayUsd } } for the dedicated partitions. A budget registered
   *  under several checkpoints (the shared scan budget) is reported once, under `scan`. */
  async partitionSnapshot() {
    const out = {};
    const seen = new Map();
    for (const [checkpoint, b] of Object.entries(this.partitions)) seen.set(b, [...(seen.get(b) || []), checkpoint]);
    for (const [b, keys] of seen) {
      let spentTodayUsd = null;
      try { spentTodayUsd = await b.spentToday(); } catch { spentTodayUsd = null; }
      out[keys.length > 1 ? 'scan' : keys[0]] = { capUsd: b.dailyCapUsd, spentTodayUsd };
    }
    return out;
  }
}

/**
 * Pseudo-checkpoint naming the semantic-entropy partition (c1 ruling extra). Semantic entropy runs for tier-3
 * decisions at final_decision, where the judge and grounding spend the base budget; its own cap keeps heavy tier-3
 * traffic from starving them. Select it with partitionFor(budget, SEMANTIC_ENTROPY_PARTITION).
 */
export const SEMANTIC_ENTROPY_PARTITION = 'semantic_entropy';

/** Pseudo-checkpoint naming the trajectory-judge partition (plan d1 ruling 5): live trajectory reviews spend their own
 *  daily cap and can never starve the judge/grounding base budget. Select it with partitionFor(budget, TRAJECTORY_PARTITION). */
export const TRAJECTORY_PARTITION = 'trajectory';

export function createSafetyBudget(redisProvider, env = process.env) {
  // One budget shared by the four asynchronous scan checkpoints (listing, image, document, review).
  const scan = new SafetyBudget({ dailyCapUsd: Number(env.SAFETY_SCAN_DAILY_BUDGET_USD || 2), redisProvider, keyPrefix: 'safety:spend:scan', defaultCapUsd: 2 });
  const semanticEntropy = new SafetyBudget({
    dailyCapUsd: Number(env.SAFETY_SEMANTIC_ENTROPY_DAILY_BUDGET_USD || 0.5), redisProvider,
    keyPrefix: `safety:spend:${SEMANTIC_ENTROPY_PARTITION}`, defaultCapUsd: 0.5
  });
  const trajectory = new SafetyBudget({
    dailyCapUsd: Number(env.SAFETY_TRAJECTORY_DAILY_BUDGET_USD || 0.25), redisProvider,
    keyPrefix: `safety:spend:${TRAJECTORY_PARTITION}`, defaultCapUsd: 0.25
  });
  return new PartitionedSafetyBudget({
    base: new SafetyBudget({ dailyCapUsd: Number(env.SAFETY_DAILY_BUDGET_USD || 5), redisProvider }),
    partitions: {
      message: new SafetyBudget({ dailyCapUsd: Number(env.SAFETY_MESSAGE_DAILY_BUDGET_USD || 2), redisProvider, keyPrefix: 'safety:spend:message', defaultCapUsd: 2 }),
      listing: scan, image: scan, document: scan, review: scan,
      [SEMANTIC_ENTROPY_PARTITION]: semanticEntropy,
      [TRAJECTORY_PARTITION]: trajectory
    }
  });
}
