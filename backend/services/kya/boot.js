// backend/services/kya/boot.js — starts KYA K1 inside the gateway (plan K1 R4, R8, R9, ruling 17). Never throws and never holds
// up the boot: every wait is bounded. In order: KYA_HASH_KEY missing / malformed -> KYA OFF hash_key_missing /
// hash_key_invalid (checked BEFORE any I/O, no fallback); a missing 030 table -> migration_030_missing (other DB errors, or no
// answer, db_probe_failed:<code>); a bad origin, ingress config, KYB file or services module -> config_invalid:<code>. With the
// core on: the verifier is built (Redis nonce store + rate limiter; Redis not configured or not ready -> every signed request
// is unverified replay_check_unavailable), the ingress is served only when KYA_INGRESS_ENABLED=true (else disabled_by_env), the
// publisher sends to the private topics only when the streaming factory is Kafka (else kafka_unavailable: events skipped and
// counted), and the monitor runs unless KYA_STREAM_MONITOR=false. Verification (plan K2) needs the monitor and migration 031 and
// is off alone: disabled_by_env (KYA_VERIFICATION=false), migration_031_missing, db_probe_failed:<code>, start_failed:<code> or
// monitor_off. Behaviour and reputation (plan K3) need the verification and migration 032 and are off alone too (the farm job with them): disabled_by_env
// (KYA_INTELLIGENCE=false), verification_off, migration_032_missing, db_probe_failed:<code> or config_invalid:<code>. Farms are found without Neo4j; their graph
// needs GRAPH_BACKEND=neo4j. The page classifier (plan K5) is asked in the background unless KYA_STEER_CLASSIFIER=false; nothing here waits for the safety lab. Liability (plan K4) needs only the core, migration 033 and a reader of Payments' disputes (`disputeReader`, passed in by the gateway) and is
// off alone: disabled_by_env (KYA_LIABILITY=false), dispute_reader_missing, migration_033_missing, db_probe_failed:<code> or config_invalid:<code>; the agent evidence for Payments
// (runtime.liability.evidence) is there in the first four cases too. The model kya-risk-v1 needs TRITON_URL and its placed file; without them the rows have no score and nothing else changes. Reasons are codes; the hash key, its id, messages and payloads are never logged. Payments, ATO and the safety runtime are untouched.
import { readFileSync } from 'fs';
import { createPageScoreClient, createSafetyLabClient } from '../../agents/core/safety/layers/safety-lab-client.js';
import { resolveKyaHashKey } from './hash-key.js';
import { KYA_TABLES, KYA_K2_TABLES, isMissingKyaTable, isMissingKyaK2Table } from './tables.js';
import { KYA_K3_TABLES, isMissingK3Table } from './k3-tables.js';
import { safeErrorCode } from './constants.js';
import { ingressEnabled, runTagsEnabled } from './ingress.js';
import { withTimeout } from './timeouts.js';
import { resolveIngressOrigin } from './origin.js';
import { createTrustResolver } from './trust-resolver.js';
import { getKyaRuntime, setKyaRuntime } from './runtime.js';

export const STOP_TIMEOUT_MS = 5000;
export const BOOT_STEP_TIMEOUT_MS = 10000;
const REDIS_TIMEOUT_MAX_MS = 5000;
const fault = (code) => Object.assign(new Error(code), { code });
/** Boot and shutdown never fail because of their log sink. */
const quiet = (log) => (m) => { try { log(m); } catch { /* nowhere to report it */ } };

export function checkIngressConfig(c) {
  const count = (n) => Number.isSafeInteger(n) && n > 0;
  const ok = (l) => count(l?.limit) && count(l.windowSec);
  if (c?.version !== 'kya-ingress-v1' || !ok(c.rateLimits?.key) || !ok(c.rateLimits.ip) || !ok(c.rateLimits.apply) || !count(c.maxPendingOperators) || !count(c.redisTimeoutMs) || c.redisTimeoutMs > REDIS_TIMEOUT_MAX_MS) throw fault('ingress_config_invalid');
  return c;
}
export const loadIngressConfig = () => checkIngressConfig(JSON.parse(readFileSync(new URL('./config/kya-ingress-v1.json', import.meta.url), 'utf8')));

