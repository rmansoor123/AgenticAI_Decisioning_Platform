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
