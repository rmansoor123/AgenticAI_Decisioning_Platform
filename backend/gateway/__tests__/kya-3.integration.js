// backend/gateway/__tests__/kya-3.integration.js
/**
 * Know Your Agent K3 (behaviour, agent farms, reputation) on the production stack (plan K3 Task 8a; run by the controller
 * only, in 8b). Lives here because it needs KYA and Payments, which import nothing from each other.
 *
 * Prerequisites: Postgres with migrations 030, 031 and 032, Kafka, Redis and Neo4j up; DB_BACKEND=postgres,
 * STREAMING_BACKEND=kafka, CACHE_BACKEND=redis, GRAPH_BACKEND=neo4j; the gateway booted once on this branch (40 policies),
 * then STOPPED (checked). With TRITON_URL set and kya-risk-v1 placed and served, rows are also scored. Free: no LLM, no paid call.
 *
 * One simulator run (seed 3063 and no other) with one farm of each kind and every honest group that resembles one, 48 simulated
 * hours pressed into 20 simulated minutes (2 real minutes at speed 10), goes through the real ingress, monitor, verification,
 * hand-over, Payments ingestion and behaviour observer, in this process, on consumer groups of its own and under TEST-ONLY hash
 * keys. The farm job runs once, for this run only (scopeRunId). The reputation service's tick is never run: it covers every
 * run; only this run's operators are recomputed. Such a compressed run shows that the parts work together and says NOTHING
 * about accuracy. An honest household or office in a farm is a property of the rule (precision 0.85 held-out, offices the main
 * false farm): it is printed as a finding and fails nothing (ruling S33). What fails is a farm record or an index entry that the rule
 * does not give on the same rows. Verified checkouts without a behaviour row are allowed only as far as the observer and Payments' guard
 * counted them.
 *
 * Next to data that must survive: preconditions are proven and the start state recorded before the first row is written; every
 * row carries the run id; afterAll removes the run (rows, Neo4j nodes, Redis counter keys) also after a failure. Policies, modes,
 * containment and controls are only read. Audit entries go to an array. No FLUSH, no KEYS (SCAN for the run's own keys).
 *
 * AFTERWARDS, as for K2: the restarted gateway writes this run's Payments checkouts again; once `lastIngestedAt` settles run
 * npm run payments:simulate -- --cleanup <run id>, then the same with kya:simulate.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import express from 'express';
import { randomBytes, createHash } from 'crypto';
import { initializeDb, getDbOps, getDbBackendType } from '../../shared/common/database-factory.js';
import { getStreamingBackend, getStreamingBackendType } from '../../streaming/streaming-factory.js';
import { getRedisClient, isRedisAvailable, closeRedis } from '../../shared/common/redis-client.js';
import { getNeo4jDriver } from '../../graph/neo4j-client.js';
import { queryAllByRun, queryAllWhere } from '../../agents/core/account-security/fields.js';
import { SafetyCascade } from '../../agents/core/safety/safety-cascade.js';
import { RulesLayer } from '../../agents/core/safety/layers/rules-layer.js';
import { requireSafetyAdmin, requireSafetyAdminRead } from '../../services/trust-safety/api/admin-auth.js';
import { assertK3Seed, KYA_K3_SEEDS } from '../../evaluation/kya/seeds.js';
import { snapshotSafety, countTables, stripProductionEvidence, stable } from '../../services/ato/__tests__/helpers/stack.js';
import { buildKyaServices, buildKyaVerification } from '../../services/kya/services.js';
import { buildKyaIntelligence } from '../../services/kya/behaviour/compose.js';
import { runKeysPattern } from '../../services/kya/behaviour/counters.js';
import { loadIngressConfig } from '../../services/kya/boot.js';
import { KyaStreamMonitor } from '../../services/kya/monitor.js';
import { SWEEP_SCAN, SWEEP_WINDOW_MS } from '../../services/kya/verification-service.js';
import { createTrustResolver } from '../../services/kya/trust-resolver.js';
import { createKyaIngressRouter, kyaRawBodyParsers } from '../../services/kya/ingress.js';
import { createKyaRouter } from '../../services/kya/api.js';
import { createKyaAnalystRouter } from '../../services/kya/analyst-api.js';
import { createKyaStores } from '../../services/kya/stores.js';
import { KYA_MODEL_POLICY_ID, KYA_POLICY_IDS } from '../../services/kya/policies/kya-pack.js';
import { KYA_GRAPH_LABELS } from '../../services/kya/farms/graph.js';
import { isOwnCheckout } from '../../services/kya/behaviour/facts.js';
import { PAYMENTS_CHECKOUT_TOPIC, PAYMENTS_ISSUER_TOPIC, KYA_REQUESTS_TOPIC, KYA_REGISTRY_TOPIC, SIM_RUN_ID_RE } from '../../services/kya/constants.js';
import { planK2Run } from '../../services/kya/simulator/plan-k2.js';
import { createHandOvers } from '../../services/kya/simulator/payment-event.js';
import { runPlan, storePages } from '../../services/kya/simulator/runner.js';
import { httpTransport } from '../../services/kya/simulator/agent-client.js';
import { createHttpAnalyst } from '../../services/kya/simulator/analyst-client.js';
import { simRunIdFor } from '../../services/kya/simulator/ids.js';
import { awaitSettlement } from '../../services/kya/simulator/score-k2.js';
import { LOG_SETTLE_MS } from '../../services/kya/simulator/score.js';
import { KEPT_SEEDS } from '../../services/kya/simulator/seed-rules.js';
import { cleanupRun as cleanupKya, countRunRows as countKya, RUN_TABLES, K2_RUN_TABLES, K3_RUN_TABLES } from '../../services/kya/simulator/cleanup.js';
import { createKeyedHasher } from '../../agents/core/agent-identity/hashing.js';
import { assertKyaPortClosed, assertKyaGatewayStopped, kafkaGroupOf } from '../../services/kya/__tests__/helpers/gateway-guard.js';
import { createPaymentsIngestion } from '../../services/payments/ingestion.js';
import { PAYMENTS_TABLES, PREVENTION_TABLES, DISPUTE_TABLES, INTELLIGENCE_TABLES } from '../../services/payments/tables.js';
import { cleanupRun as cleanupPayments, countRunRows as countPayments, RUN_TABLES as PAYMENTS_RUN_TABLES } from '../../services/payments/simulator/cleanup.js';
import { assertGatewayStopped } from '../../services/payments/__tests__/helpers/gateway-guard.js';
import { accountForRows, farmContradictions } from './helpers/kya-3-checks.js';

const SUITE = 'kya-3.integration';
const SEED = assertK3Seed(KYA_K3_SEEDS.integration, 'integration');   // fixed: no variable can point this suite elsewhere
const MINUTES = 20;
const SPEED = 10;
const RUN_ID = simRunIdFor(SEED, Math.floor(Date.now() / 60000) * 60000);
const KYA_KEY = 'c7'.repeat(32);
const PAYMENTS_KEY = 'd8'.repeat(32);
const tag = randomBytes(3).toString('hex');
const GROUP = `kya3-it-${tag}`;
const PAYMENTS_GROUP = `kya3-it-pay-${tag}`;
const ADMIN = `kya3-it-admin-${randomBytes(12).toString('hex')}`;
const REVIEWER_TOKENS = ['a', 'b'].map(x => `kya3-it-reviewer-${x}-${randomBytes(12).toString('hex')}`);
const REVIEWERS = new Map(REVIEWER_TOKENS.map((t, i) => [t, { reviewerId: `kya3-it-${'ab'[i]}`, active: true }]));
const POLICY_COUNT = 40;
const KYA_POLICIES = Object.freeze([...Object.values(KYA_POLICY_IDS), KYA_MODEL_POLICY_ID].sort());
const KYA_ROWS = Object.freeze([...RUN_TABLES, ...K2_RUN_TABLES, ...K3_RUN_TABLES].map(([t]) => t));
const ALL_ROWS = Object.freeze([...new Set([...KYA_ROWS, ...PAYMENTS_RUN_TABLES.map(([t]) => t)])]);
const COUNTED_TABLES = Object.freeze([...new Set([...KYA_ROWS, ...Object.keys({ ...PAYMENTS_TABLES, ...PREVENTION_TABLES, ...DISPUTE_TABLES, ...INTELLIGENCE_TABLES }),
  'financial_ledger', 'cases', 'auth_events', 'ato_actions', 'ato_campaigns', 'sellers', 'safety_verdicts', 'safety_audit_log'])]);
const PAYMENTS_KEPT_RUNS = Object.freeze(['PSIM-1616_20261216T2231', 'PSIM-2626_20261217T0337', 'PSIM-3636_20261218T0139', 'PSIM-4646_20261220T2052']);
const HOUSEHOLD_AND_OFFICE = Object.freeze(['household', 'office']);
const COUNTER_KEYS = runKeysPattern(RUN_ID);
const DEL_BATCH = 500;
const FULL_HASH = /k(?:pr|in|dv|ds|ir|pm|cp|ln|rg|dm|nc|ip|kh)_[a-p]{9,}/;

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const db = () => getDbOps();
const need = (ok, msg) => { if (!ok) throw new Error(`${SUITE}: ${msg}`); };
const say = (m) => console.log(`[kya-3] ${m}`);
const codeOf = (err) => String(err?.code || err?.message || err).slice(0, 160);
const iso = (ms) => new Date(ms).toISOString();
const allZero = (counts) => Object.values(counts).every(n => n === 0);

const audits = [];
const servers = [];
const owned = [];                // consumer groups to delete
let streaming = null; let before = null; let writing = false; let cleaned = false; let aborted = false; let setup = null;
let plan; let built; let runtime; let intelligence; let monitor = null; let ingestion = null; let origin; let outcomes; let handoffs;
let statusesBeforeJobs; let statusesAfterJobs;

async function until(done, ms, stepMs = 1000) {
  for (const end = Date.now() + ms; ;) {
    if (await done()) return true;
    if (Date.now() >= end) return false;
    await sleep(stepMs);
  }
}
const goOn = () => need(!aborted, 'stopped: the suite is shutting down');
const rowsOf = (table) => queryAllByRun(db(), table, RUN_ID);

/** The run's counter keys, by SCAN (never KEYS). */
async function counterKeys() {
  const found = new Set(); let cursor = '0';   // SCAN can give a key twice
  do {
    const [next, keys] = await getRedisClient().scan(cursor, 'MATCH', COUNTER_KEYS, 'COUNT', 1000);
    cursor = next; for (const key of keys) found.add(key);
  } while (cursor !== '0');
  return [...found];
}
async function deleteKeys(keys) {
  let deleted = 0;
  for (let i = 0; i < keys.length; i += DEL_BATCH) deleted += await getRedisClient().del(...keys.slice(i, i + DEL_BATCH));
  return deleted;
}
async function graphNodes() {
  const session = getNeo4jDriver().session();
  try {
    let total = 0;
    for (const label of Object.values(KYA_GRAPH_LABELS)) total += Number((await session.run(`MATCH (n:${label} {runId: $runId}) RETURN count(n) AS n`, { runId: RUN_ID })).records[0].get('n'));
    return total;
  } finally { await session.close(); }
}