/** Every one of these tables exists and has its primary key: one lookup by key each, however large the table is (query() and
 *  getAll() sort the whole table by created_at, which has no index). */
async function probeTables(db, tables) { for (const [table, pk] of Object.entries(tables)) await db.getById(table, pk, 'boot-probe'); }

function offRuntime(reason) {
  const coreOff = () => ({ enabled: false, reason: 'core_off' });
  return { coreStatus: { enabled: false, reason }, ingressStatus: coreOff(), monitorStatus: coreOff(), verificationStatus: coreOff(), intelligenceStatus: coreOff(), intelligence: null, liabilityStatus: coreOff(), liability: null, agentTrust: null, verifier: null, services: null, monitor: null, publisher: null, nonceStore: null, rateLimiter: null };
}

/** The start in flight: { promise, cancelled }. A stop cancels it, so that it no longer starts the monitor. */
let job = null;
let stopping = null;

/** Single flight. With the core on already, the running runtime (its monitor is not started again after a stop). */
export function startKyaServices(opts = {}) {
  const running = getKyaRuntime();
  if (running?.verifier) return Promise.resolve(running);
  if (!job) {
    const mine = { cancelled: false };
    job = mine;
    mine.promise = start(mine, opts).catch((err) => offRuntime(`start_failed:${safeErrorCode(err)}`))
      .then((runtime) => { setKyaRuntime(runtime); return runtime; }).finally(() => { job = null; });
  }
  return job.promise;
}

const redisReady = (runtime) => { try { return runtime.nonceStore.status().available === true; } catch { return false; } };

async function start(mine, { env = process.env, log = console.log, ...deps }) {
  const say = quiet(log);
  const runtime = await compose(mine, { env, ...deps }).catch((err) => offRuntime(`start_failed:${safeErrorCode(err)}`));
  const { coreStatus: core, ingressStatus: ingress, monitorStatus: monitor, verificationStatus: verification, intelligenceStatus: intelligence, liabilityStatus: liability } = runtime;
  if (!core.enabled) say(`[kya] OFF: ${core.reason}`);
  else say(`[kya] core on (ingress ${ingress.enabled ? 'on' : `OFF: ${ingress.reason}`}; simulator run tags ${runtime.verifier.simRunTags === true ? 'ON: callers may mark their rows as simulated' : 'off'}; replay store ${redisReady(runtime) ? 'redis ready' : 'redis not ready: signed requests answer unverified replay_check_unavailable until it is'}; monitor ${monitor.enabled ? 'on' : `OFF: ${monitor.reason}`}; verification ${verification.enabled ? 'on' : `OFF: ${verification.reason}`}; intelligence ${intelligence.enabled ? `on${modelNote(runtime)}` : `OFF: ${intelligence.reason}`}; liability ${liability.enabled ? 'on' : `OFF: ${liability.reason}`})`);
  return runtime;
}
/** Of a running K3: whether checkouts are scored, or why not. */
function modelNote({ intelligence }) {
  const model = intelligence?.model?.status();
  return model ? `, model ${model.enabled ? 'on' : `OFF: ${model.reason}`}` : '';
}

