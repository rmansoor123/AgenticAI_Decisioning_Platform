// backend/gateway/__tests__/kya-2.integration.js
/**
 * Know Your Agent K2 (verification into Payments) on the production stack (plan K2 Task 8a; run by the controller only, in 8b).
 * Lives here because it needs KYA and Payments, which import nothing from each other.
 *
 * Prerequisites: Postgres with migrations 030 and 031, Kafka and Redis up; DB_BACKEND=postgres, STREAMING_BACKEND=kafka,
 * CACHE_BACKEND=redis; the gateway booted once on this branch (40 policies), then STOPPED (checked). Free: no LLM, no paid call.
 *
 * One simulator run (seed 3048 and no other; 10 simulated minutes at speed 10 = 60 real seconds) goes through the real ingress,
 * the real monitor with verification and settlement, the real hand-over and the real Payments ingestion, all in this process, on
 * consumer groups of their own and under TEST-ONLY hash keys: the .env keys are never read here. The page scan runs the rules
 * layer alone, so its counts are printed and never judged: they say nothing about how good the detector is.
 *
 * Next to data that must survive: every precondition is proven, and the start state recorded, before the first row is written.
 * Every row carries the run id; afterAll removes the run when the cleanup case did not, also after a beforeAll that failed
 * half-way. Policies, modes, containment and controls are only read: the executor gets a read-only copy of the stored policies.
 * Audit entries go to an array. No FLUSH, no KEYS.
 *
 * AFTERWARDS: the events stay in the shared topics. A restarted gateway resumes payments.checkout / payments.issuer where its
 * group stopped and writes this run's checkouts AGAIN (known since Payments P1). Once /api/payments/risk/status `lastIngestedAt`
 * settles, run: npm run payments:simulate -- --cleanup <the run id printed first>, then the same with kya:simulate.
 * Summary lines are prefixed [kya-2].
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import express from 'express';
import { createHash, randomBytes } from 'crypto';
import { inspect } from 'util';
import { initializeDb, getDbOps, getDbBackendType } from '../../shared/common/database-factory.js';
import { getStreamingBackend, getStreamingBackendType } from '../../streaming/streaming-factory.js';
import { getRedisClient, isRedisAvailable, closeRedis } from '../../shared/common/redis-client.js';
import { getEventBus } from '../websocket/event-bus.js';
import { queryAllByRun, queryAllWhere } from '../../agents/core/account-security/fields.js';
import { toUpperLetters } from '../../agents/core/agent-identity/ids.js';
import { SafetyCascade } from '../../agents/core/safety/safety-cascade.js';
import { RulesLayer } from '../../agents/core/safety/layers/rules-layer.js';
import { requireSafetyAdmin, requireSafetyAdminRead } from '../../services/trust-safety/api/admin-auth.js';
import { KYA_K2_SEEDS } from '../../evaluation/kya/seeds.js';
import { snapshotSafety, countTables, stripProductionEvidence, stable } from '../../services/ato/__tests__/helpers/stack.js';
import { buildKyaServices, buildKyaVerification } from '../../services/kya/services.js';
import { loadIngressConfig } from '../../services/kya/boot.js';
import { KyaStreamMonitor, SWEEP_EVERY_MS } from '../../services/kya/monitor.js';
import { SWEEP_MIN_AGE_MS, SWEEP_SCAN, SWEEP_WINDOW_MS } from '../../services/kya/verification-service.js';
import { createTrustResolver } from '../../services/kya/trust-resolver.js';
import { createKyaIngressRouter, kyaRawBodyParsers } from '../../services/kya/ingress.js';
import { createKyaRouter } from '../../services/kya/api.js';
import { createKyaAnalystRouter } from '../../services/kya/analyst-api.js';
import { KYA_TABLES, KYA_K2_TABLES } from '../../services/kya/tables.js';
import { createKyaStores } from '../../services/kya/stores.js';
import { SCAN_POLICY_ID } from '../../services/kya/page-scan.js';
import { KYA_MODEL_POLICY_ID, KYA_POLICY_IDS } from '../../services/kya/policies/kya-pack.js';
import { checkoutIdFor, verificationIdFor } from '../../services/kya/ids.js';
import { KYA_REQUESTS_TOPIC, KYA_REGISTRY_TOPIC, PAYMENTS_CHECKOUT_TOPIC, PAYMENTS_ISSUER_TOPIC, SIM_RUN_ID_RE } from '../../services/kya/constants.js';
import { planK2Run, RACE } from '../../services/kya/simulator/plan-k2.js';
import { createHandOvers, paymentEventFor, issuerEventFor } from '../../services/kya/simulator/payment-event.js';
import { runPlan, createRunContext, storePages } from '../../services/kya/simulator/runner.js';
import { httpTransport, signedRequest, signMandate } from '../../services/kya/simulator/agent-client.js';
import { createHttpAnalyst } from '../../services/kya/simulator/analyst-client.js';
import { deriveKeyPair } from '../../services/kya/simulator/keys.js';
import { simRunIdFor, principalIdFor, agentRefFor, checkoutRefFor, counterpartyFor, nonceFor } from '../../services/kya/simulator/ids.js';
import { GroundTruthStore } from '../../services/kya/simulator/ground-truth-store.js';
import { awaitSettlement, failureOfK2, floorOfK2, scoreStoredK2Run, summaryOfK2 } from '../../services/kya/simulator/score-k2.js';
import { problemCounts, LOG_SETTLE_MS } from '../../services/kya/simulator/score.js';
import { KEPT_SEEDS } from '../../services/kya/simulator/seed-rules.js';
import { cleanupRun as cleanupKya, countRunRows as countKya, countPaymentsRows, RUN_TABLES, K2_RUN_TABLES } from '../../services/kya/simulator/cleanup.js';
import { createKeyedHasher } from '../../agents/core/agent-identity/hashing.js';
import { assertKyaPortClosed, assertKyaGatewayStopped, kafkaGroupOf } from '../../services/kya/__tests__/helpers/gateway-guard.js';
import { createPaymentsIngestion } from '../../services/payments/ingestion.js';
import { createPaymentsRiskRouter } from '../../services/payments/api.js';
import { PAYMENTS_TABLES, PREVENTION_TABLES, DISPUTE_TABLES, INTELLIGENCE_TABLES } from '../../services/payments/tables.js';
import { cleanupRun as cleanupPayments, countRunRows as countPayments, RUN_TABLES as PAYMENTS_RUN_TABLES } from '../../services/payments/simulator/cleanup.js';
import { assertGatewayStopped } from '../../services/payments/__tests__/helpers/gateway-guard.js';

const SUITE = 'kya-2.integration';
const SEED = KYA_K2_SEEDS.integration;   // fixed: no variable can point this suite at a kept, floor or evaluation seed
const MINUTES = 10;
const SPEED = 10;
const RUN_ID = simRunIdFor(SEED, Math.floor(Date.now() / 60000) * 60000);
const KYA_KEY = 'c6'.repeat(32);
const PAYMENTS_KEY = 'd7'.repeat(32);
const tag = randomBytes(3).toString('hex');
const GROUP = `kya2-it-${tag}`;
const READER = `kya2-it-read-${tag}`;
const PAYMENTS_GROUP = `kya2-it-pay-${tag}`;
const KYA_TOPICS = Object.freeze([KYA_REQUESTS_TOPIC, KYA_REGISTRY_TOPIC]);
const PROBE_TYPE = `kya2-it:probe-${tag}`;
const ADMIN = `kya2-it-admin-${randomBytes(12).toString('hex')}`;
const REVIEWER_TOKENS = ['a', 'b'].map(x => `kya2-it-reviewer-${x}-${randomBytes(12).toString('hex')}`);
const REVIEWERS = new Map(REVIEWER_TOKENS.map((t, i) => [t, { reviewerId: `kya2-it-${'ab'[i]}`, active: true }]));
const POLICY_COUNT = 40;
const KYA_POLICIES = Object.freeze([...Object.values(KYA_POLICY_IDS), KYA_MODEL_POLICY_ID].sort());
const KYA_TABLE_NAMES = Object.freeze([...Object.keys(KYA_TABLES), ...Object.keys(KYA_K2_TABLES)]);
const PAY_TABLE_NAMES = Object.freeze(Object.keys({ ...PAYMENTS_TABLES, ...PREVENTION_TABLES, ...DISPUTE_TABLES, ...INTELLIGENCE_TABLES }));
const COUNTED_TABLES = Object.freeze([...KYA_TABLE_NAMES, ...PAY_TABLE_NAMES, 'financial_ledger', 'risk_events', 'cases', 'auth_events', 'ato_actions', 'ato_campaigns', 'sellers', 'safety_verdicts', 'safety_audit_log']);
const KYA_ROWS = Object.freeze([...RUN_TABLES, ...K2_RUN_TABLES].map(([t]) => t));
const ALL_ROWS = Object.freeze([...new Set([...KYA_ROWS, ...PAYMENTS_RUN_TABLES.map(([t]) => t)])]);
const PAYMENTS_KEPT_RUNS = Object.freeze(['PSIM-1616_20261216T2231', 'PSIM-2626_20261217T0337', 'PSIM-3636_20261218T0139', 'PSIM-4646_20261220T2052']);
/** Identities: nowhere on kya.* topics, in risk events of KYA, on open routes, on the WebSocket bus or in a log line. */
const IDENTITY = Object.freeze([/BYR-(?!…)/, /SLR-/, /\b(?:ctok|cfp|adr|dv|dvk|ipk)_[a-p]{8}/, /k(?:pr|ln|rg|dm|nc|ip|kh)_[a-p]{8}/, /KPG-/, /\b(?:192\.0\.2|198\.51\.100|203\.0\.113)\.\d/]);
const ANY_ID = /K(?:OP|AG|KY|PC|MD|RQ|RS|EV|GT|VR|AC|PG)-[A-P]{4}|KSIM-|CHK-/;
const EXTRA = 900000;            // ordinals no plan reaches

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const db = () => getDbOps();
const need = (ok, msg) => { if (!ok) throw new Error(`${SUITE}: ${msg}`); };
const say = (m) => console.log(`[kya-2] ${m}`);
const codeOf = (err) => String(err?.code || err?.message || err).slice(0, 160);
const iso = (ms) => new Date(ms).toISOString();
const sumOf = (list, f) => list.reduce((n, x) => n + f(x), 0);
const allZero = (counts) => Object.values(counts).every(n => n === 0);

