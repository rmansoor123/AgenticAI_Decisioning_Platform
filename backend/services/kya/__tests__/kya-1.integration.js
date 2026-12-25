// backend/services/kya/__tests__/kya-1.integration.js
/**
 * Know Your Agent K1 (identity & credentials) on the production stack (plan K1 Task 14a; run by the controller only, in 14b).
 *
 * Prerequisites: Postgres with migration 030, Kafka and Redis up; DB_BACKEND=postgres, STREAMING_BACKEND=kafka,
 * CACHE_BACKEND=redis; the gateway STOPPED (checked: helpers/gateway-guard.js). Free: no LLM, no paid call.
 *
 * One simulator run (KYA_IT_SEED, default 3047 — never a kept, floor or reserved seed; 10 simulated minutes at speed 10 = 60
 * real seconds) goes through the real ingress, admin and analyst routers in this process (composed as boot does it:
 * buildKyaServices) on Postgres, Redis and Kafka, under a TEST-ONLY hash key ('c5' x 32): the .env key is never read here.
 * Audit entries go to an array, so none becomes permanent. Then a few requests outside the plan, by an extra agent of one of
 * the run's operators.
 *
 * Next to data that must survive: every precondition is proven, and the start state recorded, before the first row is written.
 * Every row carries the run id (the header SIM_RUN_HEADER, or the entity it belongs to), so cleanupRun() removes exactly this run;
 * afterAll does it when the cleanup case did not, also after a beforeAll that failed half-way, and then proves the rest
 * unchanged. Redis: only kya:* keys, written by the services, left to their TTL (<= 70 s, the
 * application counter <= 2 h; the behaviour counters of other K3 runs, which this suite does not write: their own window); no FLUSH, no KEYS. Kafka: two
 * consumer groups of its own, deleted at the end; its events stay in the shared kya.* topics until retention. The monitor of a
 * restarted gateway (it writes nothing) resumes only on partitions where its group has a committed offset, that is where it
 * consumed KYA events before; elsewhere it starts at the end of the topic. On the resumed partitions it counts the request events as `unmatched`
 * and the registry events under `registryEvents` / `byType`. Without earlier KYA traffic all of these correctly stay 0.
 *
 * The run is scored right after its last step (scoreStoredRun, as the CLI and kya:floor-live do): a later request that carries
 * the run id has no label and would make the run incomplete. A host too slow for the plan's timing fails as `lag_exceeded`,
 * which says nothing about detection. Summary lines are prefixed [kya-1].
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import express from 'express';
import { createHash, randomBytes } from 'crypto';
import { initializeDb, getDbOps, getDbBackendType } from '../../../shared/common/database-factory.js';
import { getStreamingBackend, getStreamingBackendType } from '../../../streaming/streaming-factory.js';
import { getRedisClient, isRedisAvailable, closeRedis } from '../../../shared/common/redis-client.js';
import { getEventBus } from '../../../gateway/websocket/event-bus.js';
import { createKeyedHasher } from '../../../agents/core/agent-identity/hashing.js';
import { NONCE_TTL_MS } from '../../../agents/core/agent-identity/signature-base.js';
import { queryAllByRun, queryAllWhere } from '../../../agents/core/account-security/fields.js';
import { requireSafetyAdmin, requireSafetyAdminRead } from '../../trust-safety/api/admin-auth.js';
import { KYA_KEPT_SEEDS, KYA_IT_DEFAULT_SEED, KYA_FLOOR_SEEDS, assertK1Seed } from '../../../evaluation/kya/seeds.js';
import { snapshotSafety, countTables, stripProductionEvidence, stable } from '../../ato/__tests__/helpers/stack.js';
import { buildKyaServices } from '../services.js';
import { loadIngressConfig } from '../boot.js';
import { createKyaIngressRouter, kyaRawBodyParsers } from '../ingress.js';
import { createKyaRouter } from '../api.js';
import { createKyaAnalystRouter } from '../analyst-api.js';
import { KYA_TABLES } from '../tables.js';
import { STORE_FIELDS } from '../stores.js';
import { REQUEST_EVENT_KEYS, REGISTRY_EVENT_KEYS } from '../events.js';
import { NONCE_PREFIX } from '../nonce-store.js';
import { readFileSync } from 'fs';
import { RATE_PREFIX } from '../rate-limit.js';
import { counterPlan } from '../../../agents/core/agent-identity/behaviour-features.js';
import { COUNTER_LIMITS, KYA_COUNTER_PREFIX } from '../behaviour/counters.js';
import { keyRefFor } from '../ids.js';
import { KYA_REQUESTS_TOPIC, KYA_REGISTRY_TOPIC, KYA_AUDIT_TYPES, SIM_RUN_ID_RE } from '../constants.js';
import { planRun } from '../simulator/plan.js';
import { runPlan, createRunContext } from '../simulator/runner.js';
import { httpTransport, signedRequest, signMandate } from '../simulator/agent-client.js';
import { createHttpAnalyst } from '../simulator/analyst-client.js';
import { APPLICATIONS } from '../simulator/catalog.js';
import { deriveKeyPair } from '../simulator/keys.js';
import { simRunIdFor, principalIdFor, agentRefFor, checkoutRefFor, counterpartyFor, nonceFor } from '../simulator/ids.js';
import { GroundTruthStore } from '../simulator/ground-truth-store.js';
import { scoreOutcomes, scoreStoredRun, problemCounts, summaryOf, failureOf, LOG_SETTLE_MS } from '../simulator/score.js';
import { cleanupRun, countRunRows, RUN_TABLES } from '../simulator/cleanup.js';
import { assertKyaPortClosed, assertKyaGatewayStopped, kafkaGroupOf } from './helpers/gateway-guard.js';

const SUITE = 'kya-1.integration';
const seedText = process.env.KYA_IT_SEED || String(KYA_IT_DEFAULT_SEED);   // unset or empty: the default, never seed 0
if (!/^\d{1,6}$/.test(seedText)) throw new Error(`KYA_IT_SEED must be plain digits (default ${KYA_IT_DEFAULT_SEED})`);
const SEED = assertK1Seed(Number(seedText));
if (Object.values(KYA_KEPT_SEEDS).includes(SEED)) throw new Error(`KYA_IT_SEED ${SEED} is a kept run's seed; pick another (default ${KYA_IT_DEFAULT_SEED})`);
if (KYA_FLOOR_SEEDS.includes(SEED)) throw new Error(`KYA_IT_SEED ${SEED} is a floor seed (offline evaluation only); pick another (default ${KYA_IT_DEFAULT_SEED})`);
const MINUTES = 10;
const SPEED = 10;
const RUN_ID = simRunIdFor(SEED, Math.floor(Date.now() / 60000) * 60000);
const TEST_KEY = 'c5'.repeat(32);
const tag = randomBytes(3).toString('hex');
const GROUP = `kya-it-${tag}`;
const TOPICS = Object.freeze([KYA_REQUESTS_TOPIC, KYA_REGISTRY_TOPIC]);
const PROBE_TYPE = `kya-it:probe-${tag}`;
/** Local secrets of the in-process routers: no gateway knows them. */
const ADMIN = `kya-it-admin-${randomBytes(12).toString('hex')}`;
const REVIEWER_TOKENS = ['a', 'b'].map(x => `kya-it-reviewer-${x}-${randomBytes(12).toString('hex')}`);
const REVIEWERS = new Map(REVIEWER_TOKENS.map((t, i) => [t, { reviewerId: `kya-it-${'ab'[i]}`, active: true }]));
const POLICY_COUNT = 40;
const KYA_TABLE_NAMES = Object.keys(KYA_TABLES);
const OTHER_TABLES = Object.freeze(['pay_checkouts', 'pay_scores', 'pay_actions', 'pay_disputes', 'pay_campaigns', 'financial_ledger', 'risk_events', 'cases', 'auth_events', 'ato_actions', 'ato_campaigns', 'sellers', 'safety_verdicts', 'safety_audit_log']);
const PAYMENTS_KEPT_RUNS = Object.freeze(['PSIM-1616_20261216T2231', 'PSIM-2626_20261217T0337', 'PSIM-3636_20261218T0139', 'PSIM-4646_20261220T2052']);
const LABEL_FIELDS = Object.freeze(['labelId', 'runId', 'simulated', 'stepId', 'class', 'kind', 'expectedCode', 'afterStep', 'requestId', 'status', 'verdict', 'codes', 'problem', 'lagMs', 'lagLimitMs', 'runLabels', 'runProblems']);
const ID_ANYWHERE = /K(?:OP|AG|KY|PC|MD|RQ|RS|EV|GT)-[A-P]{4}|KSIM-|BYR-|SLR-/;
const KEYED_HASH = /k(?:pr|ln|rg|dm|nc|ip|kh)_[a-p]{8}/;
const IPV4 = /\b\d{1,3}(?:\.\d{1,3}){3}\b/;
const BURST = 125;       // more than one key may send in a window
const CONCURRENCY = 10;

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const db = () => getDbOps();
const need = (ok, msg) => { if (!ok) throw new Error(`${SUITE}: ${msg}`); };
const say = (m) => console.log(`[kya-1] ${m}`);
const codeOf = (err) => String(err?.code || err?.message || err).slice(0, 160);
const iso = (ms) => new Date(ms).toISOString();

