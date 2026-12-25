// backend/services/payments/boot.js
/**
 * Starts Payments P1 inside the gateway (plan P1 rulings 4, 6, 7). Never throws and never blocks boot. In order:
 * PAYMENTS_INGESTION=false -> disabled_by_env; PAYMENTS_HASH_KEY missing / malformed -> hash_key_missing / hash_key_invalid
 * (checked BEFORE any database or Kafka I/O: fail-closed, R2); migration 026 missing -> migration_026_missing (other DB
 * failures db_probe_failed:<code>); the streaming factory fell back to the in-process engine -> kafka_unavailable; the
 * ingestion module (which validates the weights at load / construction) is imported lazily, so a bad weights file is
 * weights_invalid:<code>; a start error stops the half-started ingestion -> start_failed:<code>. Reasons are codes only: the
 * key, error messages and payloads are never logged. A second start while running (or in flight) returns the same runtime.
 * P2 prevention (plan P2 rulings 9, 15, 20) is prepared after the ingestion is created and attached BEFORE ingestion.start
 * (A6); its rollup timer starts only once ingestion runs. It needs ingestion and migration 027, and is reached only by the
 * dynamic import below (A19: a bad rules file fails the import -> config_invalid:<code>); every failure leaves it OFF with a
 * code and never stops ingestion or the gateway.
 * P4 (rulings 2, 9): the pay-risk-v1 model step is prepared right before the ingestion is created and handed to it only when
 * on; PAYMENTS_MODEL=false, a missing TRITON_URL, a missing / invalid placed model or a hash mismatch leave it OFF with a code
 * (runtime.modelStatus) and the deterministic path unchanged. The model modules are reached only by loadModel (dynamic).
 * P4 (rulings 11-12): the ingestion intelligence hook (keyed infrastructure keys + Redis velocity counters) is prepared beside
 * the model and handed to the ingestion only when on; PAYMENTS_CAMPAIGNS=false or a bad campaign module leave it OFF with a
 * code (runtime.campaignsStatus). Redis is resolved lazily (only when campaigns are on); without it the hook runs with
 * counters off (redis_not_configured). The campaign modules are reached only by loadIntelligence (dynamic),
 * and prevention never imports them (A7), so a bad campaign file never stops ingestion or prevention.
 * P4 (ruling 13): with the hook on, the campaign graph service (Neo4j) is built when GRAPH_BACKEND=neo4j and migration 029 is
 * present (else graphReason graph_backend_not_neo4j / migration_029_missing / db_probe_failed:<code> / config_invalid:<code>),
 * reached only by loadGraph (dynamic). It is started only after ingestion.start succeeded, never touches Neo4j at boot (its
 * first tick is 30 s later) and is stopped after prevention, before disputes.
 * K2: `getAgentTrust(query)` (optional, injected by the gateway) answers what is known about a checkout's agentRequestRef; this
 * module knows nothing about where the answer comes from. K4: `agentEvidence(input)` (optional, likewise) goes to the disputes.
 */
import { isMissingPaymentsTable, isMissingPreventionTable, isMissingDisputeTable, isMissingIntelligenceTable } from './tables.js';
import { CHECKOUT_TOPIC, ISSUER_TOPIC, INGESTION_GROUP, DISPUTES_TOPIC, DISPUTES_GROUP, errorCode } from './constants.js';
import { resolvePaymentsHashKey } from './hash-key.js';
import { getPaymentsRuntime, setPaymentsRuntime } from './runtime.js';

export const STOP_TIMEOUT_MS = 5000;
let pending = null;

export function startPaymentsServices(opts = {}) {
  const running = getPaymentsRuntime();
  if (running?.ingestion) return Promise.resolve(running);
  if (!pending) pending = start(opts).finally(() => { pending = null; });
  return pending;
}

