// backend/services/ato/boot.js
/**
 * Starts ATO-1 inside the gateway (R4). Never throws and never blocks boot: ATO_INGESTION=false, migration 022 missing,
 * a database failure, Kafka unavailable (the streaming factory silently falls back to the in-process engine: ATO
 * refuses it) or a start error leave ingestion OFF with a reason that GET /api/ato/security/status reports.
 * Reasons carry codes only (never error messages): no PII, no secrets.
 * m8: the ingestion module (and with it the weights/features config validated at its load) is imported lazily inside
 * start's try, never statically, so a missing or malformed scoring config leaves ingestion OFF with
 * reason weights_invalid:<code> and the gateway still boots.
 * A second start while ingestion runs (or while a start is in flight) is a no-op returning the same runtime.
 * stopAtoServices() awaits ingestion stop() for at most timeoutMs, then logs a code and lets shutdown continue.
 * The optional simulator schedule (R10) is off unless ATO_SIMULATOR_SCHEDULE=true and needs ingestion on. The gateway
 * injects it (startSchedule, runTick from simulator/scheduler.js): boot is a label-wall detection entry point and must
 * not reach the ground-truth module, even transitively. A scheduler start failure is reported, never thrown.
 * ATO-2 prevention (plan ATO-2 ruling 6) starts after ingestion, lazily loaded (`./prevention.js`, never a static import:
 * it validates the kill-chain and action-rule configs at load), and is failure-isolated: it needs ingestion and migration
 * 023, and any failure leaves it OFF with a code-only reason (ingestion_off | disabled_by_env | migration_023_missing |
 * db_probe_failed:<code> | config_invalid:<code> | start_failed:<code> | stopped) while ingestion and scoring continue
 * unchanged. Policy modes, the kill switch (the real SafetyControls) and the audit log are read live from the injected
 * safety runtime getter. stopAtoServices() stops it after ingestion (no new events), within the same timeoutMs cap.
 * The grey-zone reviewer (Task 9) comes from an injected createReviewer, else from getReviewAgent (the gateway passes the
 * ATO agent getter) through review.js createGreyZoneReviewer (lazily loaded); a reviewer factory failure leaves
 * prevention on without review (`[ato] grey-zone review OFF: <code>`).
 */
import { isMissingAtoTable } from './tables.js';
import { AUTH_TOPIC, INGESTION_GROUP, DEFAULT_WORLD_SEED, SCHEDULER_MIN_INTERVAL_MS, errorCode } from './constants.js';
import { getAtoRuntime, setAtoRuntime } from './runtime.js';

export const STOP_TIMEOUT_MS = 5000;
let pending = null;

export function startAtoServices(opts = {}) {
  const running = getAtoRuntime();
  if (running?.ingestion) return Promise.resolve(running);
  if (!pending) pending = start(opts).finally(() => { pending = null; });
  return pending;
}

const loadIngestionModule = () => import('./ingestion.js');
const loadPreventionModule = () => import('./prevention.js');

/** The ingestion factory: the injected one, else createAtoIngestion from the lazily loaded module. null (ingestion OFF,
 *  reason weights_invalid:<code>) when loading fails: the scoring config is validated at that module's load. */
async function ingestionFactory(createIngestion, loadIngestion, off) {
  if (createIngestion) return createIngestion;
  try {
    const create = (await loadIngestion())?.createAtoIngestion;
    if (typeof create !== 'function') throw Object.assign(new Error('ingestion module has no createAtoIngestion'), { code: 'ingestion_module_invalid' });
    return create;
  } catch (err) {
    off(`weights_invalid:${errorCode(err)}`);
    return null;
  }
}

async function start({ env = process.env, getDb, getStreaming, getStreamingBackendType, createIngestion = null, loadIngestion = loadIngestionModule, startSchedule = null, runTick = null, getSafetyRuntime = null, createReviewer = null, getReviewAgent = null, loadPrevention = loadPreventionModule, now = Date.now, log = console.log }) {
  const runtime = { ingestion: null, streaming: null, ingestionStatus: { enabled: false, reason: null }, scheduler: null, schedulerStatus: { enabled: false, reason: 'disabled_by_env' }, prevention: null, preventionStatus: { enabled: false, reason: 'ingestion_off' } };
  const off = (reason) => { runtime.ingestionStatus = { enabled: false, reason }; };
  try {
    if (String(env.ATO_INGESTION ?? 'true').toLowerCase() === 'false') off('disabled_by_env');
    else {
      let probeFailed = false;
      try { await getDb().count('auth_events'); } catch (err) { probeFailed = true; off(isMissingAtoTable(err) ? 'migration_022_missing' : `db_probe_failed:${errorCode(err)}`); }
      if (!probeFailed) {
        const streaming = await getStreaming();
        if (getStreamingBackendType() !== 'kafka') off('kafka_unavailable');
        else {
          const create = await ingestionFactory(createIngestion, loadIngestion, off);
          if (create) await startIngestion(runtime, create({ getDb }), streaming);
        }
      }
    }
  } catch (err) {
    runtime.ingestion = null;
    off(`start_failed:${errorCode(err)}`);
  }
  log(runtime.ingestionStatus.enabled ? `[ato] ingestion on (Kafka ${AUTH_TOPIC}, group ${INGESTION_GROUP})` : `[ato] ingestion OFF: ${runtime.ingestionStatus.reason}`);
  await attachPrevention(runtime, { env, getDb, getSafetyRuntime, createReviewer, getReviewAgent, loadPrevention, log });
  startScheduler(runtime, { env, getDb, startSchedule, runTick, now, log });
  setAtoRuntime(runtime);
  return runtime;
}