const config = loadIngressConfig();
const hasher = createKeyedHasher(TEST_KEY);
const audits = [];
const bus = [];
const servers = [];
const sent = [];                 // every request of this suite and its answer
const events = Object.fromEntries(TOPICS.map(t => [t, []]));
let streaming = null; let groups = []; let unsubscribe = null;
let before = null;               // the start state; set before the first write
let writing = false;             // from here on this run may have rows
let cleaned = false; let aborted = false; let setup = null;
let plan; let built; let origin; let send; let analyst; let score; let maxLagMs = 0;

// ---- the stack ------------------------------------------------------------------------------------------------------------

const buildServices = ({ redis = true } = {}) => buildKyaServices({
  getDb: getDbOps, secret: TEST_KEY, origin: 'http://127.0.0.1:0', config, getStreaming: () => streaming, getRedis: getRedisClient,
  isRedisAvailable: redis ? isRedisAvailable : () => false, getAudit: () => ({ record: async (e) => { audits.push(e); } }), simRunTags: true   // a gateway needs KYA_SIM_RUN_TAGS=true for it
});

/** The KYA routes as the gateway mounts them, on a free loopback port. */
async function serve(services) {
  const runtime = { ...services, coreStatus: { enabled: true, reason: null }, ingressStatus: { enabled: true, reason: null } };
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

/** A transport that keeps what was sent: the leak checks need the raw nonces. */
function recording(transport) {
  return async (req) => {
    const res = await transport(req);
    sent.push({ req, res });
    return res;
  };
}
const nonceOf = (req) => /nonce="([^"]+)"/.exec([req.headers['signature-input']].flat()[0] ?? '')?.[1] ?? null;