async function ingestionFactory(createIngestion, loadIngestion) {
  if (createIngestion) return createIngestion;
  const create = (await loadIngestion())?.createPaymentsIngestion;
  if (typeof create !== 'function') throw Object.assign(new Error('ingestion module has no createPaymentsIngestion'), { code: 'ingestion_module_invalid' });
  return create;
}

async function start({ env = process.env, getDb, getStreaming, getStreamingBackendType, getSafetyRuntime = null, createIngestion = null, loadIngestion = () => import('./ingestion.js'), loadPrevention = () => import('./prevention.js'), loadDisputes = () => import('./disputes/boot.js'), createIssuerDecider = null, getAgentTrust = null, agentEvidence = null, createReviewer = null, loadModel = defaultLoadModel, loadIntelligence = defaultLoadIntelligence, loadGraph = defaultLoadGraph, getNeo4jDriver = null, getRedis = null, redisAvailable = null, log = console.log }) {
  const runtime = { model: null, modelStatus: { enabled: false, reason: 'not_started' }, intelligence: null, campaigns: null, campaignsStatus: { enabled: false, reason: 'not_started', countersEnabled: false, countersReason: 'not_started', graphEnabled: false, graphReason: 'not_started' }, ingestion: null, ingestionStatus: { enabled: false, reason: null }, prevention: null, preventionStatus: { enabled: false, reason: 'not_started' }, reviewStatus: { enabled: false, reason: 'disabled_by_env' }, disputes: null, disputesStatus: { enabled: false, reason: 'not_started' }, drafterStatus: { enabled: false, reason: 'disabled_by_env' } };
  let prepared = null;
  let streamingRef = null;
  const off = (reason) => { runtime.ingestionStatus = { enabled: false, reason }; };
  try {
    const disabled = String(env.PAYMENTS_INGESTION ?? 'true').toLowerCase() === 'false';
    const key = disabled ? null : resolvePaymentsHashKey(env);
    if (disabled) off('disabled_by_env');
    else if (!key.ok) off(key.reason);
    else {
      let probeOk = true;
      try { await getDb().count('pay_checkouts'); } catch (err) { probeOk = false; off(isMissingPaymentsTable(err) ? 'migration_026_missing' : `db_probe_failed:${errorCode(err)}`); }
      if (probeOk) {
        const streaming = await getStreaming();
        streamingRef = streaming;
        if (getStreamingBackendType() !== 'kafka') off('kafka_unavailable');
        else {
          let ingestion = null;
          try {
            const create = await ingestionFactory(createIngestion, loadIngestion);
            const model = await prepareModel(runtime, { env, loadModel, log });
            const intelligence = await prepareIntelligence(runtime, { env, secret: key.secret, getDb, loadIntelligence, loadGraph, getNeo4jDriver, getRedis, redisAvailable, log });
            ingestion = create({ getDb, secret: key.secret, riskEventsEnabled: String(env.PAYMENTS_RISK_EVENTS ?? 'true').toLowerCase() !== 'false', ...(model ? { model } : {}), ...(intelligence ? { intelligence } : {}), ...(getAgentTrust ? { getAgentTrust } : {}) });
          } catch (err) { off(`weights_invalid:${errorCode(err)}`); }
          if (ingestion) {
            // never fails the ingestion start: an unexpected throw is prevention start_failed:<code>
            prepared = await preparePrevention(runtime, ingestion, { env, getDb, getSafetyRuntime, loadPrevention, createReviewer, log }).catch((err) => ({ reason: `start_failed:${errorCode(err)}` }));
            try {
              await ingestion.start({ streaming });
            } catch (err) {
              try { await ingestion.stop?.(); } catch { /* best effort; the start error is what we report */ }
              throw err;
            }
            runtime.ingestion = ingestion;
            runtime.ingestionStatus = { enabled: true, reason: null };
          }
        }
      }
    }
  } catch (err) {
    runtime.ingestion = null;
    off(`start_failed:${errorCode(err)}`);
  }
  log(runtime.ingestionStatus.enabled
    ? `[payments] ingestion on (Kafka ${CHECKOUT_TOPIC} + ${ISSUER_TOPIC}, group ${INGESTION_GROUP}, key id ${runtime.ingestion.status?.().keyId ?? 'unknown'})`
    : `[payments] ingestion OFF: ${runtime.ingestionStatus.reason}`);
  // The model scores only inside ingestion: without a running ingestion it is OFF (a code it already had is kept).
  if (!runtime.ingestion) { runtime.model = null; if (runtime.modelStatus.enabled || runtime.modelStatus.reason === 'not_started') runtime.modelStatus = { enabled: false, reason: 'ingestion_off' }; }
  // Likewise the intelligence hook observes only inside ingestion.
  if (!runtime.ingestion) { runtime.intelligence = null; runtime.campaigns = null; if (runtime.campaignsStatus.enabled || runtime.campaignsStatus.reason === 'not_started') runtime.campaignsStatus = { enabled: false, reason: 'ingestion_off', countersEnabled: false, countersReason: 'ingestion_off', graphEnabled: false, graphReason: 'ingestion_off' }; }
  await finishPrevention(runtime, prepared, { env, log });
  startCampaigns(runtime, { log });
  await startDisputesComponent(runtime, { env, getDb, streaming: streamingRef, getSafetyRuntime, loadDisputes, createIssuerDecider, agentEvidence, log });
  setPaymentsRuntime(runtime);
  return runtime;
}