const audits = [];
const bus = [];
const logged = [];               // every console line from the first connection on
const consoleWas = {};
const servers = [];
const published = [];            // what went to Kafka: { topic, key, value }
const lost = [];                 // events this suite lost on purpose
const read = Object.fromEntries(KYA_TOPICS.map(t => [t, []]));
const owned = [];                // consumer groups to delete: { groupId, topic, group }
let lose = null;                 // (topic, value) -> true: this event never reaches Kafka
let streaming = null; let readers = []; let unsubscribe = null;
let before = null;               // the start state; set before the first write
let writing = false;             // from here on this run may have rows
let cleaned = false; let aborted = false; let setup = null;
let plan; let built; let runtime; let monitor = null; let ingestion = null; let origin; let send; let analyst; let score; let handoffs; let plain;

/** Waits until `done()` is true, at most `ms`; answers whether it was. */
async function until(done, ms, stepMs = 500) {
  for (const end = Date.now() + ms; ;) {
    if (await done()) return true;
    if (Date.now() >= end) return false;
    await sleep(stepMs);
  }
}
const goOn = () => need(!aborted, 'stopped: the suite is shutting down');

// ---- the stack ------------------------------------------------------------------------------------------------------------

/** Kafka as the services see it: every event is kept, and one can be lost on purpose. */
const tap = {
  async produce(topic, key, value) {
    if (lose?.(topic, value)) { lost.push(value); return; }
    await streaming.produce(topic, key, value);
    published.push({ topic, key, value: structuredClone(value) });
  }
};
const CLOSED_BREAKER = Object.freeze({ canExecute: () => true, recordSuccess() {}, recordFailure() {} });
/** What KYA gets of the safety runtime: the stored policies, read-only, the kill switch as stored, and the rules layer alone. */
function safetyFrom(state) {
  const policies = new Map(Object.entries(state.policies).map(([id, json]) => [id, JSON.parse(json)]));
  const killSwitch = JSON.parse(state.controls)?.killSwitch?.on === true;
  const cascade = new SafetyCascade({ layers: [new RulesLayer()], breakerFor: () => CLOSED_BREAKER });
  return Object.freeze({
    cascade, registry: { get: (id) => structuredClone(policies.get(id) ?? null) }, controls: { isKillSwitchOn: () => killSwitch },
    audit: { record: async (e) => { audits.push(e); } }
  });
}