// ---- what must survive ----------------------------------------------------------------------------------------------------

async function fingerprint(runId) {
  const out = {};
  for (const table of ALL_ROWS) {
    const rows = (await queryAllByRun(db(), table, runId)).map(stable).sort();
    out[table] = `${rows.length}:${createHash('sha256').update(rows.join('\n')).digest('hex').slice(0, 16)}`;
  }
  return out;
}
async function otherRuns() {
  const rows = await queryAllWhere(db(), 'kya_operators', '', [], (o) => typeof o.runId === 'string' && o.runId !== RUN_ID);
  const runs = [...new Set([...rows.map(o => o.runId), ...PAYMENTS_KEPT_RUNS])].sort();
  const out = {};
  for (const run of runs) out[run] = await fingerprint(run);
  return out;
}
async function takeState() {
  const safety = await snapshotSafety(db());
  return { policies: stripProductionEvidence(safety.policies), modes: safety.modes, manifests: safety.manifests, controls: safety.controls, tables: await countTables(db(), COUNTED_TABLES), runs: await otherRuns() };
}
async function assertAsAtStart() {
  const now = await takeState();
  const changed = Object.keys(before).filter(k => stable(before[k]) !== stable(now[k]));
  if (changed.length) throw new Error(`changed since the start: ${changed.join(', ')}`);
  say('kept runs, policies, modes, controls and counted tables are as at the start');
}