/** Plan P3 Task 10: disputes start after ingestion (and prevention), never stop either, and report a code for every failure. */
async function startDisputesComponent(runtime, { env, getDb, streaming, getSafetyRuntime, loadDisputes, createIssuerDecider, agentEvidence, log }) {
  const off = (reason) => { runtime.disputes = null; runtime.disputesStatus = { enabled: false, reason }; log(`[payments] disputes OFF: ${reason}`); };
  if (!runtime.ingestion) { runtime.disputesStatus = { enabled: false, reason: 'ingestion_off' }; return; }
  if (String(env.PAYMENTS_DISPUTES ?? 'true').toLowerCase() === 'false') return off('disabled_by_env');
  try { for (const t of ['pay_disputes', 'pay_dispute_evidence', 'pay_losses', 'financial_ledger']) await getDb().count(t); } catch (err) { return off(isMissingDisputeTable(err) ? 'migration_028_missing' : `db_probe_failed:${errorCode(err)}`); }
  let mod;
  try {
    mod = await loadDisputes();
    if (typeof mod?.startDisputes !== 'function') throw Object.assign(new Error('disputes module has no startDisputes'), { code: 'disputes_module_invalid' });
  } catch (err) { return off(`config_invalid:${errorCode(err)}`); }
  try {
    const r = await mod.startDisputes({ env, getDb, streaming, getSafetyRuntime, createIssuerDecider, ...(agentEvidence ? { agentEvidence } : {}), log });
    runtime.disputes = r.component ?? null;
    runtime.disputesStatus = r.status;
    runtime.drafterStatus = r.drafterStatus ?? runtime.drafterStatus;
    if (runtime.disputes) log(`[payments] disputes on (Kafka ${DISPUTES_TOPIC}, group ${DISPUTES_GROUP}; drafter ${runtime.drafterStatus.enabled ? 'on' : 'off'})`);
  } catch (err) { off(`start_failed:${errorCode(err)}`); }
}

const defaultLoadModel = async () => ({ ...(await import('./model/model-meta.js')), ...(await import('./model/model-scorer.js')) });

/** Plan P4 rulings 2, 9: the pay-risk-v1 scorer over Triton, or OFF with a code (never stops ingestion or the gateway). Node
 *  serves only the PLACED model (model-repository/pay-risk-v1); its ONNX hash must match the meta. Readiness is probed in the
 *  background (an unready model fails open per call). */