/** Both domains' routes as the gateway mounts them, on a free loopback port. */
async function serve() {
  const getRuntime = () => runtime;
  const adminRead = requireSafetyAdminRead({ getToken: () => ADMIN });
  const app = express();
  app.use('/api/kya/agent', ...kyaRawBodyParsers());
  app.use(express.json({ limit: '100kb' }));
  app.use('/api/kya/agent', createKyaIngressRouter({ getRuntime, enabled: () => true }));
  app.use('/api/kya', createKyaAnalystRouter({ getRuntime, getReviewerStore: () => ({ resolve: async (t) => REVIEWERS.get(t) ?? null }), adminWrite: requireSafetyAdmin({ getToken: () => ADMIN }) }));
  app.use('/api/kya', createKyaRouter({ getRuntime, adminRead }));
  app.use('/api/payments/risk', createPaymentsRiskRouter({ getDb: getDbOps, getRuntime: () => ({ ingestionStatus: { enabled: true, reason: null }, ingestion }), adminRead }));
  const server = app.listen(0, '127.0.0.1');
  servers.push(server);
  await new Promise((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });
  return `http://127.0.0.1:${server.address().port}`;
}
const closeServers = () => Promise.all(servers.splice(0).map(s => new Promise((resolve) => { s.close(resolve); s.closeAllConnections(); })));
const call = async (path, token = null) => {
  const res = await fetch(`${origin}${path}`, { headers: token ? { 'x-safety-admin-token': token } : {} });
  return { status: res.status, text: await res.text() };
};

/** A new group reads from the end of the topic: it must be Stable before the first event. */
async function waitStable(ms = 90000) {
  const end = Date.now() + ms;
  for (const { groupId, topic, group } of owned) {
    const stable = await until(async () => {
      goOn();
      try { const d = await group._kafkaConsumer?.describeGroup(); return d?.state === 'Stable' && d.members?.length > 0; } catch { return false; }
    }, Math.max(0, end - Date.now()));
    need(stable, `consumer group ${kafkaGroupOf(groupId, topic)} did not become Stable`);
  }
  await sleep(2000);
}
const readEvents = () => { KYA_TOPICS.forEach((t, i) => { read[t].push(...readers[i].poll('kya2-it', Number.MAX_SAFE_INTEGER).map(m => m.value)); }); };

function captureLogs() {
  for (const level of ['log', 'info', 'warn', 'error']) {
    consoleWas[level] = console[level];
    console[level] = (...args) => { logged.push(args.map(a => (typeof a === 'string' ? a : inspect(a, { depth: 6 }))).join(' ')); consoleWas[level].apply(console, args); };
  }
}
const releaseLogs = () => { for (const [level, was] of Object.entries(consoleWas)) console[level] = was; };

// ---- what must survive ----------------------------------------------------------------------------------------------------