/** Starts the ingestion; a start failure stops the half-started ingestion (best effort) and rethrows (start_failed). */
async function startIngestion(runtime, ingestion, streaming) {
  try {
    await ingestion.start({ streaming });
  } catch (err) {
    try { await ingestion.stop?.(); } catch { /* cleanup is best effort; the start error is what we report */ }
    throw err;
  }
  runtime.ingestion = ingestion;
  runtime.streaming = streaming;
  runtime.ingestionStatus = { enabled: true, reason: null };
}

/** Plan ATO-2 ruling 6: prevention needs ingestion and migration 023; any failure leaves it OFF with a code-only reason.
 *  The safety runtime is read at call time (never captured): before the safety bootstrap there is no registry (shadow
 *  fallback) and no controls (the executor counts null controls with a registry as kill switch ON). */
async function attachPrevention(runtime, { env, getDb, getSafetyRuntime, createReviewer, getReviewAgent, loadPrevention, log }) {
  const off = (reason) => {
    runtime.prevention = null;
    runtime.preventionStatus = { enabled: false, reason };
    log(`[ato] prevention OFF: ${reason}`);
  };
  if (!runtime.ingestion) { runtime.preventionStatus = { enabled: false, reason: 'ingestion_off' }; return; }
  if (String(env.ATO_PREVENTION ?? 'true').toLowerCase() === 'false') return off('disabled_by_env');
  try { await getDb().count('ato_actions'); } catch (err) { return off(isMissingAtoTable(err) ? 'migration_023_missing' : `db_probe_failed:${errorCode(err)}`); }
  let mod;
  try {
    mod = await loadPrevention();
    if (typeof mod?.createAtoPrevention !== 'function') throw Object.assign(new Error('prevention module has no createAtoPrevention'), { code: 'prevention_module_invalid' });
  } catch (err) { return off(`config_invalid:${errorCode(err)}`); }
  let prevention = null;
  try {
    const safety = () => { try { return (typeof getSafetyRuntime === 'function' ? getSafetyRuntime() : null) ?? null; } catch { return null; } };
    // Grey-zone review (Task 9): the injected factory, else the default one over getReviewAgent (lazily loaded). A factory
    // failure leaves prevention on without review (decisions on the score alone), reported by code only.
    const factory = typeof createReviewer === 'function' ? createReviewer
      : typeof getReviewAgent === 'function' ? async ({ env: e, log: l }) => (await import('./review.js')).createGreyZoneReviewer({ env: e, getAgent: getReviewAgent, log: l })
      : null;
    let reviewer = null;
    if (factory) {
      try { reviewer = await factory({ env, getSafetyRuntime: safety, log }); } catch (err) { log(`[ato] grey-zone review OFF: ${errorCode(err)}`); }
    }
    prevention = mod.createAtoPrevention({
      getDb, reviewer, log,
      getRegistry: () => safety()?.registry ?? null,
      getAudit: () => safety()?.audit ?? null,
      getControls: () => safety()?.controls ?? null
    });
    prevention.start();
    runtime.ingestion.setPrevention?.(prevention);
    runtime.prevention = prevention;
    runtime.preventionStatus = { enabled: true, reason: null };
    log(safety()?.registry ? '[ato] prevention on (policy modes from the registry)' : '[ato] prevention on (no policy registry: shadow fallback, nothing is applied)');
  } catch (err) {
    if (prevention) { try { await prevention.stop?.({ timeoutMs: 1000 }); } catch { /* best effort */ } }
    runtime.ingestion.setPrevention?.(null);
    off(`start_failed:${errorCode(err)}`);
  }
}