async function prepareModel(runtime, { env, loadModel, log }) {
  const off = (reason) => { runtime.model = null; runtime.modelStatus = { enabled: false, reason }; log(`[payments] model OFF: ${reason}`); return null; };
  if (String(env.PAYMENTS_MODEL ?? 'true').toLowerCase() === 'false') return off('disabled_by_env');
  if (!String(env.TRITON_URL ?? '').trim()) return off('triton_url_missing');
  let mod;
  try { mod = await loadModel(); } catch (err) { return off(`config_invalid:${errorCode(err)}`); }
  let scorer;
  try {
    const meta = mod.loadModelMeta();
    mod.verifyModelFile(meta);
    scorer = mod.createTritonModelScorer({ env, meta });
  } catch (err) { return off(errorCode(err)); }
  runtime.model = scorer;
  runtime.modelStatus = { enabled: true, reason: null };
  Promise.resolve().then(() => scorer.backend?.ready?.()).then((ok) => log(`[payments] model on (pay-risk-v1 via triton; shadow unless TS-PAY-MODEL is promoted; ready: ${ok ? 'yes' : 'no'})`), () => log('[payments] model on (pay-risk-v1 via triton; ready: no)'));
  return scorer;
}

const defaultLoadIntelligence = async () => ({ ...(await import('./campaigns/config.js')), ...(await import('./campaigns/counters.js')), ...(await import('./campaigns/hook.js')), ...(await import('../../agents/core/payment-risk/hashing.js')) });

const defaultLoadGraph = async () => ({ ...(await import('./campaigns/service.js')), ...(await import('./campaigns/neo4j-graph.js')), ...(await import('./campaigns/store.js')) });

/** Plan P4 rulings 12-13: the ingestion hook (counters) and, beside it, the campaign graph service. OFF with a code; never stops
 *  ingestion and never throws. Counters need CACHE_BACKEND=redis (getRedisClient returns null otherwise: redis_not_configured);
 *  a Redis outage later is per call (unavailable with a code). Boot never writes to Redis and never opens a Neo4j session. */
async function prepareIntelligence(runtime, { env, secret, getDb, loadIntelligence, loadGraph, getNeo4jDriver, getRedis, redisAvailable, log }) {
  const off = (reason) => { runtime.intelligence = null; runtime.campaigns = null; runtime.campaignsStatus = { enabled: false, reason, countersEnabled: false, countersReason: reason, graphEnabled: false, graphReason: reason }; log(`[payments] campaigns OFF: ${reason}`); return null; };
  if (String(env.PAYMENTS_CAMPAIGNS ?? 'true').toLowerCase() === 'false') return off('disabled_by_env');
  let mod;
  try {
    mod = await loadIntelligence();
    if (typeof mod?.IntelligenceHook !== 'function' || typeof mod?.createVelocityCounters !== 'function' || typeof mod?.createRedisCounterStore !== 'function' || typeof mod?.createKeyedHasher !== 'function' || !mod?.CAMPAIGN_CONFIG) throw Object.assign(new Error('campaign module incomplete'), { code: 'campaign_module_invalid' });
  } catch (err) { return off(`config_invalid:${errorCode(err)}`); }
  try {
    let redis = getRedis;
    let avail = redisAvailable;
    if (!redis) { const rc = await import('../../shared/common/redis-client.js'); redis = rc.getRedisClient; avail = rc.isRedisAvailable; }
    if (typeof avail !== 'function') avail = () => true;
    const isAvailable = () => { try { return Boolean(avail()); } catch { return false; } };
    const getClient = () => { try { return redis() ?? null; } catch { return null; } };
    const counters = getClient() ? mod.createVelocityCounters({ store: mod.createRedisCounterStore({ getRedis: getClient, isAvailable }), config: mod.CAMPAIGN_CONFIG }) : null;
    const hasher = mod.createKeyedHasher(secret);
    const hook = new mod.IntelligenceHook({ hasher, counters, config: mod.CAMPAIGN_CONFIG });
    const graph = await prepareGraph(runtime, { env, getDb, hasher, hook, config: mod.CAMPAIGN_CONFIG, loadGraph, getNeo4jDriver, log });
    runtime.intelligence = hook;
    runtime.campaignsStatus = { enabled: true, reason: null, countersEnabled: Boolean(counters), countersReason: counters ? null : 'redis_not_configured', graphEnabled: graph.ok, graphReason: graph.ok ? null : graph.reason };
    const firstTick = Math.round(mod.CAMPAIGN_CONFIG.graph.firstTickMs / 1000);
    log(`[payments] campaigns on (counters ${counters ? `redis ${mod.COUNTER_PREFIX}` : 'off: redis_not_configured'}; ${graph.ok ? `graph neo4j, key id ${hasher.keyId}, first tick in ${firstTick} s` : `graph OFF: ${graph.reason}`})`);
    return hook;
  } catch (err) { return off(`start_failed:${errorCode(err)}`); }
}

