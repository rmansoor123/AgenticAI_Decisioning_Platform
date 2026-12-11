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

/** Checkpoint-partitioned limiter: `message` traffic gets its own window so it cannot starve agent checkpoints;
 *  the four scan checkpoints share one `scan` window. */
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

  /** A limiter registered under several checkpoints (the shared scan limiter) is reported once, under `scan`. */
  stats() {
    const seen = new Map();
    for (const [checkpoint, l] of Object.entries(this.partitions)) seen.set(l, [...(seen.get(l) || []), checkpoint]);
    const partitions = {};
    for (const [l, keys] of seen) partitions[keys.length > 1 ? 'scan' : keys[0]] = l.stats();
    return { ...this.base.stats(), partitions };
  }
}

export function createSafetyRateLimiter(env = process.env) {
  const scan = new SafetyRateLimiter({ perMinute: Number(env.SAFETY_SCAN_LLM_CALLS_PER_MINUTE || 30) });
  return new PartitionedRateLimiter({
    base: new SafetyRateLimiter({ perMinute: Number(env.SAFETY_LLM_CALLS_PER_MINUTE || 120) }),
    partitions: {
      message: new SafetyRateLimiter({ perMinute: Number(env.SAFETY_MESSAGE_LLM_CALLS_PER_MINUTE || 60) }),
      // Phase d1 (F4): the off-path trajectory judge never takes tokens from the agent-path judge / grounding layers.
      trajectory: new SafetyRateLimiter({ perMinute: Number(env.SAFETY_TRAJECTORY_LLM_CALLS_PER_MINUTE || 10) }),
      listing: scan, image: scan, document: scan, review: scan
    }
  });
}