// ---- set-up ---------------------------------------------------------------------------------------------------------------

async function checkPreconditions() {
  need(process.env.DB_BACKEND === 'postgres', 'requires DB_BACKEND=postgres');
  need(String(process.env.STREAMING_BACKEND ?? '').toLowerCase() === 'kafka', 'requires STREAMING_BACKEND=kafka');
  need(String(process.env.CACHE_BACKEND ?? '').toLowerCase() === 'redis', 'requires CACHE_BACKEND=redis (REDIS_URL)');
  need(process.env.GRAPH_BACKEND === 'neo4j', 'requires GRAPH_BACKEND=neo4j');
  need(SEED === 3063 && SIM_RUN_ID_RE.test(RUN_ID) && !KEPT_SEEDS.includes(SEED), 'the run is not the one this suite may write');
  await assertKyaPortClosed({ suite: SUITE });
  await initializeDb();
  need(getDbBackendType() === 'postgres', 'requires Postgres reachable (the database factory fell back)');
  for (const t of COUNTED_TABLES) { try { await db().count(t); } catch (err) { need(false, `${t} cannot be read (${codeOf(err)}): apply the migrations up to 032`); } }
  need(Boolean(getRedisClient()), 'requires Redis');
  await until(() => isRedisAvailable(), 5000, 100);
  need(isRedisAvailable() && (await getRedisClient().ping()) === 'PONG', 'Redis PING did not answer PONG');
  try { await graphNodes(); } catch (err) { need(false, `Neo4j did not answer (${codeOf(err)})`); }
  streaming = await getStreamingBackend();
  need(getStreamingBackendType() === 'kafka', 'requires Kafka reachable (the streaming factory fell back)');
  await assertKyaGatewayStopped({ streaming, suite: SUITE });
  await assertGatewayStopped({ streaming, suite: SUITE });
  need(allZero(await countKya({ getDb: getDbOps, runId: RUN_ID })) && allZero(await countPayments({ getDb: getDbOps, runId: RUN_ID })), `rows of ${RUN_ID} already exist: wait a minute or clean that run up`);
  const stores = createKyaStores({ getDb: getDbOps });
  const since = iso(Date.now() - SWEEP_WINDOW_MS);
  const [log, made] = await Promise.all([stores.requests.listSince(since, SWEEP_SCAN), stores.verifications.listSince(since, SWEEP_SCAN)]);
  const known = new Set(made.rows.map(v => v.requestId));
  need(!log.truncated && !log.rows.some(r => r.route === 'checkout' && !known.has(r.requestId)), 'other checkouts of the last 15 minutes have no verification: wait 15 minutes');
  need(!made.rows.some(v => v.reservationId && v.outcome === null), 'other checkouts of the last 15 minutes are not settled: wait 15 minutes');
}

