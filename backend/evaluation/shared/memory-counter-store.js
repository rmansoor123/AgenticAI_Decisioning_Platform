// backend/evaluation/shared/memory-counter-store.js
/** In-memory double of the Redis counter store (same contract) for offline evaluation and tests only (plan ATO-4 ruling
 *  17; the production import guard forbids it outside evaluation and tests). TTL is not modelled (an episode is short). */
import { boundedCount } from '../../services/ato/campaigns/redis-counter-store.js';

export class MemoryCounterStore {
  constructor() { this.sets = new Map(); }
  async addAndCount(key, member, tsMs, { windowMs, cap, bound = null }) {
    const s = this.sets.get(key) ?? new Map();
    if (!(s.get(member) >= tsMs)) s.set(member, tsMs);   // ZADD GT parity: an older out-of-order event never lowers the score
    if (s.size > cap) [...s.entries()].sort((a, b) => a[1] - b[1]).slice(0, s.size - cap).forEach(([m]) => s.delete(m));
    this.sets.set(key, s);
    return this.count(key, tsMs - windowMs, bound);
  }
  async count(key, sinceMs, bound = null) {
    const times = [...(this.sets.get(key)?.values() ?? [])];
    const n = (f) => times.filter(f).length;
    if (!bound) return n(ts => ts >= sinceMs);
    return boundedCount({ inside: n(ts => ts >= sinceMs && ts <= bound.untilMs), later: n(ts => ts > bound.untilMs), size: times.length, oldestMs: times.reduce((a, b) => Math.min(a, b), Infinity) }, { ...bound, sinceMs });
  }
}
