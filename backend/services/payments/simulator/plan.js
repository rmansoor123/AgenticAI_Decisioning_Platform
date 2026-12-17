// backend/services/payments/simulator/plan.js
/**
 * One simulator run as a pure, seeded plan (R4, ruling 13): actors, benign traffic with lookalikes, the six patterns, issuer
 * results and ground-truth labels. Same (seed, runId, key, merchants as a set, buyers, anchor, minutes, historyDays,
 * patterns, atoLinked, disputes) -> identical plan; P3 adds `disputes`, planned after finalize from their own random stream. Simulated time ("compressed clock"): history is backdated before a live window
 * that ends at the anchor; the runner produces everything at once in ts order. Nothing here touches the database or Kafka.
 */
import { createRng } from '../../ato/simulator/rng.js';
import { RUN_ID_RE, ENTITY_ID_RE, CHECKOUT_TOPIC } from '../constants.js';
import { NETWORK_TYPES } from '../../../agents/core/payment-risk/vocabulary.js';
import { COUNTRY_RE, IPV4_RE } from '../../../agents/core/payment-risk/event-schema.js';
import { IpAllocator } from './ip-pool.js';
import { PlanBuilder } from './plan-builder.js';
import { planDisputes } from './disputes.js';
import { buildWorld } from './world.js';
import { planBenign } from './benign.js';
import { PATTERN_IMPL } from './patterns.js';
import { PATTERNS } from './ground-truth-store.js';
import { MIN, DAY, iso } from './catalog.js';

export { PATTERNS };
export const MIN_BUYERS_WITH_PATTERNS = 40;
export const LIMITS = Object.freeze({ buyers: [5, 1000], minutes: [30, 240], historyDays: [1, 30] });
const fail = (code) => { throw Object.assign(new Error(code), { code }); };
const inRange = (v, [lo, hi]) => Number.isInteger(v) && v >= lo && v <= hi;

export function planRun({ runId, seed, hasher, merchants, buyers = 150, anchorMs, minutes = 60, historyDays = 14, patterns = PATTERNS, atoLinked = [], disputes = true }) {
  if (!RUN_ID_RE.test(String(runId))) fail('invalid_run_id');
  if (!Number.isInteger(seed) || seed < 0) fail('invalid_seed');
  if (typeof hasher?.hash !== 'function') fail('hash_key_missing');
  if (!Array.isArray(merchants) || !merchants.length || !merchants.every(m => ENTITY_ID_RE.test(String(m)))) fail('no_merchants');
  if (!inRange(buyers, LIMITS.buyers) || !inRange(minutes, LIMITS.minutes) || !inRange(historyDays, LIMITS.historyDays) || !Number.isFinite(anchorMs)) fail('invalid_size');
  if (!Array.isArray(patterns) || patterns.some(p => !PATTERNS.includes(p))) fail('unknown_pattern');
  if (patterns.length && buyers < MIN_BUYERS_WITH_PATTERNS) fail('not_enough_buyers');
  if (!Array.isArray(atoLinked) || !atoLinked.every(l => IPV4_RE.test(String(l?.ip)) && (l.networkType === null || l.networkType === undefined || NETWORK_TYPES.includes(l.networkType)) && (l.country === null || l.country === undefined || COUNTRY_RE.test(String(l.country))))) fail('invalid_ato_linkage');
  const windows = { historyFrom: anchorMs - minutes * MIN - historyDays * DAY, liveFrom: anchorMs - minutes * MIN, anchor: anchorMs };
  const b = new PlanBuilder({ runId });
  const alloc = new IpAllocator();
  const world = buildWorld({ runId, seed, hasher, count: buyers, windows, alloc });
  const base = { b, world, windows, alloc, hasher, runId, merchants: [...new Set(merchants)].sort(), atoLinked: atoLinked.map(l => ({ ip: l.ip, networkType: l.networkType ?? null, country: l.country ?? null })) };
  planBenign({ ...base, rng: createRng(`${seed}:benign`) });
  const done = [];
  const skipped = [];
  for (const p of PATTERNS) {
    if (!patterns.includes(p)) continue;
    const r = PATTERN_IMPL[p]({ ...base, rng: createRng(`${seed}:${p}`) });
    if (r?.skipped) skipped.push({ pattern: p, reason: r.skipped }); else done.push(p);
  }
  const { events, labels, checkouts } = b.finalize();
  return {
    runId, seed, windows: { historyFrom: iso(windows.historyFrom), liveFrom: iso(windows.liveFrom), anchor: iso(windows.anchor) },
    events, labels, disputes: disputes ? planDisputes({ runId, seed, checkouts, labels }) : [], patterns: done, skipped,
    actors: world.buyers.map(x => ({ buyerId: x.buyerId, persona: x.persona })),
    counts: { buyers, checkouts: events.filter(e => e.topic === CHECKOUT_TOPIC).length, events: events.length, labels: labels.length }
  };
}