function safetyFrom(state) {
  const policies = new Map(Object.entries(state.policies).map(([id, json]) => [id, JSON.parse(json)]));
  const killSwitch = JSON.parse(state.controls)?.killSwitch?.on === true;
  const cascade = new SafetyCascade({ layers: [new RulesLayer()], breakerFor: () => ({ canExecute: () => true, recordSuccess() {}, recordFailure() {} }) });
  return Object.freeze({ cascade, registry: { get: (id) => structuredClone(policies.get(id) ?? null) }, controls: { isKillSwitchOn: () => killSwitch }, audit: { record: async (e) => { audits.push(e); } } });
}

async function serve() {
  const getRuntime = () => runtime;
  const app = express();
  app.use('/api/kya/agent', ...kyaRawBodyParsers());
  app.use(express.json({ limit: '100kb' }));
  app.use('/api/kya/agent', createKyaIngressRouter({ getRuntime, enabled: () => true }));
  app.use('/api/kya', createKyaAnalystRouter({ getRuntime, getReviewerStore: () => ({ resolve: async (t) => REVIEWERS.get(t) ?? null }), adminWrite: requireSafetyAdmin({ getToken: () => ADMIN }) }));
  app.use('/api/kya', createKyaRouter({ getRuntime, adminRead: requireSafetyAdminRead({ getToken: () => ADMIN }) }));
  const server = app.listen(0, '127.0.0.1');
  servers.push(server);
  await new Promise((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });
  return `http://127.0.0.1:${server.address().port}`;
}
const closeServers = () => Promise.all(servers.splice(0).map(s => new Promise((resolve) => { s.close(resolve); s.closeAllConnections(); })));