async function compose(mine, { env, getDb, getStreaming, getStreamingBackendType, getSafetyRuntime = null, getRedis = null, isRedisAvailable = null, loadRedis = () => import('../../shared/common/redis-client.js'), loadServices = () => import('./services.js'), loadIntelligence = () => import('./behaviour/compose.js'), loadLiability = () => import('./liability/boot.js'), disputeReader = null, loadNeo4j = () => import('../../graph/neo4j-client.js'), loadConfig = loadIngressConfig, createPageScore = () => createPageScoreClient({ labClient: createSafetyLabClient() }), clock = Date.now, stepTimeoutMs = BOOT_STEP_TIMEOUT_MS }) {
  const step = (work) => withTimeout(Promise.resolve().then(work), stepTimeoutMs, 'kya_boot_timeout');
  const key = resolveKyaHashKey(env);
  if (!key.ok) return offRuntime(key.reason);
  try { await step(() => probeTables(getDb(), KYA_TABLES)); } catch (err) { return offRuntime(isMissingKyaTable(err) ? 'migration_030_missing' : `db_probe_failed:${safeErrorCode(err)}`); }
  const k2Off = await verificationOff({ env, getDb, step });
  const k3Off = await intelligenceOff({ env, getDb, step, k2Off });
  const origin = resolveIngressOrigin(env);
  if (!origin) return offRuntime('config_invalid:origin');

  // the backend type is known only once the factory has resolved
  const streaming = await step(async () => { const s = await getStreaming(); return getStreamingBackendType() === 'kafka' ? s ?? null : null; }).catch(() => null);
  const redis = await redisAccess({ getRedis, isRedisAvailable, loadRedis, step });
  const safety = () => { try { return getSafetyRuntime?.() ?? null; } catch { return null; } };   // read at call time: it can start later
  let mod; let built;
  try {
    const config = await step(loadConfig);
    mod = await step(loadServices);
    if (typeof mod?.buildKyaServices !== 'function') throw fault('services_module_invalid');
    built = mod.buildKyaServices({ getDb, secret: key.secret, origin, config, getStreaming: () => streaming, ...redis, getAudit: () => safety()?.audit ?? null, getSafetyRuntime: safety, simRunTags: runTagsEnabled(env), clock, pageScoreClient: steerEnabled(env) ? createPageScore() : null });
    if (!built?.verifier || !built.services?.stores || !built.nonceStore) throw fault('services_module_invalid');
  } catch (err) { return offRuntime(`config_invalid:${safeErrorCode(err)}`); }

  if (mine.cancelled) built.stopRedisReconnect?.();

  const runtime = {
    ...built, monitor: null, coreStatus: { enabled: true, reason: null, keyId: key.keyId },   // keyId: withheld from the open status
    ingressStatus: ingressEnabled(env) ? { enabled: true, reason: null } : { enabled: false, reason: 'disabled_by_env' }
  };
  runtime.agentTrust = createTrustResolver({ getRuntime: () => runtime });
  // the reputation is built after the verification it listens to
  const observers = [(rows) => runtime.intelligence?.reputation.onVerification(rows)];
  const k2 = buildVerification({ off: k2Off, mod, getDb, services: built.services, getSafetyRuntime: safety, clock, observers });
  const k3 = await buildIntelligence({ off: k3Off ?? (k2.status.enabled ? null : 'verification_off'), step, env, loadIntelligence, loadNeo4j, getDb, services: built.services, verification: k2.verification, ...redis, getSafetyRuntime: safety, clock });
  Object.assign(runtime, { intelligence: k3.intelligence, intelligenceStatus: k3.status });
  Object.assign(runtime, startMonitor(mine, { env, streaming, mod, stores: built.services.stores, verification: k2.verification, settlement: k2.settlement, steer: built.services.steer }));
  runtime.verificationStatus = k2.status;
  const k4 = await buildLiability({ step, loadLiability, env, getDb, services: built.services, k2Off, disputeReader, getAudit: () => safety()?.audit ?? null, clock });
  Object.assign(runtime, { liability: k4.liability, liabilityStatus: k4.status });
  if (k2.status.enabled) {   // without the monitor nothing would ever be verified
    if (runtime.monitor) runtime.services = { ...built.services, verification: k2.verification, settlement: k2.settlement };
    else runtime.verificationStatus = { enabled: false, reason: 'monitor_off' };
  }
  if (runtime.intelligence) {
    if (!runtime.verificationStatus.enabled) Object.assign(runtime, { intelligence: null, intelligenceStatus: { enabled: false, reason: 'verification_off' } });
    else if (!mine.cancelled) { runtime.intelligence.reputation.start(); runtime.intelligence.farms.start(); }
  }
  if (runtime.liability?.service && !mine.cancelled) runtime.liability.service.start();
  return runtime;
}