/** A new group reads from the end of the topic: it must be Stable before the first event. */
async function waitStable(list, ms = 60000) {
  const end = Date.now() + ms;
  for (const g of list) {
    for (;;) {
      if (Date.now() > end) throw new Error(`${SUITE}: consumer group ${GROUP} did not become Stable`);
      try { const d = await g._kafkaConsumer?.describeGroup(); if (d?.state === 'Stable' && d.members?.length) break; } catch { /* still forming */ }
      await sleep(500);
    }
  }
  await sleep(2000);
}
const readEvents = () => { TOPICS.forEach((t, i) => { events[t].push(...groups[i].poll('kya-it', Number.MAX_SAFE_INTEGER).map(m => m.value)); }); };

// ---- what must survive ----------------------------------------------------------------------------------------------------

const paymentsKept = async () => Object.fromEntries(await Promise.all(PAYMENTS_KEPT_RUNS.map(async r => [r, (await queryAllByRun(db(), 'pay_checkouts', r)).length])));
/** The rows of a run as count and digest per table: a changed row shows, not only a missing one. */
async function fingerprint(runId) {
  const out = {};
  for (const [table] of RUN_TABLES) {
    const rows = (await queryAllByRun(db(), table, runId)).map(stable).sort();
    out[table] = `${rows.length}:${createHash('sha256').update(rows.join('\n')).digest('hex').slice(0, 16)}`;
  }
  return out;
}
/** Every KYA run in the registry but this one: distinct run ids of kya_operators, whatever their seed. */
async function otherKyaRuns() {
  const rows = await queryAllWhere(db(), 'kya_operators', '', [], (o) => typeof o.runId === 'string' && o.runId !== RUN_ID);
  const runs = [...new Set(rows.map(o => o.runId))].sort();
  return Object.fromEntries(await Promise.all(runs.map(async r => [r, await fingerprint(r)])));
}
async function takeState() {
  const safety = await snapshotSafety(db());
  return {
    policies: stripProductionEvidence(safety.policies), modes: safety.modes, manifests: safety.manifests, controls: safety.controls,
    tables: await countTables(db(), OTHER_TABLES), kyaTables: await countTables(db(), KYA_TABLE_NAMES), kyaRuns: await otherKyaRuns(), paymentsKept: await paymentsKept()
  };
}
/** What is no longer as at the start, by name ([]: nothing). `except`: parts the caller judges itself. */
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
  say('kept runs, policies, modes and counted tables are as at the start');
}

// ---- requests outside the plan (they carry the run id like the plan's) --------------------------------------------------------

const EXTRA = 900000;            // ordinals no plan reaches
let extraN = EXTRA;
const itKey = (label) => deriveKeyPair(RUN_ID, `it:${label}`);
const signed = (fields) => signedRequest({ origin, runId: RUN_ID, nowMs: Date.now(), nonce: nonceFor(RUN_ID, extraN++, 'it'), ...fields });
const answer = (r) => ({ status: r.status, verdict: r.json?.verdict ?? null, codes: r.json?.codes ?? null });
const VERIFIED = { status: 200, verdict: 'verified', codes: [] };
const refused = (...codes) => ({ status: 401, verdict: 'invalid', codes });

let extraAgent = null;
/** An agent with three keys of its own (one per case, so no case uses up another's rate limit; the plan's keys end about two
 *  real minutes after they were registered), registered through the ingress with the root key of a benign operator of the run. */
function extra() {
  extraAgent ??= (async () => {
    const op = plan.world.operators.find(o => o.role === 'benign');
    const ctx = createRunContext(plan);
    const operatorId = ctx.operatorIdOf(op.ordinal);
    const root = { operatorId, signer: ctx.key(op.rootKeyLabel) };
    const reg = await send(signed({ method: 'POST', path: `/api/kya/agent/operators/${operatorId}/agents`, body: { agentRef: agentRefFor(RUN_ID, EXTRA), purpose: 'shopping', categories: ['books'] }, ...root }));
    expect(answer(reg)).toEqual({ ...VERIFIED, codes: ['agent_registered'] });
    const agentId = reg.json.ref;
    const keys = Object.fromEntries(['replay', 'cap', 'victim'].map(k => [k, itKey(k)]));
    for (const key of Object.values(keys)) {
      const r = await send(signed({ method: 'POST', path: `/api/kya/agent/operators/${operatorId}/agents/${agentId}/keys`, body: { publicKey: key.publicJwk, validTo: iso(Date.now() + 3600000) }, ...root }));
      expect(answer(r)).toEqual({ ...VERIFIED, codes: ['key_registered'] });
    }
    return { operatorId, agentId, keys };
  })();
  return extraAgent;
}
const whoami = (a, key, fields = {}) => signed({ method: 'GET', path: '/api/kya/agent/whoami', operatorId: a.operatorId, signer: key, ...fields });