async function waitStable(ms = 90000) {
  const end = Date.now() + ms;
  for (const { groupId, topic, group } of owned) {
    const ok = await until(async () => {
      goOn();
      try { const d = await group._kafkaConsumer?.describeGroup(); return d?.state === 'Stable' && d.members?.length > 0; } catch { return false; }
    }, Math.max(0, end - Date.now()), 500);
    need(ok, `consumer group ${kafkaGroupOf(groupId, topic)} did not become Stable`);
  }
  await sleep(2000);
}

const operatorStatuses = async () => Object.fromEntries((await rowsOf('kya_operators')).map(o => [o.operatorId, o.status]));
const verifiedRows = async () => (await rowsOf('kya_verifications')).filter(v => v.result === 'verified');
/** What became of the hand-over of a request, or 'missing'. */
const handoffOf = (requestId) => handoffs.get(outcomes.find(o => o.requestId === requestId)?.stepId)?.status ?? 'missing';
/** The verified checkouts that Payments was given, their behaviour rows, and what the services say of the missing ones. */
async function readObserved() {
  const taken = (await verifiedRows()).filter(v => handoffOf(v.requestId) === 'submitted').map(v => v.checkoutId);
  const rows = await rowsOf('kya_behaviour');
  return { taken, rows, account: accountForRows({ taken, rows, observer: intelligence.observer.status(), payments: ingestion.status() }) };
}

