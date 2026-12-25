// backend/services/kya/behaviour/counters.js — the live counts behind the behaviour features (plan K3 Task 4): the core's
// counterPlan on the domain-neutral VelocityCounters, one Redis sorted set per count, under its own prefix. Every key starts with
// the run it belongs to (`sim:<runId>` or `live`), so a simulated run never changes a live count, also not that of an agent or a
// principal. Keys and members are ids and keyed hashes. The sets keep the newest `cap` members: a count that reaches the cap may be
// too low, so it is missing (null), never wrong. The hits of VelocityCounters are not used. Never throws: { status, reason, counts }.
// Events of several partitions arrive out of order. A count ends at the event's own time, as in the core's countsOfRows; where the set
// can no longer tell (boundedCount), it is missing. Of an event that comes late, older ones may be on their way too, which no
// set can show: it is counted, for those after it, and gets no counts. What stays possible is a count without an event that is
// itself less than `lateEventMs` behind.
import { VelocityCounters } from '../../../agents/core/payment-risk/velocity-counters.js';
import { counterInputOf, counterPlan } from '../../../agents/core/agent-identity/behaviour-features.js';
import { RedisCounterStore } from '../../ato/campaigns/redis-counter-store.js';

export const KYA_COUNTER_PREFIX = 'kya:beh:v1';
/** `cap` is far above the checkouts one operator makes in a day; `timeoutMs` leaves room for the row inside the observer's 80 ms. */
export const COUNTER_LIMITS = Object.freeze({ timeoutMs: 50, maxInFlight: 32, cap: 50000, ttlSlackMinutes: 60 });
/** An event further than this from now, either way, gets no counts. */
export const LATE_EVENT_MS = 60000;
const KEY = 'key:';

export const scopeOf = (runId) => (runId ? `sim:${runId}` : 'live');
export const createRedisBehaviourStore = ({ getRedis, isAvailable }) => new RedisCounterStore({ getRedis, isAvailable, prefix: KYA_COUNTER_PREFIX });

export function createBehaviourCounters({ store, config, limits = COUNTER_LIMITS, clock = Date.now, lateEventMs = LATE_EVENT_MS }) {
  const plan = counterPlan(config);
  // the members that are the checkout itself: they occur once
  const once = new Set(Object.entries(counterInputOf({ checkoutId: 'c', resale: true }, config).keys).filter(([, v]) => v === 'c').map(([k]) => k));
  // VelocityCounters asks for everything since a time; a counter key starts with its seed, which says where the window ends
  const boundOf = (key, sinceMs) => { const c = plan[key.slice(0, key.indexOf(':'))]; return { untilMs: sinceMs + c.windowMinutes * 60000, once: once.has(c.member), cap: limits.cap }; };
  const bounded = {
    addAndCount: (key, member, tsMs, o) => store.addAndCount(key, member, tsMs, { ...o, bound: boundOf(key, tsMs - o.windowMs) }),
    count: (key, sinceMs) => store.count(key, sinceMs, boundOf(key, sinceMs))
  };
  // a value can be both a key (scoped) and a member (as it is), so the keys get names of their own
  const seeds = Object.fromEntries(Object.entries(plan).map(([id, c]) => [id, { ...c, key: `${KEY}${c.key}`, minDistinct: 1 }]));
  const velocity = new VelocityCounters({ store: bounded, config: { counters: limits, seeds } });
  return {
    /** Counts one checkout (a kya_behaviour row); the same one twice counts once. `outOfTime`: counts are missing because of when it
     *  came. One from the future is not even counted: every later checkout would seem to come late. */
    async observe(row) {
      const lagMs = clock() - Date.parse(row.ts);
      if (lagMs < -lateEventMs) return { status: 'ok', reason: null, capped: false, outOfTime: true, counts: {} };
      const { keys, small } = counterInputOf(row, config);
      const scoped = Object.fromEntries(Object.values(plan).filter(c => keys[c.key]).map(c => [`${KEY}${c.key}`, `${scopeOf(row.runId)}|${keys[c.key]}`]));
      const { status, reason, counts } = await velocity.observe({ ts: row.ts, small, keys: { ...keys, ...scoped } });
      const isCapped = (n) => n >= limits.cap;
      if (status === 'ok' && lagMs > lateEventMs) return { status, reason, capped: false, outOfTime: true, counts: {} };
      return { status, reason, capped: Object.values(counts).some(isCapped), outOfTime: Object.values(counts).some(n => n === null || n === undefined), counts: Object.fromEntries(Object.entries(counts).map(([id, n]) => [id, isCapped(n) ? null : n])) };
    }
  };
}