/** Plan P4 ruling 13: the campaign graph service, or a code. Never throws, never opens a Neo4j session (the driver getter is
 *  called only inside a transaction, on the first tick). */
async function prepareGraph(runtime, { env, getDb, hasher, hook, config, loadGraph, getNeo4jDriver, log }) {   // log: the service's own sink
  runtime.campaigns = null;
  if (env.GRAPH_BACKEND !== 'neo4j') return { ok: false, reason: 'graph_backend_not_neo4j' };
  try { await getDb().count('pay_campaigns'); } catch (err) { return { ok: false, reason: isMissingIntelligenceTable(err) ? 'migration_029_missing' : `db_probe_failed:${errorCode(err)}` }; }
  let mod;
  try {
    mod = await loadGraph();
    if (typeof mod?.CampaignService !== 'function' || typeof mod?.Neo4jPaymentsGraph !== 'function' || typeof mod?.CampaignStore !== 'function') throw Object.assign(new Error('graph module incomplete'), { code: 'graph_module_invalid' });
  } catch (err) { return { ok: false, reason: `config_invalid:${errorCode(err)}` }; }
  try {
    let driverOf = getNeo4jDriver;
    if (typeof driverOf !== 'function') driverOf = (await import('../../graph/neo4j-client.js')).getNeo4jDriver;
    // one definition (F5): the loaded campaign config drives the service and the Neo4j transaction bound (graph.txTimeoutMs)
    const service = new mod.CampaignService({ getDb, hasher, config, graph: new mod.Neo4jPaymentsGraph({ getDriver: () => driverOf(), timeoutMs: config.graph.txTimeoutMs }), store: new mod.CampaignStore({ getDb }), log: (m) => log(m) });
    hook.setCampaigns(service);
    runtime.campaigns = service;
    return { ok: true, reason: null };
  } catch (err) { return { ok: false, reason: `start_failed:${errorCode(err)}` }; }
}

/** After ingestion started (beside prevention): start the graph service's timer (first tick later, never now) and refresh its
 *  ACTIVE index once in the background, so a restart restores the boost index without waiting for a tick (a failure is
 *  ignored by design: the first tick rebuilds it). */
function startCampaigns(runtime, { log }) {
  const svc = runtime.campaigns;
  if (!svc) return;
  if (!runtime.ingestion) { runtime.campaigns = null; return; }
  try {
    svc.start();
    Promise.resolve().then(() => svc.refreshIndex()).catch(() => {});
  } catch (err) {
    runtime.campaigns = null;
    try { runtime.intelligence?.setCampaigns?.(null); } catch { /* best effort */ }
    runtime.campaignsStatus = { ...runtime.campaignsStatus, graphEnabled: false, graphReason: `start_failed:${errorCode(err)}` };
    log(`[payments] campaign graph OFF: start_failed:${errorCode(err)}`);
  }
}

const stopQuietly = async (x) => { try { await x?.stop?.({ timeoutMs: 1000 }); } catch { /* best effort */ } };