/** Without migration 031 there are no verifications to read: the evidence then says that nobody looked for manipulation. */
async function buildLiability({ step, loadLiability, k2Off, ...deps }) {
  try {
    const { startLiability } = await step(loadLiability);
    return await startLiability({ ...deps, step, ...(k2Off === 'migration_031_missing' ? { verificationOf: async () => null } : {}) });
  } catch (err) { return { liability: null, status: { enabled: false, reason: `config_invalid:${safeErrorCode(err)}` } }; }
}

const steerEnabled = (env) => String(env.KYA_STEER_CLASSIFIER ?? 'true').toLowerCase() !== 'false';

/** Why verification cannot run (a reason), or null. Migration 031 is its own: K1 runs without it. */
async function verificationOff({ env, getDb, step }) {
  if (String(env.KYA_VERIFICATION ?? 'true').toLowerCase() === 'false') return 'disabled_by_env';
  try { await step(() => probeTables(getDb(), KYA_K2_TABLES)); } catch (err) { return isMissingKyaK2Table(err) ? 'migration_031_missing' : `db_probe_failed:${safeErrorCode(err)}`; }
  return null;
}
function buildVerification({ off, mod, ...deps }) {
  const none = (reason) => ({ verification: null, settlement: null, status: { enabled: false, reason } });
  if (off) return none(off);
  try { return { ...mod.buildKyaVerification(deps), status: { enabled: true, reason: null } }; } catch (err) { return none(`start_failed:${safeErrorCode(err)}`); }
}

/** Why behaviour and reputation cannot run (a reason), or null. */
async function intelligenceOff({ env, getDb, step, k2Off }) {
  if (String(env.KYA_INTELLIGENCE ?? 'true').toLowerCase() === 'false') return 'disabled_by_env';
  if (k2Off) return 'verification_off';
  try { await step(() => probeTables(getDb(), KYA_K3_TABLES)); } catch (err) { return isMissingK3Table(err) ? 'migration_032_missing' : `db_probe_failed:${safeErrorCode(err)}`; }
  return null;
}
async function buildIntelligence({ off, step, env, loadIntelligence, loadNeo4j, ...deps }) {
  const none = (reason) => ({ intelligence: null, status: { enabled: false, reason } });
  if (off) return none(off);
  const graph = await graphAccess({ env, step, loadNeo4j });
  try { return { intelligence: (await step(loadIntelligence)).buildKyaIntelligence({ ...deps, ...graph, env }), status: { enabled: true, reason: null } }; } catch (err) { return none(`config_invalid:${safeErrorCode(err)}`); }
}

/** The shared Neo4j driver, or why there is none. Opens no session. */
async function graphAccess({ env, step, loadNeo4j }) {
  if (env.GRAPH_BACKEND !== 'neo4j') return { getNeo4jDriver: null, graphReason: 'graph_backend_not_neo4j' };
  const getNeo4jDriver = await step(loadNeo4j).then(m => m.getNeo4jDriver, () => null);
  return typeof getNeo4jDriver === 'function' ? { getNeo4jDriver } : { getNeo4jDriver: null, graphReason: 'graph_module_unavailable' };
}

/** Redis as the services use it. Any failure reads as "not available", which they answer per request. */
async function redisAccess({ getRedis, isRedisAvailable, loadRedis, step }) {
  if (!getRedis || !isRedisAvailable) {
    const r = await step(loadRedis).catch(() => null);
    getRedis ??= r?.getRedisClient;
    isRedisAvailable ??= r?.isRedisAvailable;
  }
  if (typeof getRedis !== 'function' || typeof isRedisAvailable !== 'function') return { getRedis: () => null, isRedisAvailable: () => false };
  try { getRedis(); } catch { /* tried again per request */ }   // creates the client (and connects) only when CACHE_BACKEND=redis
  return { getRedis, isRedisAvailable };
}

function startMonitor(mine, { env, streaming, mod, stores, verification, settlement, steer }) {
  const off = (reason) => ({ monitor: null, monitorStatus: { enabled: false, reason } });
  if (!streaming) return off('kafka_unavailable');
  if (String(env.KYA_STREAM_MONITOR ?? 'true').toLowerCase() === 'false') return off('disabled_by_env');
  if (mine.cancelled) return off('stopped');
  try {
    const monitor = mod.createKyaMonitor({ stores, streaming, verification, settlement, steer });
    monitor.start();
    return { monitor, monitorStatus: { enabled: true, reason: null } };
  } catch (err) { return off(`start_failed:${safeErrorCode(err)}`); }
}