async function setUp() {
  await checkPreconditions();
  const state = await takeState();
  need(Object.keys(state.policies).length === POLICY_COUNT, `expected ${POLICY_COUNT} policies, found ${Object.keys(state.policies).length}: boot the gateway once on this branch, then stop it`);
  need(KYA_POLICIES.every(id => state.policies[id] && JSON.parse(state.policies[id]).mode === 'shadow'), 'the five TS-KYA policies must be stored in shadow');
  need(Object.keys(state.runs).some(run => KEPT_SEEDS.some(s => run.startsWith(`KSIM-${s}_`))), 'no kept KYA run in kya_operators. Is this the right database?');
  before = state;
  say(`start: run ${RUN_ID} (if this process dies: npm run payments:simulate -- --cleanup ${RUN_ID}, then npm run kya:simulate -- --cleanup ${RUN_ID})`);
  goOn();

  const safety = safetyFrom(state);
  const getSafetyRuntime = () => safety;
  const tap = { produce: (topic, key, value) => streaming.produce(topic, key, value) };
  built = buildKyaServices({ getDb: getDbOps, secret: KYA_KEY, origin: 'http://127.0.0.1:0', config: loadIngressConfig(), getStreaming: () => tap, getRedis: getRedisClient, isRedisAvailable, getAudit: () => safety.audit, getSafetyRuntime, simRunTags: true });
  const observers = [(rows) => intelligence?.reputation.onVerification(rows)];
  const { verification, settlement } = buildKyaVerification({ getDb: getDbOps, services: built.services, getSafetyRuntime, observers });
  intelligence = buildKyaIntelligence({ getDb: getDbOps, services: built.services, verification, getRedis: getRedisClient, isRedisAvailable, getNeo4jDriver, getSafetyRuntime, env: process.env, farmOptions: { scopeRunId: RUN_ID } });
  const on = { enabled: true, reason: null };
  runtime = { ...built, services: { ...built.services, verification, settlement }, intelligence, intelligenceStatus: on, coreStatus: on, ingressStatus: on, monitorStatus: on, verificationStatus: on, monitor: null };
  runtime.agentTrust = createTrustResolver({ getRuntime: () => runtime });
  ingestion = createPaymentsIngestion({ getDb: getDbOps, secret: PAYMENTS_KEY, groupId: PAYMENTS_GROUP, getAgentTrust: (q) => runtime.agentTrust.resolve(q) });

  monitor = new KyaStreamMonitor({ stores: built.services.stores, streaming, verification, settlement, groupId: GROUP });
  monitor.start();
  runtime.monitor = monitor;
  for (const [group, topic] of [[monitor.groups.requests, KYA_REQUESTS_TOPIC], [monitor.groups.registry, KYA_REGISTRY_TOPIC], [monitor.groups.issuer, PAYMENTS_ISSUER_TOPIC]]) { need(Boolean(group), `no consumer for ${topic}`); owned.push({ groupId: GROUP, topic, group }); }
  await ingestion.start({ streaming });
  for (const { topic, group } of ingestion.groups) owned.push({ groupId: PAYMENTS_GROUP, topic, group });
  await waitStable();
  origin = await serve();
  built.verifier.origin = origin;

  plan = planK2Run({ runId: RUN_ID, seed: SEED, minutes: MINUTES, speed: SPEED, commerce: { farms: 1, compressed: true } });
  const { stores, principals } = built.services;
  goOn();
  writing = true;
  await storePages({ plan, stores, nowMs: Date.now() });
  const handOvers = createHandOvers({ plan, stores, publish: (topic, key, value) => tap.produce(topic, key, value) });
  const startMs = Date.now() + 1000;
  const waitFor = async (ms) => { goOn(); for (let w = ms - Date.now(); w > 0; w = ms - Date.now()) await sleep(Math.ceil(w)); goOn(); };
  const analyst = createHttpAnalyst({ origin, adminToken: ADMIN, reviewerTokens: REVIEWER_TOKENS });
  outcomes = await runPlan({ plan, origin, send: httpTransport(origin), clock: { now: Date.now, until: waitFor }, toTime: (at) => startMs + at / SPEED, analyst, principals, onCheckout: handOvers.onCheckout });
  handoffs = new Map(handOvers.handoffs);
  await awaitSettlement({ getDb: getDbOps, runId: RUN_ID, requestIds: outcomes.filter(o => handoffs.get(o.stepId)?.issuer).map(o => o.requestId), pause: () => sleep(LOG_SETTLE_MS) });
  const submitted = [...handoffs.values()].filter(h => h.status === 'submitted').length;
  // only a verified checkout is observed, so the refused ones among the submitted never get a row. First Payments has to have asked about all of them
  const stored = await until(async () => {
    goOn();
    if ((await rowsOf('pay_checkouts')).filter(r => r.eventId && r.issuer).length < submitted) return false;
    return intelligence.observer.status().pending === 0 && (await readObserved()).account.unexplained === 0;
  }, 180000, 2000);
  say(`run ${RUN_ID}: ${outcomes.length} requests, ${submitted} handed over, rows ${stored ? 'complete' : 'INCOMPLETE'}, observer ${JSON.stringify(intelligence.observer.status())}`);

  statusesBeforeJobs = await operatorStatuses();
  await intelligence.farms.tick();
  for (const operatorId of Object.keys(statusesBeforeJobs)) await intelligence.reputation.recompute(operatorId);
  statusesAfterJobs = await operatorStatuses();
  say(`farm job ${JSON.stringify(intelligence.farms.status())}`);
}

beforeAll(() => { setup = setUp(); return setup; }, 600000);

// ---- clean-up -------------------------------------------------------------------------------------------------------------