/** Runs the jobs, CONCURRENCY at a time; the results in order. */
async function pooled(jobs, limit = CONCURRENCY) {
  const out = []; let next = 0;
  await Promise.all(Array.from({ length: limit }, async () => { while (next < jobs.length) { const i = next++; out[i] = await jobs[i](); } }));
  return out;
}
const WINDOW_MS = config.rateLimits.key.windowSec * 1000;
const bucketNow = () => Math.floor(Date.now() / WINDOW_MS);
const nextWindow = () => sleep(WINDOW_MS - (Date.now() % WINDOW_MS) + 50);

/** SCAN, never KEYS (which blocks the shared Redis). */
async function scanKya() {
  const out = new Set();
  let cursor = '0';
  do {
    const [next, batch] = await getRedisClient().scan(cursor, 'MATCH', 'kya:*', 'COUNT', 1000);
    for (const k of batch) out.add(k);
    cursor = next;
  } while (cursor !== '0');
  return [...out];
}
const call = async (path, { token = null, method = 'GET' } = {}) => {
  const res = await fetch(`${origin}/api/kya${path}`, { method, headers: token ? { 'x-safety-admin-token': token } : {} });
  return { status: res.status, text: await res.text() };
};
const runRows = async () => Object.fromEntries(await Promise.all(RUN_TABLES.map(async ([t]) => [t, await queryAllByRun(db(), t, RUN_ID)])));

// ---- set-up ---------------------------------------------------------------------------------------------------------------

/** Reads only (one exception outside our data: connecting the streaming engine creates default Kafka topics that do not exist). */
async function checkPreconditions() {
  need(process.env.DB_BACKEND === 'postgres', 'requires DB_BACKEND=postgres');
  need(String(process.env.STREAMING_BACKEND ?? '').toLowerCase() === 'kafka', 'requires STREAMING_BACKEND=kafka');
  need(String(process.env.CACHE_BACKEND ?? '').toLowerCase() === 'redis', 'requires CACHE_BACKEND=redis (REDIS_URL)');
  need(SIM_RUN_ID_RE.test(RUN_ID), 'the run id is not a simulator run id');
  await assertKyaPortClosed({ suite: SUITE });   // before any connection is opened

  await initializeDb();
  need(getDbBackendType() === 'postgres', 'requires Postgres reachable (the database factory fell back)');
  for (const t of KYA_TABLE_NAMES) { try { await db().count(t); } catch (err) { need(false, `${t} cannot be read (${codeOf(err)}): apply migration 030`); } }

  need(Boolean(getRedisClient()), 'requires Redis (CACHE_BACKEND=redis, REDIS_URL)');
  for (let i = 0; i < 50 && !isRedisAvailable(); i++) await sleep(100);
  let pong = null;
  try { pong = await getRedisClient().ping(); } catch { /* reported below */ }
  need(pong === 'PONG' && isRedisAvailable(), 'Redis PING did not answer PONG');

  streaming = await getStreamingBackend();
  need(getStreamingBackendType() === 'kafka', 'requires Kafka reachable (the streaming factory fell back)');
  await assertKyaGatewayStopped({ streaming, suite: SUITE });

  need(Object.values(await countRunRows({ getDb: getDbOps, runId: RUN_ID })).every(n => n === 0), `rows of ${RUN_ID} already exist (a run id is one seed and one minute): wait a minute or clean that run up`);
}

async function setUp() {
  const goOn = () => need(!aborted, 'stopped: the suite is shutting down');
  await checkPreconditions();
  const state = await takeState();
  need(Object.keys(state.policies).length === POLICY_COUNT, `expected ${POLICY_COUNT} policies, found ${Object.keys(state.policies).length}: boot the gateway once on this branch, then stop it`);
  const absent = PAYMENTS_KEPT_RUNS.filter(run => !(state.paymentsKept[run] > 0));
  need(absent.length === 0, `kept Payments run(s) without a pay_checkouts row: ${absent.join(', ')}. Is this the right database? Comparing 0 with 0 would prove nothing`);
  before = state;
  say(`start: run ${RUN_ID} (if this process dies: npm run kya:simulate -- --cleanup ${RUN_ID}); tables ${JSON.stringify(before.tables)}; kya ${JSON.stringify(before.kyaTables)}; other KYA runs ${Object.keys(before.kyaRuns).join(',') || 'none'}; payments kept ${JSON.stringify(before.paymentsKept)}; redis dbsize ${await getRedisClient().dbsize()}`);

  unsubscribe = getEventBus().subscribe('*', (event) => { bus.push(event); });
  getEventBus().publish(PROBE_TYPE, { probe: tag });   // the leak check is not vacuous: this one must arrive
  goOn();
  groups = TOPICS.map(t => streaming.createConsumerGroup(GROUP, t));
  await waitStable(groups);

  built = buildServices();
  origin = await serve(built);
  built.verifier.origin = origin;   // the target URI the ingress rebuilds must be the one the simulator signs
  send = recording(httpTransport(origin));
  analyst = createHttpAnalyst({ origin, adminToken: ADMIN, reviewerTokens: REVIEWER_TOKENS });
  plan = planRun({ runId: RUN_ID, seed: SEED, minutes: MINUTES, speed: SPEED });
  goOn();
  writing = true;
  const startMs = Date.now() + 1000;
  const until = async (ms) => { goOn(); for (let w = ms - Date.now(); w > 0; w = ms - Date.now()) await sleep(Math.ceil(w)); goOn(); };
  const outcomes = await runPlan({ plan, origin, send, clock: { now: Date.now, until }, toTime: (at) => startMs + at / SPEED, analyst, principals: built.services.principals });
  goOn();
  maxLagMs = outcomes.reduce((m, o) => Math.max(m, o.lagMs ?? 0), 0);
  const seen = scoreOutcomes(plan, outcomes, { found: Array(analyst.stats.failed).fill('run:analyst_review_failed') });
  await new GroundTruthStore({ getDb: getDbOps }).writeLabels(RUN_ID, plan.labels, outcomes, { problems: problemCounts(seen.problems) });
  score = await scoreStoredRun({ getDb: getDbOps, runId: RUN_ID, settle: () => sleep(LOG_SETTLE_MS) });
}