/** Never rejects and waits at most timeoutMs, also for a start in flight. Calls that overlap share one stop. */
export function stopKyaServices({ timeoutMs = STOP_TIMEOUT_MS, log = console.log } = {}) {
  stopping ??= stop(timeoutMs, quiet(log)).finally(() => { stopping = null; });
  return stopping;
}

async function stop(timeoutMs, say) {
  const until = performance.now() + timeoutMs;
  stopIntelligence(getKyaRuntime());   // takes no new checkout from here on; what is open is waited for at the end
  stopLiability(getKyaRuntime());   // begins no further case
  getKyaRuntime()?.stopRedisReconnect?.();   // first, and without waiting: the gateway may close Redis next
  const work = async () => {
    if (job) { job.cancelled = true; await job.promise; }
    const runtime = getKyaRuntime();
    runtime?.stopRedisReconnect?.();   // of a start that was still running
    const monitor = runtime?.monitor;
    if (!monitor) return 'idle';
    runtime.monitor = null;
    runtime.monitorStatus = { enabled: false, reason: 'stopped' };
    if (runtime.verificationStatus?.enabled) runtime.verificationStatus = { enabled: false, reason: 'stopped' };   // its rows can still be read
    await monitor.stop();
    return 'stopped';
  };
  try { return await withTimeout(work(), timeoutMs, 'stop_timeout'); } catch (err) {
    const code = safeErrorCode(err);
    say(`[kya] monitor stop failed: ${code}`);
    return code === 'stop_timeout' ? 'timeout' : 'failed';
  } finally { await Promise.all([flushCounts(until, say), finishIntelligence(until, say), finishLiability(until, say)]); }
}

/** Settles when the open checkouts have their rows and the steps of the reputation and the farm job are done; never rejects. */
function stopIntelligence(runtime) {
  if (!runtime?.intelligence) return Promise.resolve();
  if (runtime.intelligenceStatus?.enabled) runtime.intelligenceStatus = { enabled: false, reason: 'stopped' };
  const { observer, reputation, farms } = runtime.intelligence;
  return Promise.allSettled([observer.stop(), reputation.stop(), farms.stop()]);
}
/** Waits for that in what the stop has left of its limit. Never throws. */
async function finishIntelligence(until, say) {
  try {
    const done = stopIntelligence(getKyaRuntime());   // also that of a start that was still running
    const leftMs = until - performance.now();
    if (leftMs >= 1) await withTimeout(done, leftMs, 'behaviour_rows_pending');
  } catch (err) { say(`[kya] last behaviour rows not confirmed: ${safeErrorCode(err)}`); }
}

/** Settles when the case the sweep is at is done; never rejects. The evidence can still be read. */
function stopLiability(runtime) {
  const service = runtime?.liability?.service;
  if (!service) return Promise.resolve();
  if (runtime.liabilityStatus?.enabled) runtime.liabilityStatus = { enabled: false, reason: 'stopped' };
  return service.stop();
}
/** Waits for that in what the stop has left of its limit. Never throws. */
async function finishLiability(until, say) {
  try {
    const done = stopLiability(getKyaRuntime());   // also that of a start that was still running
    const leftMs = until - performance.now();
    if (leftMs >= 1) await withTimeout(done, leftMs, 'liability_sweep_pending');
  } catch (err) { say(`[kya] last liability case not confirmed: ${safeErrorCode(err)}`); }
}

/** Writes the last would-have counts and waits for them in what the stop has left of its limit. Never throws. */
async function flushCounts(until, say) {
  try {
    const written = Promise.resolve(getKyaRuntime()?.services?.verification?.stop());
    written.catch(() => {});   // also when nothing waits for it
    const leftMs = until - performance.now();
    if (leftMs >= 1) await withTimeout(written, leftMs, 'rollup_timeout');
  } catch (err) { say(`[kya] last would-have counts not confirmed: ${safeErrorCode(err)}`); }
}
