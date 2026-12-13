// backend/services/ato/simulator/scheduler.js
/** Optional low-rate simulator (R10; off unless ATO_SIMULATOR_SCHEDULE=true). One persistent run SCHED-<worldSeed> on
 *  10 sellers: the first tick provisions them with 7 days of history; later ticks publish only the last interval of
 *  simulated time (30% chance of one campaign). planRun needs >= 6 history days (Task 8 M3), so a later tick plans with
 *  that floor and keeps the live window: events at or after liveFrom plus every labelled event (campaign prompts can
 *  lead liveFrom by seconds), so labels never reference an event that was not produced. Capped per tick; never throws
 *  into the gateway; stops itself without migration 022.
 *  The gateway injects this module into startAtoServices (boot is a label-wall detection entry point and must not reach
 *  the ground-truth module, even transitively). */
import { IdentityStore } from '../identity-store.js';
import { isMissingAtoTable } from '../tables.js';
import { errorCode } from '../ingestion.js';
import { SCHEDULER_MIN_INTERVAL_MS } from '../constants.js';
import { planRun, CAMPAIGN_TYPES, MIN_SELLERS_WITH_CAMPAIGNS } from './plan.js';
import { reputationFor } from './ip-pool.js';
import { selectSellers, writeRun } from './runner.js';
import { createRng, hashInt } from './rng.js';

export const SCHED_SELLERS = 10;
export const FIRST_TICK_MAX_EVENTS = 3000;
export const TICK_MAX_EVENTS = 500;
export const MIN_INTERVAL_MS = SCHEDULER_MIN_INTERVAL_MS;
const FIRST_HISTORY_DAYS = 7;
const PLAN_HISTORY_FLOOR_DAYS = 6;
const MIN = 60e3;
const compact = (ms) => new Date(ms).toISOString().replace(/[-:]/g, '').slice(0, 13);

/** A later tick's plan cut to its live window (see the header); IP reputation recomputed for the kept events. */
function liveWindowOnly(plan) {
  const labelled = new Set(plan.labels.flatMap(l => l.eventIds));
  const events = plan.events.filter(e => e.ts >= plan.windows.liveFrom || labelled.has(e.eventId));
  const ipReputation = [...new Set(events.map(e => e.ip).filter(Boolean))].sort().map(reputationFor).filter(Boolean);
  return { ...plan, events, ipReputation };
}

export async function runScheduledTick({ getDb, produce, worldSeed, nowMs, intervalMs = MIN_INTERVAL_MS }) {
  const runId = `SCHED-${worldSeed}`;
  const existing = await new IdentityStore({ getDb }).listByRun(runId);
  const first = existing.length === 0;
  const sellers = first ? await selectSellers({ getDb, count: SCHED_SELLERS, seed: worldSeed }) : existing.map(i => ({ sellerId: i.sellerId, country: i.country ?? null }));
  const anchorMs = Math.floor(nowMs / MIN) * MIN;
  const idPrefix = `${runId}-${compact(anchorMs)}`;
  const rng = createRng(`sched:${worldSeed}:${anchorMs}`);
  const campaigns = sellers.length >= MIN_SELLERS_WITH_CAMPAIGNS && rng.chance(0.3) ? [rng.pick(CAMPAIGN_TYPES)] : [];
  const minutes = Math.min(240, Math.max(30, Math.round(intervalMs / MIN)));
  const planned = planRun({ runId, idPrefix, seed: hashInt(idPrefix), worldSeed, sellers, anchorMs, minutes, historyDays: first ? FIRST_HISTORY_DAYS : PLAN_HISTORY_FLOOR_DAYS, campaigns });
  const plan = first ? planned : liveWindowOnly(planned);
  const cap = first ? FIRST_TICK_MAX_EVENTS : TICK_MAX_EVENTS;
  if (plan.events.length > cap) throw Object.assign(new Error(`scheduled plan has ${plan.events.length} events (cap ${cap})`), { code: 'event_cap' });
  const { produced } = await writeRun({ plan, getDb, produce, provision: first });
  return { runId, idPrefix, produced, campaigns: plan.campaigns.map(c => c.type), first };
}

/** Timers (unref'd) run `tick` every intervalMs, first after initialDelayMs; ticks never overlap. stop() clears the
 *  timers and resolves once an in-flight tick has settled. A tick error is logged by code only (no message, no PII). */
export function startAtoSimulatorSchedule({ tick, intervalMs = MIN_INTERVAL_MS, initialDelayMs = 120_000, log = (m) => console.warn(m) }) {
  const state = { enabled: true, intervalMs, ticks: 0, lastTickAt: null, lastProduced: null, lastError: null };
  let running = null;
  let stopped = false;
  const run = () => {
    if (running) return running;
    if (stopped) return Promise.resolve();
    running = (async () => {
      const r = await tick();
      Object.assign(state, { ticks: state.ticks + 1, lastTickAt: new Date().toISOString(), lastProduced: r.produced, lastError: null });
      log(`[ato] simulator tick ${r.idPrefix}: ${r.produced} events${r.campaigns.length ? ` (campaign ${r.campaigns.join(',')})` : ''}`);
    })().catch((err) => {
      state.lastError = errorCode(err);
      if (isMissingAtoTable(err)) { log('[ato] simulator schedule disabled: apply migration 022'); halt(); return; }
      log(`[ato] simulator tick failed: ${errorCode(err)}`);
    }).finally(() => { running = null; });
    return running;
  };
  const timer = setInterval(run, intervalMs);
  timer.unref?.();
  const firstTimer = setTimeout(run, initialDelayMs);
  firstTimer.unref?.();
  function halt() { stopped = true; state.enabled = false; clearInterval(timer); clearTimeout(firstTimer); }
  async function stop() {
    halt();
    if (running) await running;
  }
  return { run, stop, status: () => ({ ...state }) };
}
