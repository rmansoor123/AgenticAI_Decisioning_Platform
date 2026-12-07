// backend/services/trust-safety/messaging/sender-rate-limiter.js
/** Per-sender sliding 60 s window for message sends (anti-spam). */
export class SenderRateLimiter {
  constructor({ perMinute = Number(process.env.MESSAGES_PER_MINUTE_PER_SENDER || 20), clock = () => Date.now() } = {}) {
    this.perMinute = perMinute;
    this.clock = clock;
    this.windows = new Map();
  }

  /** Drop senders whose window has emptied so the map cannot grow without bound. */
  prune(now = this.clock()) {
    for (const [id, calls] of this.windows) {
      if (!calls.some(t => now - t < 60_000)) this.windows.delete(id);
    }
  }

  tryAcquire(senderId) {
    if (!(this.perMinute > 0)) return true;
    const now = this.clock();
    if (this.windows.size > 1000) this.prune(now);
    const calls = (this.windows.get(senderId) || []).filter(t => now - t < 60_000);
    if (calls.length >= this.perMinute) { this.windows.set(senderId, calls); return false; }
    calls.push(now);
    this.windows.set(senderId, calls);
    return true;
  }
}
