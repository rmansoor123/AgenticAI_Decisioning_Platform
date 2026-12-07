// backend/agents/core/safety/llm-rate-limiter.js
/**
 * SafetyRateLimiter — per-process cap on paid safety LLM calls per minute
 * (complements the daily SafetyBudget). A refused call skips the layer
 * (LayerSkippedError 'rate_limited'), recorded as degraded.
 */
export class SafetyRateLimiter {
  constructor({ perMinute = Number(process.env.SAFETY_LLM_CALLS_PER_MINUTE || 120), clock = () => Date.now() } = {}) {
    this.perMinute = Number.isFinite(perMinute) ? perMinute : 120;
    this.clock = clock;
    this.calls = [];
  }

  _trim(now) {
    while (this.calls.length && now - this.calls[0] >= 60_000) this.calls.shift();
  }

  tryAcquire() {
    if (this.perMinute <= 0) return true;
    const now = this.clock();
    this._trim(now);
    if (this.calls.length >= this.perMinute) return false;
    this.calls.push(now);
    return true;
  }

  stats() {
    this._trim(this.clock());
    return { perMinute: this.perMinute, inWindow: this.calls.length };
  }
}

/** Checkpoint-partitioned limiter: `message` traffic gets its own window so it cannot starve agent checkpoints. */
export class PartitionedRateLimiter {
  constructor({ base, partitions = {} }) {
    this.base = base;
    this.partitions = partitions;
  }

  forCheckpoint(checkpoint) {
    return (checkpoint && Object.hasOwn(this.partitions, checkpoint)) ? this.partitions[checkpoint] : this.base;
  }

  tryAcquire() {
    return this.base.tryAcquire();
  }

  stats() {
    return { ...this.base.stats(), partitions: Object.fromEntries(Object.entries(this.partitions).map(([k, l]) => [k, l.stats()])) };
  }
}

export function createSafetyRateLimiter(env = process.env) {
  return new PartitionedRateLimiter({
    base: new SafetyRateLimiter({ perMinute: Number(env.SAFETY_LLM_CALLS_PER_MINUTE || 120) }),
    partitions: { message: new SafetyRateLimiter({ perMinute: Number(env.SAFETY_MESSAGE_LLM_CALLS_PER_MINUTE || 60) }) }
  });
}