async function stopConsumers() { await monitor?.stop(); await ingestion?.stop(); }
async function removeRun() {
  await closeServers();
  await stopConsumers();
  await intelligence?.observer.stop();
  const deleted = {};
  for (let round = 1; ; round++) {
    await sleep(LOG_SETTLE_MS);
    let stuck = null;
    for (const clean of [cleanupPayments, cleanupKya]) {
      try { for (const [t, n] of Object.entries(await clean({ getDb: getDbOps, runId: RUN_ID, hasher: createKeyedHasher(KYA_KEY) }))) deleted[t] = (deleted[t] ?? 0) + n; } catch (err) { if (err?.code !== 'cleanup_stuck') throw err; stuck = err; }
    }
    // the KYA cleanup leaves the counters to their TTL; this suite removes its own
    const keys = await counterKeys();
    if (keys.length) deleted.redis_keys = (deleted.redis_keys ?? 0) + await deleteKeys(keys);
    await sleep(LOG_SETTLE_MS);
    const left = { kya: await countKya({ getDb: getDbOps, runId: RUN_ID }), payments: await countPayments({ getDb: getDbOps, runId: RUN_ID }), keys: (await counterKeys()).length, nodes: await graphNodes() };
    if (allZero(left.kya) && allZero(left.payments) && left.keys === 0 && left.nodes === 0) return deleted;
    if (round === 5) throw stuck ?? new Error(`data of ${RUN_ID} keeps appearing after the cleanup: ${JSON.stringify(left)}`);
  }
}
async function deleteOwnGroups() {
  for (const { group } of owned) { await until(() => Boolean(group._kafkaConsumer), 10000, 500); await group._kafkaConsumer?.disconnect(); }
  for (const { groupId, topic } of owned) {
    for (let i = 0; ; i++) {
      try { await streaming.admin.deleteGroups([kafkaGroupOf(groupId, topic)]); break; } catch (err) { if (i === 4) throw err; await sleep(1000); }
    }
  }
}

afterAll(async () => {
  aborted = true;
  const failures = [];
  const attempt = async (what, work) => { try { await work(); } catch (err) { failures.push(`${what}: ${codeOf(err)}`); console.warn(`[kya-3] ${what} failed: ${codeOf(err)}`); } };
  await Promise.race([Promise.resolve(setup).catch(() => {}), sleep(90000)]);
  await attempt('server close', closeServers);
  await attempt('consumer stop', stopConsumers);
  if (writing && !cleaned) {
    await attempt(`cleanup of ${RUN_ID}`, async () => { say(`cleanup after a failure: deleted ${JSON.stringify(await removeRun())}`); });
    await attempt('comparison with the start state', assertAsAtStart);
  }
  await attempt('Kafka groups', deleteOwnGroups);
  if (writing) say(`NEXT: after the gateway has restarted and settled, run npm run payments:simulate -- --cleanup ${RUN_ID} and npm run kya:simulate -- --cleanup ${RUN_ID}`);
  await attempt('Kafka disconnect', async () => { await streaming?.producer?.disconnect(); await streaming?.admin?.disconnect(); });
  await attempt('Neo4j close', async () => getNeo4jDriver()?.close());
  await attempt('Redis close', closeRedis);
  if (failures.length) throw new Error(`${SUITE}: ${failures.join('; ')}`);
}, 420000);

// ---- cases ----------------------------------------------------------------------------------------------------------------