beforeAll(() => { setup = setUp(); return setup; }, 300000);

/** Deletes the run and proves that it stays deleted. No request can arrive once the servers are closed, but one that did may
 *  still write its rows on a slow database: then the run is deleted again, a few times, before this fails. */
async function removeRun() {
  await closeServers();
  const deleted = {};
  for (let round = 1; ; round++) {
    await sleep(LOG_SETTLE_MS);
    let stuck = null;
    try {
      for (const [t, n] of Object.entries(await cleanupRun({ getDb: getDbOps, runId: RUN_ID, hasher }))) deleted[t] = (deleted[t] ?? 0) + n;
    } catch (err) {
      if (err?.code !== 'cleanup_stuck') throw err;
      stuck = err;
    }
    await sleep(LOG_SETTLE_MS);
    const left = await countRunRows({ getDb: getDbOps, runId: RUN_ID });
    if (Object.values(left).every(n => n === 0)) return deleted;
    if (round === 5) throw stuck ?? new Error(`rows of ${RUN_ID} keep appearing after the cleanup: ${JSON.stringify(left)}`);
  }
}
async function deleteOwnGroups() {
  for (const g of groups) {
    for (let i = 0; i < 20 && !g._kafkaConsumer; i++) await sleep(500);   // the engine connects it in the background
    await g._kafkaConsumer?.disconnect();
  }
  const ids = groups.length ? TOPICS.map(t => kafkaGroupOf(GROUP, t)) : [];
  for (const id of ids) {
    for (let i = 0; ; i++) {
      try { await streaming.admin.deleteGroups([id]); break; } catch (err) { if (i === 4) throw err; await sleep(1000); }
    }
  }
}

afterAll(async () => {
  aborted = true;
  const failures = [];
  const attempt = async (what, work) => { try { await work(); } catch (err) { failures.push(`${what}: ${codeOf(err)}`); console.warn(`[kya-1] ${what} failed: ${codeOf(err)}`); } };
  // a beforeAll that timed out still runs: it stops at its next step
  await Promise.race([Promise.resolve(setup).catch(() => {}), sleep(60000)]);
  await attempt('unsubscribe', async () => unsubscribe?.());
  await attempt('server close', closeServers);
  if (writing && !cleaned) {
    await attempt(`cleanup of ${RUN_ID} (by hand: npm run kya:simulate -- --cleanup ${RUN_ID})`, async () => { say(`cleanup after a failure: deleted ${JSON.stringify(await removeRun())}`); });
    await attempt('comparison with the start state', assertAsAtStart);
  }
  await attempt(`Kafka groups ${GROUP}-*`, deleteOwnGroups);
  if (writing) {
    await attempt('last look for late rows', async () => {   // a write that outlived its request
      await sleep(5000);
      const late = Object.values(await countRunRows({ getDb: getDbOps, runId: RUN_ID })).reduce((x, n) => x + n, 0);
      if (!late) return;
      say(`${late} row(s) written after the cleanup: deleted ${JSON.stringify(await removeRun())}`);
      await assertAsAtStart();
    });
  }
  await attempt('Kafka disconnect', async () => { await streaming?.producer?.disconnect(); await streaming?.admin?.disconnect(); });
  await attempt('Redis close', closeRedis);
  if (failures.length) throw new Error(`${SUITE}: ${failures.join('; ')}`);
}, 300000);

// ---- cases ----------------------------------------------------------------------------------------------------------------

