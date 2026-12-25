// backend/services/kya/behaviour/counters.js — the live counts behind the behaviour features (plan K3 Task 4): the core's
// counterPlan on the domain-neutral VelocityCounters, one Redis sorted set per count, under its own prefix. Every key starts with
// the run it belongs to (`sim:<runId>` or `live`), so a simulated run never changes a live count, also not that of an agent or a
// principal. Keys and members are ids and keyed hashes. The sets keep the newest `cap` members: a count that reaches the cap may be
// too low, so it is missing (null), never wrong. The hits of VelocityCounters are not used. Never throws: { status, reason, counts }.
import { VelocityCounters } from '../../../agents/core/payment-risk/velocity-counters.js';
import { counterInputOf, counterPlan } from '../../../agents/core/agent-identity/behaviour-features.js';
import { RedisCounterStore } from '../../ato/campaigns/redis-counter-store.js';

export const KYA_COUNTER_PREFIX = 'kya:beh:v1';
/** `cap` is far above the checkouts one operator makes in a day; `timeoutMs` leaves room for the row inside the observer's 80 ms. */
export const COUNTER_LIMITS = Object.freeze({ timeoutMs: 50, maxInFlight: 32, cap: 50000, ttlSlackMinutes: 60 });
const KEY = 'key:';

export const scopeOf = (runId) => (runId ? `sim:${runId}` : 'live');
export const createRedisBehaviourStore = ({ getRedis, isAvailable }) => new RedisCounterStore({ getRedis, isAvailable, prefix: KYA_COUNTER_PREFIX });

export function createBehaviourCounters({ store, config, limits = COUNTER_LIMITS }) {
  const plan = counterPlan(config);
  // a value can be both a key (scoped) and a member (as it is), so the keys get names of their own
  const seeds = Object.fromEntries(Object.entries(plan).map(([id, c]) => [id, { ...c, key: `${KEY}${c.key}`, minDistinct: 1 }]));
  const velocity = new VelocityCounters({ store, config: { counters: limits, seeds } });
  return {
    /** Counts one checkout (a kya_behaviour row); the same one twice counts once. */
    async observe(row) {
      const { keys, small } = counterInputOf(row, config);
      const scoped = Object.fromEntries(Object.values(plan).filter(c => keys[c.key]).map(c => [`${KEY}${c.key}`, `${scopeOf(row.runId)}|${keys[c.key]}`]));
      const { status, reason, counts } = await velocity.observe({ ts: row.ts, small, keys: { ...keys, ...scoped } });
      const isCapped = (n) => n >= limits.cap;
      return { status, reason, capped: Object.values(counts).some(isCapped), counts: Object.fromEntries(Object.entries(counts).map(([id, n]) => [id, isCapped(n) ? null : n])) };
    }
  };
}