/** The rows of a run as count and digest per table: a changed row shows, not only a missing one. */
async function fingerprint(runId, tables = ALL_ROWS) {
  const out = {};
  for (const table of tables) {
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
/** What is no longer as at the start, by name ([]: nothing). */
async function changedSinceStart({ except = [] } = {}) {
  const now = await takeState();
  return Object.keys(before).filter(k => !except.includes(k)).flatMap((part) => {
    if (typeof before[part] === 'string') return before[part] === now[part] ? [] : [part];
    return [...new Set([...Object.keys(before[part]), ...Object.keys(now[part])])].filter(k => stable(before[part][k]) !== stable(now[part][k])).map(k => `${part}.${k}`);
  });
}
async function assertAsAtStart() {
  const changed = await changedSinceStart();
  if (changed.length) throw new Error(`changed since the start: ${changed.join(', ')}`);
  say('kept runs, policies, modes, controls and counted tables are as at the start');
}

// ---- set-up ---------------------------------------------------------------------------------------------------------------

/** Reads only (one exception outside our data: connecting the streaming engine creates default Kafka topics that do not exist). */
async function checkPreconditions() {
  need(process.env.DB_BACKEND === 'postgres', 'requires DB_BACKEND=postgres');
  need(String(process.env.STREAMING_BACKEND ?? '').toLowerCase() === 'kafka', 'requires STREAMING_BACKEND=kafka');
  need(String(process.env.CACHE_BACKEND ?? '').toLowerCase() === 'redis', 'requires CACHE_BACKEND=redis (REDIS_URL)');
  need(SEED === 3048 && SIM_RUN_ID_RE.test(RUN_ID) && !KEPT_SEEDS.includes(SEED), 'the run is not the one this suite may write');
  await assertKyaPortClosed({ suite: SUITE });   // before any connection is opened

  await initializeDb();
  need(getDbBackendType() === 'postgres', 'requires Postgres reachable (the database factory fell back)');
  for (const t of COUNTED_TABLES) { try { await db().count(t); } catch (err) { need(false, `${t} cannot be read (${codeOf(err)}): apply the migrations up to 031`); } }

  need(Boolean(getRedisClient()), 'requires Redis (CACHE_BACKEND=redis, REDIS_URL)');
  await until(() => isRedisAvailable(), 5000, 100);
  let pong = null;
  try { pong = await getRedisClient().ping(); } catch { /* reported below */ }
  need(pong === 'PONG' && isRedisAvailable(), 'Redis PING did not answer PONG');

  streaming = await getStreamingBackend();
  need(getStreamingBackendType() === 'kafka', 'requires Kafka reachable (the streaming factory fell back)');
  await assertKyaGatewayStopped({ streaming, suite: SUITE });
  await assertGatewayStopped({ streaming, suite: SUITE });

  need(allZero(await countKya({ getDb: getDbOps, runId: RUN_ID })) && allZero(await countPayments({ getDb: getDbOps, runId: RUN_ID })), `rows of ${RUN_ID} already exist (a run id is one seed and one minute): wait a minute or clean that run up`);
  // the sweep of this suite's monitor is not limited to this run
  const stores = createKyaStores({ getDb: getDbOps });
  const since = iso(Date.now() - SWEEP_WINDOW_MS);
  const [log, made] = await Promise.all([stores.requests.listSince(since, SWEEP_SCAN), stores.verifications.listSince(since, SWEEP_SCAN)]);
  const known = new Set(made.rows.map(v => v.requestId));
  need(!log.truncated && !log.rows.some(r => r.route === 'checkout' && !known.has(r.requestId)), 'other checkouts of the last 15 minutes have no verification, and this suite would write one: wait 15 minutes');
  need(!made.rows.some(v => v.reservationId && v.outcome === null), 'other checkouts of the last 15 minutes are not settled, and this suite could write their outcome: wait 15 minutes');
}

async function setUp() {
  captureLogs();
  await checkPreconditions();
  const state = await takeState();
  need(Object.keys(state.policies).length === POLICY_COUNT, `expected ${POLICY_COUNT} policies, found ${Object.keys(state.policies).length}: boot the gateway once on this branch, then stop it`);
  need(KYA_POLICIES.every(id => state.policies[id] && JSON.parse(state.policies[id]).mode === 'shadow'), 'the five TS-KYA policies must be stored in shadow');
  need(Boolean(state.policies[SCAN_POLICY_ID]), `${SCAN_POLICY_ID} is not stored: no page could be scanned`);
  const empty = PAYMENTS_KEPT_RUNS.filter(run => state.runs[run].pay_checkouts.startsWith('0:'));
  need(empty.length === 0, `kept Payments run(s) without a pay_checkouts row: ${empty.join(', ')}. Is this the right database? Comparing nothing with nothing would prove nothing`);
  need(Object.keys(state.runs).some(run => KEPT_SEEDS.some(s => run.startsWith(`KSIM-${s}_`))), 'no kept KYA run in kya_operators. Is this the right database?');
  before = state;
  say(`start: run ${RUN_ID} (if this process dies: npm run payments:simulate -- --cleanup ${RUN_ID}, then npm run kya:simulate -- --cleanup ${RUN_ID}); tables ${JSON.stringify(before.tables)}; other runs ${Object.keys(before.runs).join(',')}`);

  unsubscribe = getEventBus().subscribe('*', (event) => { bus.push(event); });
  getEventBus().publish(PROBE_TYPE, { probe: tag });   // the leak check is not vacuous: this one must arrive
  goOn();

  const safety = safetyFrom(state);
  const getSafetyRuntime = () => safety;
  built = buildKyaServices({
    getDb: getDbOps, secret: KYA_KEY, origin: 'http://127.0.0.1:0', config: loadIngressConfig(), getStreaming: () => tap, getRedis: getRedisClient, isRedisAvailable,
    getAudit: () => safety.audit, getSafetyRuntime, simRunTags: true
  });
  const { verification, settlement } = buildKyaVerification({ getDb: getDbOps, services: built.services, getSafetyRuntime });
  const on = { enabled: true, reason: null };
  runtime = { ...built, services: { ...built.services, verification, settlement }, coreStatus: on, ingressStatus: on, monitorStatus: on, verificationStatus: on, monitor: null };
  runtime.agentTrust = createTrustResolver({ getRuntime: () => runtime });
  ingestion = createPaymentsIngestion({ getDb: getDbOps, secret: PAYMENTS_KEY, groupId: PAYMENTS_GROUP, getAgentTrust: (q) => runtime.agentTrust.resolve(q) });   // no prevention, disputes, model or campaigns

  readers = KYA_TOPICS.map((topic) => { const group = streaming.createConsumerGroup(READER, topic); owned.push({ groupId: READER, topic, group }); return group; });
  monitor = new KyaStreamMonitor({ stores: built.services.stores, streaming, verification, settlement, groupId: GROUP });
  monitor.start();
  runtime.monitor = monitor;
  for (const [group, topic] of [[monitor.groups.requests, KYA_REQUESTS_TOPIC], [monitor.groups.registry, KYA_REGISTRY_TOPIC], [monitor.groups.issuer, PAYMENTS_ISSUER_TOPIC]]) { need(Boolean(group), `no consumer for ${topic}`); owned.push({ groupId: GROUP, topic, group }); }
  await ingestion.start({ streaming });
  for (const { topic, group } of ingestion.groups) owned.push({ groupId: PAYMENTS_GROUP, topic, group });
  await waitStable();

  origin = await serve();
  built.verifier.origin = origin;   // the target URI the ingress rebuilds must be the one the simulator signs
  send = httpTransport(origin);
  analyst = createHttpAnalyst({ origin, adminToken: ADMIN, reviewerTokens: REVIEWER_TOKENS });
  plan = planK2Run({ runId: RUN_ID, seed: SEED, minutes: MINUTES, speed: SPEED });
  await playRun();
  await payWithoutAgent();
}

/** The run in the order of the CLI: pages, plan, labels, settlement, score. */
async function playRun() {
  const { stores, principals } = built.services;
  goOn();
  writing = true;
  await storePages({ plan, stores, nowMs: Date.now() });
  const handOvers = createHandOvers({ plan, stores, publish: (topic, key, value) => tap.produce(topic, key, value) });
  const startMs = Date.now() + 1000;
  const waitFor = async (ms) => { goOn(); for (let w = ms - Date.now(); w > 0; w = ms - Date.now()) await sleep(Math.ceil(w)); goOn(); };
  const outcomes = await runPlan({ plan, origin, send, clock: { now: Date.now, until: waitFor }, toTime: (at) => startMs + at / SPEED, analyst, principals, onCheckout: handOvers.onCheckout });
  goOn();
  handoffs = new Map(handOvers.handoffs);
  const seen = floorOfK2(plan, outcomes, { found: Array(analyst.stats.failed).fill('run:analyst_review_failed') });
  await new GroundTruthStore({ getDb: getDbOps }).writeLabels(RUN_ID, plan.labels, outcomes, { problems: problemCounts(seen.problems), handoffs });
  await awaitSettlement({ getDb: getDbOps, runId: RUN_ID, requestIds: outcomes.filter(o => handoffs.get(o.stepId)?.issuer).map(o => o.requestId), pause: () => sleep(LOG_SETTLE_MS) });
  score = await scoreStoredK2Run({ getDb: getDbOps, runId: RUN_ID, settle: () => sleep(LOG_SETTLE_MS) });
  say(`run ${RUN_ID}: max lag ${outcomes.reduce((m, o) => Math.max(m, o.lagMs ?? 0), 0)} ms, ${JSON.stringify(summaryOfK2(score))}`);
}

/** An ordinary checkout of the same run: no agent, no reference. */
async function payWithoutAgent() {
  const checkoutId = `CHK-PLAIN-${toUpperLetters(tag)}`;
  const principal = { ordinal: EXTRA, principalId: principalIdFor(RUN_ID, EXTRA) };
  const checkout = { counterparty: counterpartyFor(0), amountCents: 1234, currency: 'USD', category: 'books' };
  await tap.produce(PAYMENTS_CHECKOUT_TOPIC, principal.principalId, { ...paymentEventFor({ runId: RUN_ID, principal, checkout, n: EXTRA, nowMs: Date.now() }), checkoutId });
  await tap.produce(PAYMENTS_ISSUER_TOPIC, principal.principalId, issuerEventFor({ runId: RUN_ID, principalId: principal.principalId, checkoutId, n: EXTRA, nowMs: Date.now() }));
  plain = checkoutId;
  const expected = submitted() + 1;
  const complete = async () => { goOn(); const rows = await rowsOf('pay_checkouts'); return rows.length >= expected && rows.every(r => r.eventId && r.issuer); };
  need(await until(complete, 120000, 2000), `Payments did not store ${expected} checkouts with their issuer decision in 120 s`);
}
const rowsOf = (table) => queryAllByRun(db(), table, RUN_ID);
const submitted = () => [...handoffs.values()].filter(h => h.status === 'submitted').length;

beforeAll(() => { setup = setUp(); return setup; }, 540000);

// ---- clean-up -------------------------------------------------------------------------------------------------------------

async function stopConsumers() {
  await monitor?.stop();
  await ingestion?.stop();
}
/** Deletes the run in both domains and proves that it stays deleted: a write that outlived its request may still land on a slow
 *  database, then the run is deleted again, a few times, before this fails. */
async function removeRun() {
  await closeServers();
  await stopConsumers();
  const deleted = {};
  for (let round = 1; ; round++) {
    await sleep(LOG_SETTLE_MS);
    let stuck = null;
    for (const clean of [cleanupPayments, cleanupKya]) {   // Payments first: its cleanup is the one that finds rows by checkout
      try {
        for (const [t, n] of Object.entries(await clean({ getDb: getDbOps, runId: RUN_ID, hasher: createKeyedHasher(KYA_KEY) }))) deleted[t] = (deleted[t] ?? 0) + n;
      } catch (err) {
        if (err?.code !== 'cleanup_stuck') throw err;
        stuck = err;
      }
    }
    await sleep(LOG_SETTLE_MS);
    const left = { kya: await countKya({ getDb: getDbOps, runId: RUN_ID }), payments: await countPayments({ getDb: getDbOps, runId: RUN_ID }) };
    if (allZero(left.kya) && allZero(left.payments)) return deleted;
    if (round === 5) throw stuck ?? new Error(`rows of ${RUN_ID} keep appearing after the cleanup: ${JSON.stringify(left)}`);
  }
}
async function deleteOwnGroups() {
  for (const { group } of owned) {
    await until(() => Boolean(group._kafkaConsumer), 10000);   // the engine connects it in the background
    await group._kafkaConsumer?.disconnect();
  }
  for (const { groupId, topic } of owned) {
    for (let i = 0; ; i++) {
      try { await streaming.admin.deleteGroups([kafkaGroupOf(groupId, topic)]); break; } catch (err) { if (i === 4) throw err; await sleep(1000); }
    }
  }
}

afterAll(async () => {
  aborted = true;
  const failures = [];
  const attempt = async (what, work) => { try { await work(); } catch (err) { failures.push(`${what}: ${codeOf(err)}`); console.warn(`[kya-2] ${what} failed: ${codeOf(err)}`); } };
  // a beforeAll that timed out still runs: it stops at its next step
  await Promise.race([Promise.resolve(setup).catch(() => {}), sleep(90000)]);
  await attempt('unsubscribe', async () => unsubscribe?.());
  await attempt('server close', closeServers);
  await attempt('consumer stop', stopConsumers);
  if (writing && !cleaned) {
    await attempt(`cleanup of ${RUN_ID} (by hand: payments:simulate and kya:simulate -- --cleanup ${RUN_ID})`, async () => { say(`cleanup after a failure: deleted ${JSON.stringify(await removeRun())}`); });
    await attempt('comparison with the start state', assertAsAtStart);
  }
  await attempt(`Kafka groups ${GROUP}, ${READER}, ${PAYMENTS_GROUP}`, deleteOwnGroups);
  if (writing) {
    await attempt('last look for late rows', async () => {
      await sleep(5000);
      if (allZero(await countKya({ getDb: getDbOps, runId: RUN_ID })) && allZero(await countPayments({ getDb: getDbOps, runId: RUN_ID }))) return;
      say(`rows written after the cleanup: deleted ${JSON.stringify(await removeRun())}`);
      await assertAsAtStart();
    });
    say(`NEXT: after the gateway has restarted and settled, run npm run payments:simulate -- --cleanup ${RUN_ID} and npm run kya:simulate -- --cleanup ${RUN_ID} (its Payments consumer reads this run's events again)`);
  }
  await attempt('Kafka disconnect', async () => { await streaming?.producer?.disconnect(); await streaming?.admin?.disconnect(); });
  await attempt('Redis close', closeRedis);
  releaseLogs();
  if (failures.length) throw new Error(`${SUITE}: ${failures.join('; ')}`);
}, 420000);

// ---- a checkout outside the plan (it carries the run id like the plan's) --------------------------------------------------------

let extraN = EXTRA;
const signed = (fields) => signedRequest({ origin, runId: RUN_ID, nowMs: Date.now(), nonce: nonceFor(RUN_ID, extraN++, 'it'), ...fields });
async function verified(req, code) {
  const r = await send(req);
  expect({ status: r.status, verdict: r.json?.verdict ?? null, codes: r.json?.codes ?? null }).toEqual({ status: 200, verdict: 'verified', codes: [code] });
  return r.json;
}
/** A new agent of a benign operator of the run, with a mandate -> a function that signs one checkout. */
async function extraBuyer() {
  const op = plan.world.operators.find(o => o.role === 'benign');
  const ctx = createRunContext(plan);
  const operatorId = ctx.operatorIdOf(op.ordinal);
  const root = { method: 'POST', operatorId, signer: ctx.key(op.rootKeyLabel) };
  const { ref: agentId } = await verified(signed({ ...root, path: `/api/kya/agent/operators/${operatorId}/agents`, body: { agentRef: agentRefFor(RUN_ID, EXTRA), purpose: 'shopping', categories: ['books'] } }), 'agent_registered');
  const key = deriveKeyPair(RUN_ID, 'it:buyer');
  const holder = deriveKeyPair(RUN_ID, 'it:principal');
  await verified(signed({ ...root, path: `/api/kya/agent/operators/${operatorId}/agents/${agentId}/keys`, body: { publicKey: key.publicJwk, validTo: iso(Date.now() + 3600000) } }), 'key_registered');
  const { credentialId } = await built.services.principals.enroll({ principalId: principalIdFor(RUN_ID, EXTRA), publicJwk: holder.publicJwk, runId: RUN_ID, simulated: true });
  const nowMs = Date.now();
  const mandate = { v: 1, credentialId, agentId, currency: 'USD', perPurchaseCapCents: 5000, cumulativeCapCents: 20000, categories: ['books'], issuedAt: iso(nowMs), expiresAt: iso(nowMs + 86400000), nonce: nonceFor(RUN_ID, extraN++, 'mandate') };
  const agent = { method: 'POST', operatorId, signer: key };
  const { ref: mandateId } = await verified(signed({ ...agent, path: '/api/kya/agent/mandates', body: { mandate, principalSignature: signMandate(mandate, holder) } }), 'mandate_created');
  return (n, amountCents) => signed({ ...agent, path: '/api/kya/agent/checkout', body: { mandateId, checkoutRef: checkoutRefFor(RUN_ID, EXTRA + n), amountCents, currency: 'USD', counterparty: counterpartyFor(0), category: 'books' } });
}
const isLive = (r) => r.state !== 'released';
const unbalanced = (mandates) => mandates.filter(m => m.spentCents !== sumOf(Object.values(m.reservations ?? {}).filter(isLive), r => r.amountCents));

// ---- cases ----------------------------------------------------------------------------------------------------------------

describe('KYA K2 on the production stack', () => {
  it('1. 40 policies: the five of KYA in shadow, every row, mode, manifest and control as at the start; what fired was only recorded', async () => {
    const now = await snapshotSafety(db());
    expect(Object.keys(now.policies)).toHaveLength(POLICY_COUNT);
    expect(Object.keys(now.policies).filter(id => id.startsWith('TS-KYA-')).sort()).toEqual(KYA_POLICIES);
    for (const id of KYA_POLICIES) expect(JSON.parse(now.policies[id]).mode, id).toBe('shadow');
    expect(await changedSinceStart({ except: ['tables'] })).toEqual([]);
    const actions = await rowsOf('kya_actions');
    expect(actions.length).toBeGreaterThan(0);
    expect(actions.filter(a => a.mode !== 'shadow' || a.outcome !== 'would_have' || a.fallback !== null)).toEqual([]);
    expect((await rowsOf('kya_verifications')).filter(v => !['submit', 'duplicate'].includes(v.decision))).toEqual([]);
    say(`policies: ${POLICY_COUNT}, unchanged; ${actions.length} would-have actions, none carried out`);
  });

  it('2. every checkout has one verification; no purchase outside its mandate is verified; each race is exact on Postgres and Redis', async () => {
    const failure = failureOfK2(score);   // every problem by count
    if (failure) throw new Error(score.problems.some(p => p.endsWith(':lag_exceeded')) && !score.floor.acceptedAttacks && !score.outOfScopeVerified
      ? `lag_exceeded: the host is too slow for the plan's timing, so this is no result: run again on a quiet host. All of it: ${failure}` : failure);
    const checkouts = (await rowsOf('kya_requests')).filter(r => r.route === 'checkout');
    const rows = await rowsOf('kya_verifications');
    expect(checkouts.length).toBeGreaterThan(100);
    expect(rows.map(v => v.requestId).sort()).toEqual(checkouts.map(r => r.requestId).sort());
    expect(rows.filter(v => v.verificationId !== verificationIdFor(v.requestId) || v.checkoutId !== checkoutIdFor(v.requestId))).toEqual([]);
    expect(score.outOfScopeVerified).toBe(0);
    expect(score.races.length).toBeGreaterThanOrEqual(2);
    for (const race of score.races) expect(race).toEqual({ sent: RACE.size, verified: RACE.holds, refused: RACE.size - RACE.holds, withinCap: true });
    expect(built.nonceStore.status()).toMatchObject({ unavailable: 0 });   // the replay check of all of them ran on Redis
    say(`verification: ${rows.length} of ${checkouts.length} checkouts, 0 out-of-scope verified, ${score.races.length} races at ${RACE.holds} of ${RACE.size}; verifyMs ${JSON.stringify(score.verifyMs)}`);
    say(`hijack (rules only, printed and not judged): ${JSON.stringify(score.hijack)}`);
  });

  it('3. an agent checkout carries its verification in pay_scores; a checkout without a reference has none of the new keys', async () => {
    const s = ingestion.status();
    // first: a checkout whose trust answer came too late also differs from its verification below
    if (s.agentTrustTimeouts > 0 || s.agentTrustUnavailable > 0) throw new Error(`host too slow, repeat the run: the agent-trust check timed out ${s.agentTrustTimeouts} times and was unavailable for ${s.agentTrustUnavailable} checkouts, so this is no result`);
    const checkouts = await rowsOf('pay_checkouts');
    const scores = new Map((await rowsOf('pay_scores')).map(s => [s.checkoutId, s]));
    const agentRows = checkouts.filter(c => c.agentRequestRef !== undefined);
    expect(agentRows).toHaveLength(submitted());
    expect(checkouts).toHaveLength(submitted() + 1);
    const verifications = new Map((await rowsOf('kya_verifications')).map(v => [v.checkoutId, v]));
    const differing = agentRows.filter((c) => {
      const s = scores.get(c.checkoutId); const v = verifications.get(c.checkoutId);
      const t = s?.agentTrust;
      return !t || !v || c.agentRequestRef !== v.requestId || t.result !== v.result || t.mandateCheck !== v.mandateCheck || t.hijackLevel !== v.hijack.level || s.value < t.baseValue || (v.result === 'invalid' && !['high', 'critical'].includes(s.band));
    });
    expect(differing.map(c => c.checkoutId)).toEqual([]);
    expect({ open: s.agentTrustGuardOpen, failed: s.failed, rejected: s.rejected }).toEqual({ open: false, failed: 0, rejected: 0 });
    // hashes and shop ids are made of the letters a-p: these words can only come from a key or a code
    for (const row of [checkouts.find(c => c.checkoutId === plain), scores.get(plain)]) { expect(row).toBeTruthy(); expect(JSON.stringify(row)).not.toMatch(/agent|kya/i); }
    const answer = await call('/api/payments/risk/checkouts?hours=1&limit=200', ADMIN);
    expect(answer.status).toBe(200);
    const shown = JSON.parse(answer.text).data.checkouts.filter(c => c.runId === RUN_ID);
    expect(shown.some(c => c.checkoutId === plain)).toBe(true);
    expect(shown.filter(c => Object.hasOwn(c, 'agentTrust') === (c.checkoutId === plain))).toEqual([]);
    say(`payments: ${agentRows.length} agent checkouts with their trust block, 1 without a reference and without a new key; scoring ${JSON.stringify(s.latencyMs)}`);
  });

  it('4. settlement: spentCents equals the live reservations on every mandate; approved is settled, declined is given back', async () => {
    const mandates = await rowsOf('kya_mandates');
    const reservations = mandates.flatMap(m => Object.values(m.reservations ?? {}));
    expect(mandates.length).toBeGreaterThan(0);
    expect(unbalanced(mandates).map(m => m.mandateId)).toEqual([]);
    expect(mandates.filter(m => m.spentCents > m.scope.cumulativeCapCents).map(m => m.mandateId)).toEqual([]);
    const issuerOf = new Map((await rowsOf('pay_checkouts')).map(c => [c.checkoutId, c.issuer.decision]));
    const expected = { approved: 'settled', declined: 'released' };
    const wrong = (await rowsOf('kya_verifications')).filter(v => v.reservationId && v.decision === 'submit' && issuerOf.has(v.checkoutId) && v.outcome !== expected[issuerOf.get(v.checkoutId)]);
    expect(wrong.map(v => v.verificationId)).toEqual([]);
    const count = (state) => reservations.filter(r => (r.state ?? 'held') === state).length;
    expect(count('settled')).toBeGreaterThan(0);
    expect(count('released')).toBeGreaterThan(0);
    say(`settlement: ${mandates.length} mandates balanced; settled ${count('settled')}, released ${count('released')}, held ${count('held')}`);
  });

  it('5a. a redelivered batch adds no row and changes none', async () => {
    const of = (topic, keep = () => true) => published.filter(e => e.topic === topic && e.value.checkoutId !== plain && keep(e.value)).slice(-20);
    const batch = [...of(KYA_REQUESTS_TOPIC, v => v.route === 'checkout'), ...of(PAYMENTS_CHECKOUT_TOPIC), ...of(PAYMENTS_ISSUER_TOPIC)];
    expect(batch).toHaveLength(60);
    const { verification, settlement } = runtime.services;
    const counts = () => ({ exists: verification.status().exists, issuer: settlement.status().received, payments: ingestion.status().duplicates });
    const was = { rows: await fingerprint(RUN_ID), ...counts() };
    for (const { topic, key, value } of batch) await streaming.produce(topic, key, value);
    const arrived = () => { const c = counts(); return c.exists >= was.exists + 20 && c.issuer >= was.issuer + 20 && c.payments >= was.payments + 40; };
    expect(await until(arrived, 60000), `redelivered events were not all read: ${JSON.stringify(counts())}`).toBe(true);
    await sleep(LOG_SETTLE_MS);
    expect(await fingerprint(RUN_ID)).toEqual(was.rows);
    say('redelivery: 60 events read again, no row added or changed');
  });

  it('5b. a checkout whose event is lost is verified by the sweep', async () => {
    const { verification, stores } = runtime.services;
    const checkout = await extraBuyer();
    const swept = verification.status().swept;
    lose = (topic, value) => topic === KYA_REQUESTS_TOPIC && value.route === 'checkout';
    let requestId;
    try {
      ({ requestId } = await verified(checkout(1, 1500), 'reservation_ok'));
      expect(await until(() => lost.length === 1, 10000, 100)).toBe(true);
    } finally { lose = null; }
    expect(lost[0].requestId).toBe(requestId);
    await sleep(5000);
    expect(await stores.verifications.get(verificationIdFor(requestId))).toBeNull();   // nothing but the sweep can find it
    const startMs = Date.now();
    expect(await until(async () => Boolean(await stores.verifications.get(verificationIdFor(requestId))), SWEEP_MIN_AGE_MS + 2 * SWEEP_EVERY_MS + 15000, 1000)).toBe(true);
    expect(await stores.verifications.get(verificationIdFor(requestId))).toMatchObject({ requestId, result: 'verified', mandateCheck: 'in_scope', amountCents: 1500, currency: 'USD', decision: 'submit', runId: RUN_ID });
    expect(await until(() => verification.status().swept === swept + 1, 5000, 100)).toBe(true);
    say(`lost event: found by the sweep ${Math.round((Date.now() - startMs) / 1000) + 5} s after the checkout`);
  }, 240000);

  it('6. no identity on Kafka, in the risk events, on the open routes, on the WebSocket or in the logs', async () => {
    const sent = published.filter(e => KYA_TOPICS.includes(e.topic));
    await until(() => { readEvents(); return KYA_TOPICS.reduce((n, t) => n + read[t].length, 0) >= sent.length; }, 30000);
    const [keys, pages, riskRows] = [await rowsOf('kya_keys'), await rowsOf('kya_pages'), await rowsOf('risk_events')];
    const pageTexts = [...new Set(pages.map(p => p.text.slice(0, 60)).filter(t => t.length >= 20))].flatMap(t => [t, JSON.stringify(t).slice(1, -1)]);
    const keyIds = keys.flatMap(k => [k.keyId, k.publicJwk.x]);
    expect(Math.min(pageTexts.length, keyIds.length)).toBeGreaterThan(10);
    const clean = (where, text, more = []) => {
      for (const re of [...IDENTITY, ...more]) expect(re.exec(text)?.[0] ?? null, `${where} ${re}`).toBeNull();
      expect(pageTexts.filter(t => text.includes(t)).length, `${where}: page texts`).toBe(0);
      expect(keyIds.filter(k => text.includes(k)).length, `${where}: key ids`).toBe(0);
    };
    for (const topic of KYA_TOPICS) {
      expect(read[topic].length, topic).toBeGreaterThan(0);
      clean(topic, JSON.stringify(read[topic]));
    }
    const own = riskRows.filter(r => r.domain === 'kya');
    expect(own.length).toBeGreaterThan(0);
    clean('risk events', JSON.stringify(own), [/K(?:OP|AG|KY|PC|MD|RQ|RS|EV|AC)-[A-P]{4}/, /CHK-/]);
    expect(own.filter(r => r.riskScore !== null || r.simulated !== true)).toEqual([]);
    for (const path of ['/api/kya/status', '/api/kya/overview?hours=1', '/api/payments/risk/status', '/api/payments/risk/overview?hours=1']) {
      const { status, text } = await call(path);
      expect(status, path).toBe(200);
      clean(path, text, [ANY_ID]);
    }
    expect(JSON.parse((await call('/api/kya/overview?hours=1')).text).data.verifications.total).toBeGreaterThan(100);   // real data, not an empty answer
    for (const path of ['/api/kya/verifications', '/api/kya/actions', `/api/kya/verifications/${(await rowsOf('kya_verifications'))[0].verificationId}`]) {
      for (const token of [null, 'wrong-token']) expect((await call(path, token)).status, path).toBe(401);
      const { status, text } = await call(path, ADMIN);
      expect(status, path).toBe(200);
      clean(path, text);
    }
    expect(bus.some(e => e.type === PROBE_TYPE)).toBe(true);
    const busText = bus.map(e => JSON.stringify(e)).join('\n');
    clean('WebSocket bus', busText, [ANY_ID, /kya\.|payments[.:](?:checkout|issuer)/]);
    expect(logged.some(l => l.includes(RUN_ID))).toBe(true);   // the capture works
    clean('logs', logged.join('\n'));
    say(`identity scan: ${sent.length} kya.* events, ${own.length} risk events, 4 open and 3 admin routes, ${bus.length} bus events, ${logged.length} log lines`);
  });

  it('7. cleanup: no row of the run is left in either domain; kept runs, tables, policies, modes and controls are as at the start', async () => {
    expect(unbalanced(await rowsOf('kya_mandates')).map(m => m.mandateId)).toEqual([]);   // still, after the redelivery and the sweep
    const deleted = await removeRun();
    for (const t of ['kya_requests', 'kya_verifications', 'kya_actions', 'kya_pages', 'kya_mandates', 'pay_checkouts', 'pay_scores', 'pay_cards', 'risk_events']) expect(deleted[t], t).toBeGreaterThan(0);
    for (const t of ALL_ROWS) expect(await rowsOf(t), t).toHaveLength(0);   // read directly, whatever the domain
    expect(await countPaymentsRows({ getDb: getDbOps, runId: RUN_ID })).toEqual({});
    expect(await changedSinceStart()).toEqual([]);
    cleaned = true;
    say(`cleanup ${JSON.stringify(deleted)}; everything else as at the start; ${audits.length} audit entries captured, none stored`);
  }, 300000);
});