/** Prepares prevention after the ingestion exists and attaches it BEFORE ingestion.start (A6). Never throws: returns
 *  { reason } (OFF) or { prevention, reviewer, safety }. The safety runtime is read at call time: no registry -> shadow
 *  fallback, no controls with a registry -> kill switch (the executor's fail-safe). The grey-zone reviewer exists only when
 *  PAYMENTS_AGENT_REVIEW is exactly 'true' (off by default; R3). The prevention modules are reached only by loadPrevention
 *  (dynamic import, A19). */
async function preparePrevention(runtime, ingestion, { env, getDb, getSafetyRuntime, loadPrevention, createReviewer, log }) {
  if (String(env.PAYMENTS_PREVENTION ?? 'true').toLowerCase() === 'false') return { reason: 'disabled_by_env' };
  try { await getDb().count('pay_actions'); await getDb().count('pay_holds'); } catch (err) { return { reason: isMissingPreventionTable(err) ? 'migration_027_missing' : `db_probe_failed:${errorCode(err)}` }; }
  let mod;
  try {
    mod = await loadPrevention();
    if (typeof mod?.createPaymentsPrevention !== 'function') throw Object.assign(new Error('prevention module has no createPaymentsPrevention'), { code: 'prevention_module_invalid' });
  } catch (err) { return { reason: `config_invalid:${errorCode(err)}` }; }
  const safety = () => { try { return (typeof getSafetyRuntime === 'function' ? getSafetyRuntime() : null) ?? null; } catch { return null; } };
  let reviewer = null;
  if (env.PAYMENTS_AGENT_REVIEW === 'true') {
    try {
      const factory = createReviewer ?? (async (o) => (await import('./review.js')).createPaymentsReviewer(o));
      reviewer = await factory({ env, getDb, log });
      runtime.reviewStatus = { enabled: true, reason: null };
    } catch (err) {
      runtime.reviewStatus = { enabled: false, reason: `start_failed:${errorCode(err)}` };
      log(`[payments] grey-zone review OFF: ${errorCode(err)}`);
    }
  }
  let prevention = null;
  try {
    prevention = mod.createPaymentsPrevention({ getDb, reviewer, log, getRegistry: () => safety()?.registry ?? null, getControls: () => safety()?.controls ?? null, getAudit: () => safety()?.audit ?? null });
    ingestion.setPrevention?.(prevention);
    return { prevention, reviewer, safety };
  } catch (err) {
    try { ingestion.setPrevention?.(null); } catch { /* best effort */ }
    await stopQuietly(prevention);
    await stopQuietly(reviewer);   // A18: a reviewer created before a failing prevention never leaks
    return { reason: `start_failed:${errorCode(err)}` };
  }
}

/** After the ingestion start: starts the rollup timer and publishes prevention, or reports why it is OFF (logged by code). */
async function finishPrevention(runtime, prepared, { env, log }) {
  // With prevention OFF the reviewer is not running: a reviewer factory failure keeps its start_failed code; otherwise
  // PAYMENTS_AGENT_REVIEW=true reads prevention_off (the default stays disabled_by_env).
  const reviewOff = () => { if (!String(runtime.reviewStatus.reason ?? '').startsWith('start_failed:') && env.PAYMENTS_AGENT_REVIEW === 'true') runtime.reviewStatus = { enabled: false, reason: 'prevention_off' }; };
  const off = (reason) => {
    runtime.prevention = null;
    runtime.preventionStatus = { enabled: false, reason };
    reviewOff();
    log(`[payments] prevention OFF: ${reason}`);
  };
  if (!runtime.ingestion) {
    await stopQuietly(prepared?.prevention ?? prepared?.reviewer);   // prepared but never started: stops its reviewer too
    runtime.preventionStatus = { enabled: false, reason: 'ingestion_off' };
    reviewOff();
    return;
  }
  if (!prepared?.prevention) return off(prepared?.reason ?? 'not_started');
  const { prevention, reviewer, safety } = prepared;
  try {
    prevention.start();
    runtime.prevention = prevention;
    runtime.preventionStatus = { enabled: true, reason: null };
    log(safety()?.registry ? '[payments] prevention on (policy modes from the registry)' : '[payments] prevention on (no policy registry: shadow fallback, nothing is executed)');
    if (reviewer) { const c = reviewer.status?.()?.caps ?? {}; log(`[payments] grey-zone review on (caps: ${c.maxPerRun ?? '?'}/run, ${c.maxPerHour ?? '?'}/hour, $${c.dailyBudgetUsd ?? '?'}/day)`); }
  } catch (err) {
    try { runtime.ingestion.setPrevention?.(null); } catch { /* best effort */ }
    await stopQuietly(prevention);   // also stops the reviewer (A18)
    off(`start_failed:${errorCode(err)}`);
  }
}