describe('KYA K1 on the production stack', () => {
  it('floor: no attack is accepted, each is refused for its own reason, every benign request verifies', () => {
    const s = summaryOf(score);
    say(`floor ${RUN_ID}: ${score.labels} labels, floorHeld ${s.floorHeld}, allExpected ${s.allExpected}, acceptedAttacks ${s.acceptedAttacks}, benign ${s.benign.verified}/${s.benign.sent}, malicious operators ${s.malicious.verified}/${s.malicious.sent}, maxLagMs ${maxLagMs}, problems ${JSON.stringify(s.problems)}`);
    for (const [kind, a] of Object.entries(s.attacks)) say(`  ${kind}: sent ${a.sent}, accepted ${a.accepted}, expectedMet ${a.expectedMet}, codes ${JSON.stringify(a.codes)}`);
    say(`verifyMs ${JSON.stringify(score.verifyMs)}; analyst ${JSON.stringify(analyst.stats)}`);
    const failure = failureOf(score, 'run_incomplete');   // every problem by count, accepted attacks first
    if (failure) {
      const late = s.problems.lag_exceeded ? `${s.problems.lag_exceeded} step(s) ran too late for the plan's timing (max ${maxLagMs} ms)` : null;
      if (late && s.acceptedAttacks === 0) throw new Error(`lag_exceeded: ${late}. The host is too slow, so this is no detection result: run again on a quiet host. All of it: ${failure}`);
      throw new Error(late ? `${failure}. Also, ${late}` : failure);
    }
    expect(score).toMatchObject({ problems: [], floorHeld: true, allExpected: true, acceptedAttacks: 0, benignVerifiedRate: 1 });
    expect(score.labels).toBe(plan.labels.length);
    expect(analyst.stats.failed).toBe(0);
  });

  it('replay: a resent request is refused, also by a second gateway process that shares only Redis', async () => {
    const a = await extra();
    const req = whoami(a, a.keys.replay);
    expect(answer(await send(req))).toEqual(VERIFIED);
    expect(answer(await send(req))).toEqual(refused('replay'));
    const twin = buildServices();
    twin.verifier.origin = origin;   // the same public origin behind another port
    const sendToTwin = recording(httpTransport(await serve(twin)));
    expect(answer(await sendToTwin(whoami(a, a.keys.replay)))).toEqual(VERIFIED);   // it accepts a fresh one
    expect(answer(await sendToTwin(req))).toEqual(refused('replay'));
    const nonceKey = `${NONCE_PREFIX}:${hasher.hash('nonce', `${a.keys.replay.keyid}:${nonceOf(req)}`)}`;
    const ttl = await getRedisClient().pttl(nonceKey);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(NONCE_TTL_MS);
    const keys = await scanKya();
    expect(keys).toContain(nonceKey);
    const secrets = [...sent.map(s => nonceOf(s.req)).filter(Boolean), ...(await runRows()).kya_keys.map(k => k.keyId)];
    expect(secrets.length).toBeGreaterThan(100);
    expect(keys.filter(k => /BYR-/.test(k) || IPV4.test(k) || k.includes('::') || secrets.some(x => k.includes(x)))).toEqual([]);
    say(`replay: nonce key TTL ${ttl} ms; ${keys.length} kya:* keys, none with a nonce, key id, address or principal`);
  });

  it('Redis unavailable: a correctly signed request is unverified, never verified', async () => {
    const a = await extra();
    const noRedis = buildServices({ redis: false });
    noRedis.verifier.origin = origin;
    const r = await recording(httpTransport(await serve(noRedis)))(whoami(a, a.keys.replay));
    expect(answer(r)).toEqual({ status: 403, verdict: 'unverified', codes: ['replay_check_unavailable'] });
    expect(answer(await send(whoami(a, a.keys.replay)))).toEqual(VERIFIED);   // the same agent and key with Redis
  });

  it('cumulative cap on Postgres: 40 parallel checkouts of 30 cents reserve 33 of a 1,000 cent cap; one checkoutRef is one purchase', async () => {
    const a = await extra();
    const holder = itKey('principal');
    const { credentialId } = await built.services.principals.enroll({ principalId: principalIdFor(RUN_ID, EXTRA), publicJwk: holder.publicJwk, runId: RUN_ID, simulated: true });
    const nowMs = Date.now();
    const mandate = { v: 1, credentialId, agentId: a.agentId, currency: 'USD', perPurchaseCapCents: 500, cumulativeCapCents: 1000, categories: ['books'], issuedAt: iso(nowMs), expiresAt: iso(nowMs + 86400000), nonce: nonceFor(RUN_ID, extraN++, 'mandate') };
    await nextWindow();
    const post = (path, body) => signed({ method: 'POST', path, body, operatorId: a.operatorId, signer: a.keys.cap });
    const made = await send(post('/api/kya/agent/mandates', { mandate, principalSignature: signMandate(mandate, holder) }));
    expect(answer(made)).toEqual({ ...VERIFIED, codes: ['mandate_created'] });
    const mandateId = made.json.ref;
    const purchase = (n) => ({ mandateId, checkoutRef: checkoutRefFor(RUN_ID, EXTRA + n), amountCents: 30, currency: 'USD', counterparty: counterpartyFor(0), category: 'books' });
    const checkout = (body) => post('/api/kya/agent/checkout', body);
    const answers = await Promise.all(Array.from({ length: 40 }, (_, n) => checkout(purchase(n))).map(req => send(req)));
    const ok = answers.flatMap((r, n) => (r.json?.codes?.join() === 'reservation_ok' ? [n] : []));
    expect(ok).toHaveLength(33);
    expect(answers.filter(r => stable(answer(r)) === stable(refused('cumulative_cap_exceeded')))).toHaveLength(7);
    const stored = async () => { const m = await built.services.stores.mandates.get(mandateId); return { spentCents: m.spentCents, reservations: Object.keys(m.reservations).length }; };
    expect(await stored()).toEqual({ spentCents: 990, reservations: 33 });
    expect(answer(await send(checkout(purchase(ok[0]))))).toEqual({ ...VERIFIED, codes: ['reservation_existing'] });
    expect(answer(await send(checkout({ ...purchase(ok[0]), counterparty: counterpartyFor(1) })))).toEqual(refused('idempotency_conflict'));
    expect(await stored()).toEqual({ spentCents: 990, reservations: 33 });
    say('cap: 33 of 40 parallel checkouts reserved, 990 of 1000 cents; the same checkoutRef with another counterparty is idempotency_conflict');
  });

  it(`no lock-out: ${BURST} forged requests and ${BURST} copies of a captured one do not use up the victim's limit`, async () => {
    const a = await extra();
    const key = a.keys.victim;
    expect(BURST).toBeGreaterThan(config.rateLimits.key.limit);
    await nextWindow();
    const first = bucketNow();
    const forged = await pooled(Array.from({ length: BURST }, () => () => send(whoami(a, key, { variant: 'forged_signature' }))));
    expect(forged.filter(r => stable(answer(r)) !== stable(refused('signature_invalid')))).toEqual([]);
    const captured = whoami(a, key);
    expect(answer(await send(captured))).toEqual(VERIFIED);
    const copies = await pooled(Array.from({ length: BURST }, () => () => send(captured)));
    expect(copies.filter(r => stable(answer(r)) !== stable(refused('replay')))).toEqual([]);
    expect(answer(await send(whoami(a, key)))).toEqual(VERIFIED);
    const last = bucketNow();
    // the counter itself: only the victim's own two requests were charged, in Redis
    let charged = 0;
    for (let b = first; b <= last; b++) charged += Number(await getRedisClient().get(`${RATE_PREFIX}:key:${hasher.hash('key', key.keyid)}:${b}`) ?? 0);
    expect(charged).toBe(2);
    say(`no lock-out: ${BURST} forged + ${BURST} copies, ${charged} requests charged to the victim's key (limit ${config.rateLimits.key.limit}), all in one window: ${first === last}`);
  });

  it('at rest: whitelisted fields only; no principal, company, private key, address or request nonce', async () => {
    const rows = await runRows();
    const companies = Object.values(APPLICATIONS).flat().flatMap(x => [x.legalName, x.registryNumber, x.contactDomain]);
    const nonces = sent.map(s => nonceOf(s.req)).filter(Boolean);
    for (const [table, list] of Object.entries(rows)) {
      expect(list.length, table).toBeGreaterThan(0);
      const allowed = STORE_FIELDS[table] ?? LABEL_FIELDS;
      expect([...new Set(list.flatMap(r => Object.keys(r)))].filter(k => !allowed.includes(k)), table).toEqual([]);
      expect(list.filter(r => r.runId !== RUN_ID || r.simulated !== true), table).toEqual([]);
      const text = list.map(({ principalMask: _mask, ...rest }) => JSON.stringify(rest)).join('\n');
      for (const re of [/BYR-/, /\.test\b/, /"d":/, /PRIVATE KEY/, IPV4]) expect(re.exec(text)?.[0] ?? null, `${table} ${re}`).toBeNull();
      expect(companies.filter(c => text.includes(c)), table).toEqual([]);
      expect(nonces.filter(n => text.includes(n)).length, `${table}: raw request nonces`).toBe(0);
    }
    const masks = [...rows.kya_principal_credentials, ...rows.kya_mandates].map(r => r.principalMask);
    expect(masks.filter(m => !/^BYR-…[A-P]{4}$/.test(m))).toEqual([]);
    expect(rows.kya_requests.filter(r => /SLR-|cr_[a-p]{16}|checkoutRef|amountCents|legalName/.test(JSON.stringify(r)))).toEqual([]);   // nothing of a body
    say(`at rest: ${Object.entries(rows).map(([t, l]) => `${t} ${l.length}`).join(', ')}`);
  });

  it('Kafka: every logged request is announced once; payloads are ids and codes only', async () => {
    const rows = await runRows();
    const logged = rows.kya_requests.map(r => r.requestId).sort();
    for (let i = 0; i < 60; i++) { readEvents(); if (events[KYA_REQUESTS_TOPIC].length >= logged.length) break; await sleep(500); }
    await sleep(1000);
    readEvents();
    expect(built.publisher.status()).toMatchObject({ failed: 0, skipped: 0, dropped: 0 });
    expect(events[KYA_REQUESTS_TOPIC].map(e => e.requestId).sort()).toEqual(logged);
    const types = new Set(events[KYA_REGISTRY_TOPIC].map(e => e.type));
    for (const t of ['operator.applied', 'operator.activated', 'agent.registered', 'key.registered', 'key.rotated', 'key.revoked', 'credential.enrolled', 'mandate.created', 'mandate.revoked']) expect(types, t).toContain(t);
    for (const [topic, keys] of [[KYA_REQUESTS_TOPIC, REQUEST_EVENT_KEYS], [KYA_REGISTRY_TOPIC, REGISTRY_EVENT_KEYS]]) {
      expect([...new Set(events[topic].flatMap(e => Object.keys(e)))].filter(k => !keys.includes(k)), topic).toEqual([]);
      expect(events[topic].filter(e => e.runId !== RUN_ID || e.simulated !== true), topic).toEqual([]);
      const text = JSON.stringify(events[topic]);
      for (const re of [KEYED_HASH, /BYR-|SLR-/, IPV4]) expect(re.exec(text)?.[0] ?? null, `${topic} ${re}`).toBeNull();
      expect(rows.kya_keys.filter(k => text.includes(k.keyId) || text.includes(k.publicJwk.x)), topic).toEqual([]);
    }
    say(`kafka: ${events[KYA_REQUESTS_TOPIC].length} request and ${events[KYA_REGISTRY_TOPIC].length} registry events`);
  });

  it('WebSocket bus: nothing of KYA is bridged', () => {
    expect(bus.some(e => e.type === PROBE_TYPE)).toBe(true);
    const text = bus.map(e => JSON.stringify(e)).filter(t => t.includes(RUN_ID) || ID_ANYWHERE.test(t) || /kya\./.test(t));
    expect(text).toEqual([]);
    say(`bus: ${bus.length} event(s) seen, 0 of KYA`);
  });

  it('routes: open answers carry no id; admin and analyst routes need the token', async () => {
    const keyIds = (await runRows()).kya_keys.map(k => k.keyId);
    for (const path of ['/status', '/overview?hours=1']) {
      const { status, text } = await call(path);
      expect(status, path).toBe(200);
      for (const re of [ID_ANYWHERE, KEYED_HASH, IPV4]) expect(re.exec(text)?.[0] ?? null, `${path} ${re}`).toBeNull();
      expect([...keyIds, hasher.keyId].filter(k => text.includes(k)), path).toEqual([]);
    }
    const a = await extra();
    const reads = ['/operators', '/kyb-queue', `/operators/${a.operatorId}`, `/operators/${a.operatorId}/key-directory`, '/agents', '/mandates', '/requests?hours=1'];
    const keyRef = keyRefFor(a.keys.victim.keyid);
    for (const token of [null, 'wrong-token']) {
      for (const path of reads) expect((await call(path, { token })).status, path).toBe(401);
      for (const path of [`/operators/${a.operatorId}/suspend`, `/keys/${keyRef}/revoke`]) expect((await call(path, { token, method: 'POST' })).status, path).toBe(401);
    }
    expect((await built.services.stores.operators.get(a.operatorId)).status).toBe('active');
    for (const path of reads) {
      const { status, text } = await call(path, { token: ADMIN });
      expect(status, path).toBe(200);
      expect(/BYR-(?!…)/.test(text), path).toBe(false);
    }
  });

  it('policies, controls and every other table are as at the start; the kya_* tables grew by exactly this run', async () => {
    await sleep(LOG_SETTLE_MS);
    expect(await changedSinceStart({ except: ['kyaTables'] })).toEqual([]);
    const own = await countRunRows({ getDb: getDbOps, runId: RUN_ID });
    expect(await countTables(db(), KYA_TABLE_NAMES)).toEqual(Object.fromEntries(KYA_TABLE_NAMES.map(t => [t, before.kyaTables[t] + own[t]])));
    // the analyst's decisions, one entry per call, in the array only (safety_audit_log is among the counted tables)
    const of = (type) => audits.filter(e => e.type === type).length;
    expect(audits).toHaveLength(analyst.stats.activated + analyst.stats.secondReviews);
    expect({ activated: of(KYA_AUDIT_TYPES.activated), approvals: of(KYA_AUDIT_TYPES.approvalRecorded) }).toEqual({ activated: analyst.stats.activated, approvals: analyst.stats.secondReviews });
    const companies = Object.values(APPLICATIONS).flat().flatMap(x => [x.legalName, x.registryNumber, x.contactDomain]);
    const text = JSON.stringify(audits);
    expect(companies.filter(c => text.includes(c))).toEqual([]);
    expect(/BYR-|SLR-/.test(text) || KEYED_HASH.test(text)).toBe(false);
    say(`unchanged: ${POLICY_COUNT} policies, modes, controls, ${OTHER_TABLES.length} other tables, ${Object.keys(before.kyaRuns).length} other KYA run(s); ${audits.length} audit entries captured, none stored`);
  });

  it('cleanup by run id: no row of the run is left; tables, kept runs, policies and modes as at the start', async () => {
    const deleted = await removeRun();
    // a K1 run has rows in every K1 table; the tables and risk events that came with K2 stay empty
    const ofK1 = ([table]) => Object.hasOwn(KYA_TABLES, table);
    expect(Object.entries(deleted).filter(ofK1).filter(([, n]) => !(n > 0))).toEqual([]);
    expect(Object.entries(deleted).filter(e => !ofK1(e) && e[1] !== 0)).toEqual([]);
    expect(Object.keys(deleted).filter(t => Object.hasOwn(KYA_TABLES, t))).toHaveLength(Object.keys(KYA_TABLES).length);
    expect(await changedSinceStart()).toEqual([]);
    cleaned = true;
    const redis = getRedisClient();
    // the counter of applications per address lives for two of its windows, like every rate key; everything else is short
    // and K3's behaviour counters of other runs live for the window of their count, plus the slack
    const plan = counterPlan(JSON.parse(readFileSync(new URL('../config/kya-behaviour-v2.json', import.meta.url), 'utf8')));
    const maxOf = (k) => {
      if (k.startsWith(`${KYA_COUNTER_PREFIX}:`)) return ((plan[k.slice(KYA_COUNTER_PREFIX.length + 1).split(':')[0]]?.windowMinutes ?? 0) + COUNTER_LIMITS.ttlSlackMinutes) * 60000;
      return k.startsWith(`${RATE_PREFIX}:apply:`) ? config.rateLimits.apply.windowSec * 2000 : NONCE_TTL_MS;
    };
    const lifetimes = await Promise.all((await scanKya()).map(async k => [await redis.pttl(k), maxOf(k)]));
    expect(lifetimes.filter(([t, max]) => t === -1 || t > max)).toEqual([]);   // -1: a key without an end
    say(`cleanup ${JSON.stringify(deleted)}; everything else as at the start; ${lifetimes.length} kya:* keys left to expire (<= ${NONCE_TTL_MS} ms, the application counter <= ${config.rateLimits.apply.windowSec * 2000} ms); redis dbsize ${await redis.dbsize()}`);
  }, 240000);
});