describe('KYA K3 on the production stack', () => {
  it('1. 40 policies, the five of KYA in shadow, every mode, manifest and control as at the start', async () => {
    const now = await snapshotSafety(db());
    expect(Object.keys(now.policies)).toHaveLength(POLICY_COUNT);
    for (const id of KYA_POLICIES) expect(JSON.parse(now.policies[id]).mode, id).toBe('shadow');
    expect([now.modes, now.manifests, now.controls]).toEqual([before.modes, before.manifests, before.controls]);
  });

  it('2. a behaviour row for every verified checkout Payments took, but for those the services say they left out; the others are only in a currency it does not take', async () => {
    const verified = await verifiedRows();
    expect([...new Set(verified.map(v => handoffOf(v.requestId)))].filter(s => s !== 'submitted' && s !== 'currency_unsupported')).toEqual([]);
    const { taken, rows, account } = await readObserved();
    const statuses = rows.reduce((n, r) => ({ ...n, [r.status]: (n[r.status] ?? 0) + 1 }), {});
    say(`behaviour rows ${rows.length} of ${taken.length} verified checkouts: ${JSON.stringify(statuses)}; missing ${account.missing}, counted by the services ${JSON.stringify(account.reasons)}`);
    expect(taken.length).toBeGreaterThan(0);
    expect(account).toMatchObject({ foreign: 0, unexplained: 0 });
    expect(new Set(rows.map(r => r.checkoutId)).size).toBe(rows.length);
    expect(statuses.ok ?? 0).toBeGreaterThan(0);
    const model = intelligence.model.status();
    if (model.enabled) expect(rows.filter(r => r.model?.status === 'ok').length).toBeGreaterThan(0);
    else say(`model not used: ${model.reason}`);
  });

  it('3. farms are opened, and every farm record and index entry is what the rule gives on the same rows; honest members are a finding', async () => {
    const campaigns = await rowsOf('kya_campaigns');
    const rows = await rowsOf('kya_behaviour');
    const labels = new Map(plan.labels.map(l => [l.stepId, l.kind]));
    const stepOf = new Map(outcomes.map(o => [o.requestId, o.stepId]));
    const kindsOf = new Map();
    for (const r of rows) {
      if (!kindsOf.has(r.principalKey)) kindsOf.set(r.principalKey, new Set());
      kindsOf.get(r.principalKey).add(labels.get(stepOf.get(r.requestId)));
    }
    const declinedOf = new Map((await rowsOf('pay_checkouts')).filter(c => isOwnCheckout(c) && typeof c.issuer?.decision === 'string').map(c => [c.checkoutId, c.issuer.decision === 'declined']));
    const status = intelligence.farms.status();
    const { expected, contradictions } = farmContradictions({
      rows, declinedOf, campaigns, activeFarmOf: (q) => intelligence.farms.activeFarmOf(q), config: intelligence.farms.config, nowIso: status.lastTickAt, kindsOf
    });
    say(`farms ${campaigns.length} stored, ${expected} by the rule on the same rows: ${JSON.stringify(campaigns.map(c => ({ families: c.families, kinds: [...new Set(c.members.flatMap(m => [...(kindsOf.get(m) ?? [])]))] })))}`);
    const honest = new Set(campaigns.flatMap(c => c.members).filter(m => HOUSEHOLD_AND_OFFICE.some(k => kindsOf.get(m)?.has(k))));
    if (honest.size) say(`FINDING (detection, not wiring): ${honest.size} household or office member(s) in a farm`);
    expect([status.failed, status.lastFailureCode]).toEqual([0, null]);
    expect(contradictions).toEqual([]);
    expect(campaigns.filter(c => c.status === 'ACTIVE').length, `the rule itself finds ${expected} on these rows; with 0 this is a detection finding`).toBeGreaterThan(0);
  });

  it('4. the farm job and the reputation changed no operator status; the pages get the farms without a full hash', async () => {
    expect(statusesAfterJobs).toEqual(statusesBeforeJobs);
    const call = async (path, token = ADMIN) => { const res = await fetch(`${origin}/api/kya${path}`, { headers: token ? { 'x-safety-admin-token': token } : {} }); return { status: res.status, text: await res.text() }; };
    const list = await call('/farms');
    expect(list.status).toBe(200);
    const [first] = JSON.parse(list.text).data.farms;
    const detail = await call(`/farms/${first.campaignId}`);
    const reputation = await call(`/operators/${first.operatorId}/reputation`);
    expect([detail.status, reputation.status, (await call('/farms', null)).status, (await call('/farms', `${ADMIN}x`)).status]).toEqual([200, 200, 401, 401]);
    for (const r of [list, detail, reputation]) expect(r.text).not.toMatch(FULL_HASH);
    expect(await graphNodes()).toBeGreaterThan(0);
  });

  it('5. cleanup: no row, counter key or graph node of the run is left; kept runs, tables, policies, modes and controls are as at the start', async () => {
    expect((await counterKeys()).length, 'counter keys of the run before the cleanup').toBeGreaterThan(0);   // else "none left" would prove nothing
    const deleted = await removeRun();
    expect(deleted.redis_keys).toBeGreaterThan(0);
    await assertAsAtStart();
    cleaned = true;
    say(`cleanup ${JSON.stringify(deleted)}; ${audits.length} audit entries captured, none stored`);
  }, 240000);
});
