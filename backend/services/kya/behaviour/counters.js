// backend/services/kya/behaviour/counters.js — the live counts behind the behaviour features (plan K3 Task 4): the core's
// counterPlan on the domain-neutral VelocityCounters, one Redis sorted set per count, under its own prefix. Every key starts with
// the run it belongs to (`sim:<runId>` or `live`), so a simulated run never changes a live count, also not that of an agent or a
// principal. Keys and members are ids and keyed hashes. The sets keep the newest `cap` members: a count that reaches the cap may be
// too low, so it is missing (null), never wrong. The hits of VelocityCounters are not used. Never throws: { status, reason, counts }.
// Events of several partitions arrive out of order. A count ends at the event's own time, as in the core's countsOfRows; where the set
// can no longer tell (boundedCount), it is missing. Of an event that comes late, older ones may be on their way too, which no
// set can show: it is counted, for those after it, and gets no counts. A late event also says that the stream is catching up, and then
// an event that is on time may be ahead of older ones: for LATE_EVENT_MS after any late event, and after a start until events have been
// on time for that long, nobody gets counts.
// A producer whose clock is more than LATE_EVENT_MS behind makes every one of its events a late one, so it withholds everybody's counts
// for as long as it sends: lateEvents() keeps growing (`lateEvents` in the status) and nothing else shows it.
// What stays possible, without any mark: a count that is too low because a partition lags and none of its events came in the last
// minute; because a checkout was never observed or is from the future; because an earlier checkout could not be counted (a store
// error, a timeout, the in-flight limit: that one says counters_unavailable, the ones after it say nothing); or because Redis lost data. Too low a count of all checkouts can make a share, and so
// the behaviour risk, too HIGH; what that adds to a score is bounded by the points of the overlay. A count is never too high.
import { VelocityCounters } from '../../../agents/core/payment-risk/velocity-counters.js';
import { counterInputOf, counterPlan } from '../../../agents/core/agent-identity/behaviour-features.js';
import { RedisCounterStore } from '../../ato/campaigns/redis-counter-store.js';
import { SIM_RUN_ID_RE } from '../constants.js';

export const KYA_COUNTER_PREFIX = 'kya:beh:v1';
/** `cap` is far above the checkouts one operator makes in a day; `timeoutMs` leaves room for the row inside the observer's 80 ms. */
export const COUNTER_LIMITS = Object.freeze({ timeoutMs: 50, maxInFlight: 32, cap: 50000, ttlSlackMinutes: 60 });
/** An event further than this from now, either way, gets no counts. One that is late by more withholds those of all others for as long. */
export const LATE_EVENT_MS = 60000;
const KEY = 'key:';

export const scopeOf = (runId) => (runId ? `sim:${runId}` : 'live');
/** For SCAN: every counter key of one simulator run, and no other. */
export function runKeysPattern(runId) {
  if (typeof runId !== 'string' || !SIM_RUN_ID_RE.test(runId)) throw Object.assign(new Error('run_id_invalid'), { code: 'run_id_invalid' });
  return `${KYA_COUNTER_PREFIX}:*:${scopeOf(runId)}|*`;
}
export const createRedisBehaviourStore = ({ getRedis, isAvailable }) => new RedisCounterStore({ getRedis, isAvailable, prefix: KYA_COUNTER_PREFIX });

/** `settled`: the stream is known to have nothing older on its way at the start (the offline replay, tests). */
export function createBehaviourCounters({ store, config, limits = COUNTER_LIMITS, clock = Date.now, lateEventMs = LATE_EVENT_MS, settled = false }) {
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
  /** From when on counts are given; null before the first event that is on time. One state for all operators and runs: they share the
   *  partitions. */
  let trustedFrom = settled ? -Infinity : null;
  let seen = settled;
  let late = 0;
  const catchingUp = () => trustedFrom === null || clock() < trustedFrom;
  function arrived(ts) {
    const lagMs = clock() - Date.parse(ts);
    if (Number.isNaN(lagMs)) return;
    seen = true;
    if (lagMs > lateEventMs) { late++; if (trustedFrom !== null) trustedFrom = clock() + lateEventMs; } else if (lagMs >= -lateEventMs) trustedFrom ??= clock() + lateEventMs;
  }
  return {
    /** Tells of an event that observe() will not see. Once per event: a late one that is told again (a redelivery) starts the minute
     *  again for everybody. */
    arrived,
    /** Whether an event that is on time gets no counts now. */
    catchingUp,
    /** Whether no event at all has come since the start. */
    waiting: () => !seen,
    /** How many events came more than LATE_EVENT_MS late. */
    lateEvents: () => late,
    /** Counts one checkout (a kya_behaviour row) and tells of it; the same one twice counts once. `outOfTime`: counts are missing because of when it
     *  came; `catchingUp`: because of the state of the stream, not of its own time. One from the future is not even counted: every
     *  later checkout would seem to come late. */
    async observe(row) {
      arrived(row.ts);
      const lagMs = clock() - Date.parse(row.ts);
      const behind = lagMs <= lateEventMs && catchingUp();
      if (lagMs < -lateEventMs) return { status: 'ok', reason: null, capped: false, outOfTime: true, counts: {} };
      const { keys, small } = counterInputOf(row, config);
      const scoped = Object.fromEntries(Object.values(plan).filter(c => keys[c.key]).map(c => [`${KEY}${c.key}`, `${scopeOf(row.runId)}|${keys[c.key]}`]));
      const { status, reason, counts } = await velocity.observe({ ts: row.ts, small, keys: { ...keys, ...scoped } });
      const isCapped = (n) => n >= limits.cap;
      if (status === 'ok' && (behind || lagMs > lateEventMs)) return { status, reason, capped: false, outOfTime: true, ...(behind ? { catchingUp: true } : {}), counts: {} };
      return { status, reason, capped: Object.values(counts).some(isCapped), outOfTime: Object.values(counts).some(n => n === null || n === undefined), counts: Object.fromEntries(Object.entries(counts).map(([id, n]) => [id, isCapped(n) ? null : n])) };
    }
  };
}