export async function stopPaymentsServices({ timeoutMs = STOP_TIMEOUT_MS, log = console.log } = {}) {
  let timer;
  const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve('timeout'), timeoutMs); timer.unref?.(); });
  try {
    if (pending && (await Promise.race([pending.then(() => 'started'), timeout])) === 'timeout') { log('[payments] ingestion stop: stop_timeout'); return 'timeout'; }
    const runtime = getPaymentsRuntime();
    const ingestion = runtime?.ingestion;
    if (!ingestion) return 'idle';
    runtime.ingestion = null;
    runtime.ingestionStatus = { enabled: false, reason: 'stopped' };
    if (runtime.modelStatus) { runtime.model = null; runtime.modelStatus = { enabled: false, reason: 'stopped' }; }   // P4: scores only inside ingestion
    const campaigns = runtime.campaigns ?? null;
    if (runtime.campaignsStatus) { runtime.intelligence = null; runtime.campaigns = null; runtime.campaignsStatus = { enabled: false, reason: 'stopped', countersEnabled: false, countersReason: 'stopped', graphEnabled: false, graphReason: 'stopped' }; }   // P4: observes only inside ingestion
    const r = await Promise.race([Promise.resolve().then(() => ingestion.stop()).then(() => 'stopped', (err) => { log(`[payments] ingestion stop failed: ${errorCode(err)}`); return 'failed'; }), timeout]);
    if (r === 'timeout') log('[payments] ingestion stop: stop_timeout');
    // Prevention, then the campaign graph service (P4), then disputes, after ingestion (no hook runs once the loop stopped),
    // within the same bounded wait; a runtime without them (P1 / P2 shape) behaves as before. After an ingestion stop timeout
    // they are started but not awaited.
    const prevention = runtime.prevention;
    const disputes = runtime.disputes;
    if (runtime.preventionStatus || prevention) { runtime.prevention = null; runtime.preventionStatus = { enabled: false, reason: 'stopped' }; }
    if (disputes) { runtime.disputes = null; runtime.disputesStatus = { enabled: false, reason: 'stopped' }; }
    if (!prevention && !campaigns && !disputes) return r;
    let phase = 'prevention';
    const stopOne = (x, name) => (x ? Promise.resolve().then(() => x.stop({ timeoutMs: 1000 })).catch((err) => { log(`[payments] ${name} stop failed: ${errorCode(err)}`); }) : null);
    const stopping = Promise.resolve().then(() => stopOne(prevention, 'prevention'))
      .then(() => { phase = 'campaigns'; return stopOne(campaigns, 'campaigns'); })
      .then(() => { phase = 'disputes'; return stopOne(disputes, 'disputes'); }).then(() => 'stopped');
    if (r === 'timeout') return r;
    const p = await Promise.race([stopping, timeout]);
    if (p === 'timeout') { log(`[payments] ${phase} stop: stop_timeout`); return 'timeout'; }
    return r;
  } finally {
    clearTimeout(timer);
  }
}