/** F4: inside its own try — a failure leaves ingestion as it is and reports start_failed:<code>; never throws into boot. */
function startScheduler(runtime, { env, getDb, startSchedule, runTick, now, log }) {
  if (String(env.ATO_SIMULATOR_SCHEDULE ?? 'false').toLowerCase() !== 'true') return;
  if (!runtime.ingestionStatus.enabled) { runtime.schedulerStatus = { enabled: false, reason: 'ingestion_off' }; return; }
  if (typeof startSchedule !== 'function' || typeof runTick !== 'function') { runtime.schedulerStatus = { enabled: false, reason: 'scheduler_unavailable' }; return; }
  try {
    const intervalMs = Math.max(SCHEDULER_MIN_INTERVAL_MS, Number(env.ATO_SIMULATOR_INTERVAL_MS) || SCHEDULER_MIN_INTERVAL_MS);
    const seedEnv = Number(env.ATO_SIMULATOR_WORLD_SEED);
    const worldSeed = env.ATO_SIMULATOR_WORLD_SEED && Number.isInteger(seedEnv) ? seedEnv : DEFAULT_WORLD_SEED;
    const streaming = runtime.streaming;
    runtime.scheduler = startSchedule({ intervalMs, tick: () => runTick({ getDb, produce: (t, k, v) => streaming.produce(t, k, v), worldSeed, nowMs: now(), intervalMs }) });
    runtime.schedulerStatus = { enabled: true, reason: null, intervalMs, worldSeed };
    log(`[ato] simulator schedule on: every ${Math.round(intervalMs / 60000)} min, run SCHED-${worldSeed}`);
  } catch (err) {
    runtime.scheduler = null;
    runtime.schedulerStatus = { enabled: false, reason: `start_failed:${errorCode(err)}` };
    log(`[ato] simulator schedule OFF: ${runtime.schedulerStatus.reason}`);
  }
}

/** Shutdown: stops the simulator schedule (awaiting an in-flight tick), then awaits ingestion stop() (which waits for an
 *  in-flight poll), then prevention stop() (reviewer drain + final rollup flush), all within timeoutMs. Never throws.
 *  Resolves 'stopped' | 'timeout' | 'error' | 'idle'. The runtime is kept with ingestion OFF (reason 'stopped'). */
export async function stopAtoServices({ timeoutMs = STOP_TIMEOUT_MS, log = console.log } = {}) {
  const deadline = Date.now() + timeoutMs;   // one shared budget: prevention gets only what the earlier steps left
  let timer;
  const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve('timeout'), timeoutMs); timer.unref?.(); });
  try {
    // A start still in flight (e.g. SIGTERM during boot) is awaited within the same bound, so the ingestion it is about
    // to install is stopped too instead of surviving shutdown.
    if (pending && (await Promise.race([pending.then(() => 'started'), timeout])) === 'timeout') {
      log('[ato] ingestion stop: stop_timeout');
      return 'timeout';
    }
    const runtime = getAtoRuntime();
    // The scheduler first (it produces through the ingestion's engine); its stop resolves once an in-flight tick settled.
    const scheduler = runtime?.scheduler;
    if (scheduler) {
      runtime.scheduler = null;
      runtime.schedulerStatus = { enabled: false, reason: 'stopped' };
      // On timeout ingestion stop() is still started below (its race then reports 'timeout' at once).
      if ((await Promise.race([Promise.resolve(scheduler.stop?.()).then(() => 'stopped'), timeout])) === 'timeout') log('[ato] simulator stop: stop_timeout');
    }
    const ingestion = runtime?.ingestion;
    if (!ingestion) return 'idle';
    runtime.ingestion = null;
    runtime.ingestionStatus = { enabled: false, reason: 'stopped' };
    let result = await Promise.race([Promise.resolve(ingestion.stop()).then(() => 'stopped'), timeout]);
    if (result === 'timeout') log('[ato] ingestion stop: stop_timeout');
    // Prevention after ingestion (no new events): drains the reviewer and in-flight decisions, then flushes the
    // would-have audit rollup. On an earlier timeout its race reports 'timeout' at once (the shared cap).
    const prevention = runtime.prevention;
    if (prevention) {
      runtime.prevention = null;
      runtime.preventionStatus = { enabled: false, reason: 'stopped' };
      const left = Math.max(0, deadline - Date.now());
      const p = await Promise.race([Promise.resolve().then(() => prevention.stop({ timeoutMs: left })).then(() => 'stopped'), timeout]);
      if (p === 'timeout') { log('[ato] prevention stop: stop_timeout'); result = 'timeout'; }
    }
    return result;
  } catch (err) {
    log(`[ato] ingestion stop: ${errorCode(err)}`);
    return 'error';
  } finally {
    clearTimeout(timer);
  }
}
