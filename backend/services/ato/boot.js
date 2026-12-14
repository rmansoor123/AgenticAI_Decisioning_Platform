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
 * ATO-4 model (plan ATO-4 ruling 10): attachModel runs right after ingestion (lazily loads ./model/*, needs ingestion, a valid
 * meta.json and TRITON_URL or an injected createModelBackend); failure-isolated with a code-only reason (disabled_by_env |
 * ingestion_off | triton_url_missing | meta_invalid:<code> | start_failed:<code>). The model never changes a decision in shadow.
 * ATO-4 campaigns (plan ATO-4 rulings 13-14; amendment C-F-S1): attachCampaigns runs after attachModel. It needs ingestion
 * (setCampaigns) and ATO_INFRA_HASH_KEY (>= 32 chars, resolved by campaigns/hash-key.js; NO fallback to any other secret):
 * a missing or short key leaves it OFF with reason infra_key_missing and setCampaigns is never called, so ingestion stores
 * no keyed device / payout keys and is otherwise unaffected. Counters run on Redis (or an injected store); the graph job
 * needs migration 025 and GRAPH_BACKEND=neo4j (or an injected createGraph), else it is off with a reason while the counters
 * keep running. Neo4j is never contacted at boot (the schema is ensured on the first tick). Reasons: disabled_by_env |
 * ingestion_off | infra_key_missing | start_failed:<code> | stopped; when on, migration_025_missing |
 * graph_backend_not_neo4j | db_probe_failed:<code> (graph off) or null. campaignsStatus carries the key id when on.
 * ATO-3 attach order: ingestion -> notifications -> prevention (with the notifier) -> recovery (with the notifier, the
 * injected verifier, the live safety audit and label store) -> scheduler. Each is failure-isolated with a code-only reason
 * and lazily loaded (`./notifications/notifier.js`, `./recovery/service.js`). Notifications and recovery do not need
 * ingestion (recovery is a human action). The simulated identity verifier is injected by the gateway (createVerifier; boot
 * never imports the simulator: label wall); ATO_RECOVERY_SIM_VERIFIER=false leaves recovery on analyst attestation. When
 * both prevention and recovery run, the recovery service's orphaned case-hold backstop is hooked into the prevention hold
 * sweeper. stopAtoServices() drains and stops the notifier last, also when ingestion is off.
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
const loadNotificationsModule = () => import('./notifications/notifier.js');
const loadRecoveryModule = () => import('./recovery/service.js');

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

async function start({ env = process.env, getDb, getStreaming, getStreamingBackendType, createIngestion = null, loadIngestion = loadIngestionModule, startSchedule = null, runTick = null, getSafetyRuntime = null, createReviewer = null, getReviewAgent = null, loadPrevention = loadPreventionModule, createVerifier = null, loadNotifications = loadNotificationsModule, loadRecovery = loadRecoveryModule, loadModel = () => import('./model/model-scorer.js'), loadMeta = () => import('./model/model-meta.js'), createModelBackend = null, loadCampaigns = () => import('./campaigns/service.js'), createCounterStore = null, createGraph = null, now = Date.now, log = console.log }) {
  const runtime = {
    ingestion: null, streaming: null, ingestionStatus: { enabled: false, reason: null }, scheduler: null, schedulerStatus: { enabled: false, reason: 'disabled_by_env' }, prevention: null, preventionStatus: { enabled: false, reason: 'ingestion_off' },
    notifier: null, notificationsStatus: { enabled: false, reason: 'not_started' }, model: null, modelStatus: { enabled: false, reason: 'not_started' }, campaigns: null, campaignsStatus: { enabled: false, reason: 'not_started' }, recovery: null, recoveryStatus: { enabled: false, reason: 'not_started' }
  };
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
  await attachModel(runtime, { env, loadModel, loadMeta, createModelBackend, log });
  await attachCampaigns(runtime, { env, getDb, loadCampaigns, createCounterStore, createGraph, log });
  await attachNotifications(runtime, { env, getDb, loadNotifications, log });
  await attachPrevention(runtime, { env, getDb, getSafetyRuntime, createReviewer, getReviewAgent, loadPrevention, log });
  await attachRecovery(runtime, { env, getDb, getSafetyRuntime, createVerifier, loadRecovery, log });
  attachHoldBackstop(runtime, { log });
  startScheduler(runtime, { env, getDb, startSchedule, runTick, now, log });
  setAtoRuntime(runtime);
  return runtime;
}

/** Plan ATO-4 ruling 10: the ato-risk-v1 model step needs ingestion, a valid meta.json for this features.json and
 *  TRITON_URL (or an injected backend). Any failure leaves it OFF with a code-only reason; ingestion and scoring continue.
 *  Triton not ready at boot is not a failure: each call fails open and the breaker protects ingestion. */
async function attachModel(runtime, { env, loadModel, loadMeta, createModelBackend, log }) {
  const off = (reason) => { runtime.model = null; runtime.modelStatus = { enabled: false, reason }; log(`[ato] model OFF: ${reason}`); };
  if (String(env.ATO_MODEL ?? 'true').toLowerCase() === 'false') return off('disabled_by_env');
  if (!runtime.ingestion || typeof runtime.ingestion.setModel !== 'function') return off('ingestion_off');
  if (!createModelBackend && !env.TRITON_URL) return off('triton_url_missing');
  let meta;
  try { meta = (await loadMeta()).loadModelMeta(); } catch (err) { return off(`meta_invalid:${errorCode(err)}`); }
  try {
    const mod = await loadModel();
    const timeoutMs = Math.min(200, Math.max(5, Number(env.ATO_MODEL_TIMEOUT_MS) || 25));
    let backend;
    if (createModelBackend) backend = createModelBackend({ meta, timeoutMs });
    else {
      const { createInferenceClient } = await import('../../agents/core/account-security/inference-client.js');
      backend = mod.tritonBackend(createInferenceClient({ baseUrl: env.TRITON_URL, model: meta.modelName, output: meta.output.name, positiveIndex: meta.output.positiveIndex, timeoutMs }));
    }
    const scorer = new mod.ModelScorer({ meta, backend, timeoutMs });
    runtime.ingestion.setModel(scorer);
    runtime.model = scorer;
    runtime.modelStatus = { enabled: true, reason: null };
    let ready = false;
    try { ready = await Promise.race([Promise.resolve(backend.ready?.()).then(Boolean), new Promise(r => { const t = setTimeout(() => r(false), 1500); t.unref?.(); })]); } catch { ready = false; }
    log(`[ato] model on (${meta.version} via ${backend.kind}; shadow unless TS-ATO-MODEL is promoted; ready: ${ready ? 'yes' : 'no, calls fail open'})`);
  } catch (err) {
    runtime.ingestion?.setModel?.(null);
    off(`start_failed:${errorCode(err)}`);
  }
}

/** Plan ATO-4 rulings 13-14: campaign detection needs ingestion and the infrastructure hash key (C-F-S1). Counters run on
 *  Redis (failure-soft: Redis down -> observe answers unavailable fast); the graph job needs migration 025 and
 *  GRAPH_BACKEND=neo4j (else it is off with a reason while the counters keep running). Never in-memory in production. */
async function attachCampaigns(runtime, { env, getDb, loadCampaigns, createCounterStore, createGraph, log }) {
  const off = (reason) => { runtime.campaigns = null; runtime.campaignsStatus = { enabled: false, reason }; log(`[ato] campaign detection OFF: ${reason}`); };
  if (String(env.ATO_CAMPAIGNS ?? 'true').toLowerCase() === 'false') return off('disabled_by_env');
  if (!runtime.ingestion || typeof runtime.ingestion.setCampaigns !== 'function') return off('ingestion_off');
  let service = null;
  try {
    const { resolveInfraSecret } = await import('./campaigns/hash-key.js');
    const { secret, source, reason } = resolveInfraSecret(env);
    if (!secret) return off(reason);   // infra_key_missing: never derived from another secret; the key is never logged
    const mod = await loadCampaigns();
    let storeReason = null;
    try { await getDb().count('ato_campaigns'); } catch (err) { storeReason = isMissingAtoTable(err) ? 'migration_025_missing' : `db_probe_failed:${errorCode(err)}`; }
    let counterStore = createCounterStore?.() ?? null;
    if (!counterStore) {
      const [{ RedisCounterStore }, redis] = await Promise.all([import('./campaigns/redis-counter-store.js'), import('../../shared/common/redis-client.js')]);
      counterStore = new RedisCounterStore({ getRedis: redis.getRedisClient, isAvailable: redis.isRedisAvailable });
    }
    let graph = null;
    if (!storeReason) {
      if (createGraph) graph = createGraph();
      else if (String(env.GRAPH_BACKEND ?? '').toLowerCase() === 'neo4j') {
        const [{ Neo4jCampaignGraph }, client] = await Promise.all([import('./campaigns/neo4j-graph.js'), import('../../graph/neo4j-client.js')]);
        graph = new Neo4jCampaignGraph({ getDriver: client.getNeo4jDriver, timeoutMs: mod.CAMPAIGN_CONFIG?.graph?.timeoutMs });
      } else storeReason = 'graph_backend_not_neo4j';
    }
    service = mod.createCampaignService({ getDb, secret, counterStore, graph, withStore: !storeReason, log });
    await service.start();
    runtime.ingestion.setCampaigns(service);
    runtime.campaigns = service;
    runtime.campaignsStatus = { enabled: true, reason: storeReason, keyId: service.hasher.keyId };
    log(`[ato] campaign detection on (counters ${createCounterStore ? 'injected' : 'redis'}, graph ${graph ? graph.kind : `off: ${storeReason}`}, key ${source} id ${service.hasher.keyId}; boost changes would-have records only while ATO policies are shadow)`);
  } catch (err) {
    if (service) {
      try { await service.stop({ timeoutMs: 500 }); } catch { /* best effort */ }
      runtime.ingestion?.setCampaigns?.(null);   // a service may have been wired before the failure
    }
    off(`start_failed:${errorCode(err)}`);
  }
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
      getDb, reviewer, log, notifier: runtime.notifier,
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

/** Plan ATO-3 (R7): seller notifications need migration 024; SMTP from env (Mailpit 127.0.0.1:1025 by default). Failure
 *  leaves them OFF with a code-only reason; ingestion, prevention and recovery continue (recovery steps then send nothing). */
async function attachNotifications(runtime, { env, getDb, loadNotifications, log }) {
  const off = (reason) => { runtime.notifier = null; runtime.notificationsStatus = { enabled: false, reason }; log(`[ato] notifications OFF: ${reason}`); };
  if (String(env.ATO_NOTIFICATIONS ?? 'true').toLowerCase() === 'false') return off('disabled_by_env');
  try { await getDb().count('seller_notifications'); } catch (err) { return off(isMissingAtoTable(err) ? 'migration_024_missing' : `db_probe_failed:${errorCode(err)}`); }
  try {
    const mod = await loadNotifications();
    if (typeof mod?.createSellerNotifier !== 'function') throw Object.assign(new Error('notifier module has no createSellerNotifier'), { code: 'notifier_module_invalid' });
    const notifier = await mod.createSellerNotifier({ getDb, env, log });
    runtime.notifier = notifier;
    runtime.notificationsStatus = { enabled: true, reason: null };
    runtime.ingestion?.setNotifier?.(notifier);
    log(`[ato] notifications on (smtp ${notifier.smtp?.host ?? '?'}:${notifier.smtp?.port ?? '?'})`);
  } catch (err) {
    off(`start_failed:${errorCode(err)}`);
  }
}

/** Plan ATO-3: analyst recovery. Needs migrations 022 + 023 (identities, holds). The simulated verifier comes from the
 *  gateway (createVerifier; boot never imports the simulator: label wall) unless ATO_RECOVERY_SIM_VERIFIER=false. */
async function attachRecovery(runtime, { env, getDb, getSafetyRuntime, createVerifier, loadRecovery, log }) {
  const off = (reason) => { runtime.recovery = null; runtime.recoveryStatus = { enabled: false, reason }; log(`[ato] recovery OFF: ${reason}`); };
  if (String(env.ATO_RECOVERY ?? 'true').toLowerCase() === 'false') return off('disabled_by_env');
  try { await getDb().count('seller_identities'); await getDb().count('ato_payout_holds'); } catch (err) { return off(isMissingAtoTable(err) ? 'migration_missing' : `db_probe_failed:${errorCode(err)}`); }
  try {
    const mod = await loadRecovery();
    if (typeof mod?.createRecoveryService !== 'function') throw Object.assign(new Error('recovery module has no createRecoveryService'), { code: 'recovery_module_invalid' });
    let verifier = null;
    if (String(env.ATO_RECOVERY_SIM_VERIFIER ?? 'true').toLowerCase() !== 'false' && typeof createVerifier === 'function') {
      try { verifier = createVerifier({ getDb }) ?? null; } catch (err) { log(`[ato] recovery verifier OFF: ${errorCode(err)}`); }
    }
    const safety = () => { try { return (typeof getSafetyRuntime === 'function' ? getSafetyRuntime() : null) ?? null; } catch { return null; } };
    runtime.recovery = mod.createRecoveryService({ getDb, notifier: runtime.notifier, verifier, getAudit: () => safety()?.audit ?? null, getLabelStore: () => safety()?.labelStore ?? null, log });
    runtime.recoveryStatus = { enabled: true, reason: null, verifier: verifier ? 'simulated' : 'none' };
    log(`[ato] recovery on (verifier: ${verifier ? 'simulated identities only' : 'none, analyst attestation'})`);
  } catch (err) {
    off(`start_failed:${errorCode(err)}`);
  }
}

/** Plan ATO-3 ruling 5 backstop: the prevention hold sweeper also releases HELD case-bound holds whose case is missing or
 *  terminal (accounts still RECOVERING keep theirs). The recovery service's readers throw on read errors (fail closed). */
function attachHoldBackstop(runtime, { log }) {
  if (!runtime.prevention || !runtime.recovery || typeof runtime.prevention.setHoldBackstop !== 'function') return;
  try {
    runtime.prevention.setHoldBackstop(() => {
      const recovery = runtime.recovery;
      return recovery ? recovery.releaseOrphanedHolds() : undefined;
    });
  } catch (err) { log(`[ato] hold backstop OFF: ${errorCode(err)}`); }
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

/** Drains the notifier (bounded by the shared deadline) and stops it. null when there is no notifier. Never throws. */
async function stopNotifier(runtime, { deadline, timeout, log }) {
  const notifier = runtime?.notifier;
  if (!notifier) return null;
  runtime.notifier = null;
  runtime.notificationsStatus = { enabled: false, reason: 'stopped' };
  let r = 'stopped';
  try {
    const left = Math.max(0, deadline - Date.now());
    r = await Promise.race([Promise.resolve().then(() => notifier.drain({ timeoutMs: left })).then(() => 'stopped'), timeout]);
    if (r === 'timeout') log('[ato] notifications stop: stop_timeout');
  } catch (err) {
    log(`[ato] notifications stop: ${errorCode(err)}`);
  }
  try { notifier.stop(); } catch { /* best effort */ }
  return r;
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
    if (!ingestion) {
      // ATO-3: notifications (and recovery) run without ingestion; their notifier still drains at shutdown.
      const drained = await stopNotifier(runtime, { deadline, timeout, log });
      return drained === null ? 'idle' : drained;
    }
    // ATO-4: the campaign service before ingestion (its timers stop; an in-flight graph tick gets the shared budget).
    const campaigns = runtime.campaigns;
    if (campaigns) {
      runtime.campaigns = null;
      runtime.campaignsStatus = { enabled: false, reason: 'stopped' };
      if ((await Promise.race([Promise.resolve().then(() => campaigns.stop({ timeoutMs: Math.max(0, deadline - Date.now()) })).then(() => 'stopped'), timeout])) === 'timeout') log('[ato] campaigns stop: stop_timeout');
    }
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
    // Notifications last (prevention and ingestion may still have queued messages): drain within the shared cap, then stop.
    if ((await stopNotifier(runtime, { deadline, timeout, log })) === 'timeout') result = 'timeout';
    return result;
  } catch (err) {
    log(`[ato] ingestion stop: ${errorCode(err)}`);
    return 'error';
  } finally {
    clearTimeout(timer);
  }
}
