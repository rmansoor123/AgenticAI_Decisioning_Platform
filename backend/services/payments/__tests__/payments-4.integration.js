// backend/services/payments/__tests__/payments-4.integration.js
/**
 * Payments P4 (intelligence) on the production stack (plan P4 Task 14a; run by the controller only, in 14b).
 *
 * Prerequisites: all Docker services up; DB_BACKEND=postgres, STREAMING_BACKEND=kafka, CACHE_BACKEND=redis,
 * GRAPH_BACKEND=neo4j; migrations 026-029 applied; Triton serving the PLACED pay-risk-v1 (TRITON_URL,
 * /v2/models/pay-risk-v1/ready = 200; backend/ml-training/model-repository/pay-risk-v1 with a matching sha256); Redis and
 * Neo4j reachable; the gateway booted once on this branch (it registers TS-PAY-MODEL in shadow through PAYMENTS_PACK) and
 * then STOPPED (checked by the shared gateway guard before anything is produced).
 *
 * One simulator run (PAYMENTS_IT_SEED, default 1646 — never a kept run's seed; 60 buyers, 5 existing sellers as merchants,
 * 30 live minutes, 3 history days, all patterns) is ingested through its own consumer group (payments-ingestion-it4-<tag>)
 * under a TEST-ONLY hash key ('c4' x 32), so every keyed hash, infrastructure key, Redis counter key and Neo4j node of the
 * run differs from live ones (the live key's id is compared, never the key). Wiring exactly as boot does: the Triton model
 * scorer over the placed meta (verifyModelFile first), Redis velocity counters (prefix pay:infra:v1), the Neo4j campaign graph
 * through a run-scoped CampaignService (one tick, driven by hand: no timer), the intelligence hook, and prevention over the
 * LIVE registry and controls loaded READ-ONLY (any write throws), no audit sink, no reviewer. Free: no LLM path runs.
 *
 * Cases: the model beside the score; decisions in shadow; Redis keyed keys only; the Neo4j graph and pay_campaigns (keys only,
 * the ring campaign, non-run rows byte-identical); open / admin routes; the WebSocket bus; policies and controls unchanged;
 * the free benchmark (smoke seed 9801, write: false) writes nothing live; cleanup by run id (Postgres and Neo4j; Redis keys of
 * the run expire by TTL). Summary lines are prefixed [payments-4].
 *
 * Deviations from the plan text (Task 14a report): case 1 compares the deterministic band with the bands rule over the stored
 * value and floors and only LOGS the replay difference (A14: live Kafka order is not replay order); the graph tick runs at
 * finalTickIso(plan) (the anchor, or 1 ms after a checkout that lands after it: Task 9 M3) so no checkout is outside the read;
 * Redis isolation around the benchmark is checked by key set (no key added; a key that vanished must have expired by TTL).
 *
 * This file reads ground truth (the plan's labels) to pick the ring accounts for its assertions: it sits under __tests__/,
 * outside the label wall (tests are not detection code). Detection never sees labels.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import express from 'express';
import { randomBytes } from 'crypto';
import { readFileSync } from 'fs';
import { initializeDb, getDbOps, getDbBackendType } from '../../../shared/common/database-factory.js';
import { getStreamingBackend, getStreamingBackendType } from '../../../streaming/streaming-factory.js';
import { getEventBus } from '../../../gateway/websocket/event-bus.js';
import { getRedisClient, isRedisAvailable, closeRedis } from '../../../shared/common/redis-client.js';
import { getNeo4jDriver, closeNeo4j } from '../../../graph/neo4j-client.js';
import { PolicyRegistry, createDbPolicyStore } from '../../../agents/core/safety/policy-registry.js';
import { SafetyControls, createDbControlsStore } from '../../../agents/core/safety/controls.js';
import { createKeyedHasher, INFRA_KEY_RE, infraKindOf } from '../../../agents/core/payment-risk/hashing.js';
import { CAMPAIGN_ID_RE } from '../../../agents/core/payment-risk/campaign-ids.js';
import { bandFor } from '../../../agents/core/payment-risk/scorer.js';
import { maxBand, BANDS } from '../../../agents/core/payment-risk/bands.js';
import { findPanLike } from '../../../agents/core/payment-risk/pan-guard.js';
import { queryAllByRun, queryAllWhere, rowData } from '../../../agents/core/account-security/fields.js';
import { requireSafetyAdminRead } from '../../trust-safety/api/admin-auth.js';
import { PAYMENTS_TABLES, PREVENTION_TABLES, DISPUTE_TABLES, INTELLIGENCE_TABLES } from '../tables.js';
import { createPaymentsIngestion } from '../ingestion.js';
import { createPaymentsPrevention } from '../prevention.js';
import { createPaymentsRiskRouter } from '../api.js';
import { createPaymentsIntelligenceRouter } from '../intelligence/api.js';
import { PAYMENTS_WEIGHTS } from '../scoring.js';
import { resolvePaymentsHashKey } from '../hash-key.js';
import { PAYMENTS_POLICY_IDS, PAYMENTS_MODEL_POLICY_ID } from '../policies/payments-pack.js';
import { CheckoutStore, ScoreStore } from '../stores.js';
import { CHECKOUT_TOPIC, ACCOUNT_FIELD } from '../constants.js';
import { loadModelMeta, verifyModelFile, MODEL_NAME } from '../model/model-meta.js';
import { createTritonModelScorer } from '../model/model-scorer.js';
import { CAMPAIGN_CONFIG } from '../campaigns/config.js';
import { COUNTER_PREFIX, createRedisCounterStore, createVelocityCounters } from '../campaigns/counters.js';
import { IntelligenceHook } from '../campaigns/hook.js';
import { CampaignService } from '../campaigns/service.js';
import { Neo4jPaymentsGraph } from '../campaigns/neo4j-graph.js';
import { CampaignStore, CAMPAIGN_TABLE, validateCampaign, runIdsOf } from '../campaigns/store.js';
import { infraKeysOf, storedKeySource } from '../campaigns/keys.js';
import { planRun } from '../simulator/plan.js';
import { selectMerchants, writeRun } from '../simulator/runner.js';
import { resolveAtoLinkedIps } from '../simulator/ato-linkage-source.js';
import { cleanupRun, countRunRows } from '../simulator/cleanup.js';
import { simRunIdFor } from '../simulator/ids.js';
import { replayPaymentsPlan } from '../../../evaluation/payments/replay.js';
import { gatherRunInputs } from '../../../evaluation/payments/replay-run.js';
import { finalTickIso } from '../../../evaluation/payments/intelligence-eval.js';
import { runBenchmark } from '../../../evaluation/payments/benchmark.js';
import { PAY_CALIBRATION_SEEDS, PAY_SPENT_HELD_OUT_RANGES, PAY_INTELLIGENCE_HELD_OUT_SEEDS, PAY_BENCHMARK_SEEDS, PAY_TRAINING_SPLITS, PAY_PARITY_SEED } from '../../../evaluation/payments/seeds.js';
import { assertGatewayStopped } from './helpers/gateway-guard.js';
import { snapshotSafety, countTables, stripProductionEvidence } from '../../ato/__tests__/helpers/stack.js';

const tag = randomBytes(3).toString('hex');
const KEPT_RUNS = Object.freeze(['PSIM-1616_20261216T2231', 'PSIM-2626_20261217T0337', 'PSIM-3636_20261218T0139']);
const KEPT_SEEDS = Object.freeze([1616, 2626, 3636, 4646]);   // 4646: the P4 kept run 14b makes (its timestamp is assigned in 14b)
const KEPT_PREFIXES = Object.freeze(KEPT_SEEDS.map(s => `PSIM-${s}_`));   // fix round 1 M3: kept runs matched by prefix too
/** Fix round 1 M2: every evaluation seed (calibration, reference and spent held-out sets, the P4 held-out 1701-1706 and benchmark
 *  1801-1806, the training / validation / test worlds 2001-2060, the parity fixture) is refused: the suite would otherwise
 *  ingest that world into live tables and read its labels. The plan gives the integration suite none of them (default 1646). */
const EVAL_SEEDS = new Set([...PAY_CALIBRATION_SEEDS, ...PAY_SPENT_HELD_OUT_RANGES, ...PAY_INTELLIGENCE_HELD_OUT_SEEDS, ...PAY_BENCHMARK_SEEDS, ...Object.values(PAY_TRAINING_SPLITS).flatMap(x => x.seeds), PAY_PARITY_SEED]);
const SEED = Number(process.env.PAYMENTS_IT_SEED ?? 1646);   // 0-9999 (run ids stay under 13 digits in a row)
if (!Number.isInteger(SEED) || SEED < 0 || SEED > 9999) throw new Error('PAYMENTS_IT_SEED must be an integer 0-9999');
if (KEPT_SEEDS.includes(SEED)) throw new Error(`PAYMENTS_IT_SEED ${SEED} is a kept run's seed; pick another (default 1646)`);
if (EVAL_SEEDS.has(SEED)) throw new Error(`PAYMENTS_IT_SEED ${SEED} is an evaluation seed (calibration, held-out, benchmark, training or parity); pick another (default 1646)`);
const ANCHOR_MS = Math.floor(Date.now() / 60000) * 60000;
const RUN_ID = simRunIdFor(SEED, ANCHOR_MS);
const BUYERS = 60;
const MERCHANTS = 5;
const MINUTES = 30;
const HISTORY_DAYS = 3;
const TEST_KEY = 'c4'.repeat(32);   // test-only hash key: the run's hashes, infra keys, Redis keys and Neo4j nodes never match live ones
const GROUP = `payments-ingestion-it4-${tag}`;
const PROBE_TYPE = `payments-it4:probe-${tag}`;
const ADMIN = `it4-admin-${randomBytes(12).toString('hex')}`;   // local secret for the in-process routers (never the real admin token)
const ACTION_IDS = Object.values(PAYMENTS_POLICY_IDS);
const ALL_PAY_IDS = [...ACTION_IDS, PAYMENTS_MODEL_POLICY_ID];
const WHOLE_TABLES = ['pay_checkouts', 'pay_scores', 'pay_cards', 'pay_ground_truth', 'pay_actions', 'pay_holds', 'pay_disputes', 'pay_dispute_evidence', 'pay_losses', 'pay_campaigns', 'financial_ledger', 'risk_events', 'cases', 'safety_verdicts'];
const NEO4J_LABELS = ['PayAccount', 'PayInfra', 'AtoAccount', 'AtoInfra'];
const MODEL_FIELDS = ['band', 'ms', 'reason', 'status', 'value', 'version'];
const MODEL_REASONS = /^(timeout|breaker_open|network|http_\d{1,3}|bad_output|bad_input|not_scored|backend_error|error)$/;
const BINS = JSON.parse(readFileSync(new URL('../config/synthetic-bins.json', import.meta.url), 'utf8')).bins.map(b => b.bin);
const BIN_LEAK = new RegExp(`(?<![\\d.])(${BINS.join('|')})(?![\\d.])`);
const IPV4 = /\b\d{1,3}(?:\.\d{1,3}){3}\b/;
const IDENTITY_RE = /BYR-|ctok_|cfp_|dvk_|ipk_|adr_|dfp_/;
const INFRA_ANY = /pi[acdibs]_[a-p]{4}/;           // any infrastructure key (or its prefix)
const INFRA_FULL = /pi[acdibs]_[a-p]{13}/;          // more than the 16-character admin prefix: a full 28-character key leaked
const OPEN_ROUTE_IDS = /CHK-|BYR-|PSIM-|PCX-|PGT-|ctok_|cfp_|dvk_|ipk_|adr_/;
const LABEL_VOCAB = /CMP-|PGT-|card_testing|bin_attack|stolen_card|reshipping|friendly_fraud|ato_linked|\bring\b|household|gifter|new_legit|bulk_digital|traveller|privacy/i;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const db = () => getDbOps();
const num = (n) => (typeof n === 'number' ? n : Number(n?.toNumber?.() ?? n));
const countBy = (rows, key) => rows.reduce((m, r) => { const k = key(r); m[k] = (m[k] || 0) + 1; return m; }, {});
const pct = (a, b) => (b ? Math.round((a / b) * 10000) / 100 : 0);
const bus = [];

let streaming, ing, prevention, registry, controls, scorer, counters, graph, service, hook, hasher, plan, liveKeyId = null;
let safetyBefore, tablesBefore, keptBefore, liveCampaignsBefore, redisSizeBefore, neo4jBefore, unsubscribe, server, base, tickResult;
let cleaned = false;

const readOnlyPolicies = () => { const live = createDbPolicyStore(getDbOps); return { loadAll: live.loadAll, load: live.load, save: async () => { throw new Error('read-only policy store (payments-4 integration never writes policies)'); } }; };
const readOnlyControls = () => { const live = createDbControlsStore(getDbOps); return { load: live.load, save: async () => { throw new Error('read-only controls store (payments-4 integration never writes controls)'); } }; };
const runCheckouts = async () => (await new CheckoutStore({ getDb: getDbOps }).listByRun(RUN_ID)).filter(c => c.ts);
const runScores = () => new ScoreStore({ getDb: getDbOps }).listByRun(RUN_ID);
const runActions = () => queryAllByRun(db(), 'pay_actions', RUN_ID);
const runCampaigns = () => new CampaignStore({ getDb: getDbOps }).listSpanningRun(RUN_ID);
const checkoutEvents = () => plan.events.filter(e => e.topic === CHECKOUT_TOPIC);
/** Every pay_campaigns row that is not this run's, as id -> JSON (ATO-4 15a I1: a scoped tick or the cleanup must never
 *  rewrite a live or kept-run row). */
async function nonRunCampaignRows() {
  const rows = await queryAllWhere(getDbOps(), CAMPAIGN_TABLE, '', [], (c) => !runIdsOf(c).includes(RUN_ID));
  return Object.fromEntries(rows.map(c => [c.campaignId, JSON.stringify(c)]).sort(([a], [b]) => a.localeCompare(b)));
}
/** The kept runs: the three named ones plus every stored run id carrying a kept seed's prefix (PSIM-4646_<ts> once 14b made it). */
/** Fix round 2 N2: a bounded, indexed range read per kept prefix (never a whole-table scan): pay_ground_truth rows (a few
 *  labels per run) with `runId` in [`PSIM-<seed>_2`, `PSIM-<seed>_3`) — the timestamp part starts with the year 2xxx, and both
 *  bounds share the prefix, so the comparison is decided by one digit under any collation. Re-filtered in JS (scan-store
 *  pattern); more than KEPT_SCAN rows fails loudly instead of silently missing a kept run. A kept run always has labels. */
const KEPT_SCAN = 500;
async function resolveKeptRuns() {
  const found = new Set(KEPT_RUNS);
  for (const prefix of KEPT_PREFIXES) {
    const rows = (await getDbOps().query('pay_ground_truth', "data->>'runId' >= ? AND data->>'runId' < ?", [`${prefix}2`, `${prefix}3`], KEPT_SCAN + 1)).map(rowData);
    if (rows.length > KEPT_SCAN) throw new Error(`payments-4.integration: more than ${KEPT_SCAN} ground-truth rows under ${prefix}; resolve the kept runs by hand`);
    for (const r of rows) if (typeof r?.runId === 'string' && r.runId.startsWith(prefix)) found.add(r.runId);
  }
  return [...found].sort();
}
let keptRuns = [...KEPT_RUNS];
async function keptRunCounts() { return Object.fromEntries(await Promise.all(keptRuns.map(async r => [r, await countRunRows({ getDb: getDbOps, runId: r })]))); }
async function neo4jRun(query, params = {}) {
  const session = getNeo4jDriver().session();
  try { return await session.run(query, params); } finally { await session.close(); }
}
async function neo4jCounts() {
  const out = {};
  for (const l of NEO4J_LABELS) out[l] = num((await neo4jRun(`MATCH (n:${l}) RETURN count(n) AS n`)).records[0].get('n'));
  return out;
}
const RUN_NODES = 'MATCH (a:PayAccount) WHERE a.runId = $runId OR $runId IN coalesce(a.runIds, [])';
/** SCAN (never KEYS: O(N) and blocking on the shared Redis) over one pattern; bounded. */
async function scanKeys(redis, pattern, maxRounds = 10000) {
  const out = [];
  let cursor = '0';
  for (let i = 0; i < maxRounds; i++) {
    const [next, batch] = await redis.scan(cursor, 'MATCH', pattern, 'COUNT', 1000);
    out.push(...batch);
    cursor = next;
    if (cursor === '0') return out;
  }
  throw new Error(`SCAN ${pattern} did not finish within ${maxRounds} rounds`);
}
/** Every counter key the run's stored checkouts can have touched: `pay:infra:v1:<seed>:<infra key>`, with its seed. */
function runCounterKeys(checkouts) {
  const out = new Map();
  for (const c of checkouts) {
    const keys = infraKeysOf(hasher, storedKeySource(c));
    for (const [seed, s] of Object.entries(CAMPAIGN_CONFIG.seeds)) if (keys[s.key]) out.set(`${COUNTER_PREFIX}:${seed}:${keys[s.key]}`, { seed, ...s });
  }
  return out;
}
/** The deterministic band from the stored value and floors under the active weights (pay-weights-v0): bandFor(value), then
 *  raised by every stored floor (`floor:<feature>:<band>`). */
const bandsRule = (s) => (s.floors || []).map(f => String(f).split(':')[2]).filter(b => BANDS.includes(b)).reduce((b, f) => maxBand(b, f), bandFor(s.value, PAYMENTS_WEIGHTS.bands));
const call = async (path, { admin = false } = {}) => {
  const res = await fetch(base + path, { headers: admin ? { 'x-safety-admin-token': ADMIN } : {} });
  return { status: res.status, body: await res.json() };
};

async function waitReady(ingestion, ms = 45000) {
  const end = Date.now() + ms;
  for (const { group } of ingestion.groups) {
    for (;;) {
      if (Date.now() > end) throw new Error(`consumer group ${GROUP} did not become Stable`);
      const consumer = group._kafkaConsumer;
      if (consumer) { try { const g = await consumer.describeGroup(); if (g?.state === 'Stable' && g.members?.length) break; } catch { /* forming */ } }
      await sleep(500);
    }
  }
  await sleep(2000);
}

beforeAll(async () => {
  // Preconditions: each throws a clear message, before anything is produced.
  const need = (ok, msg) => { if (!ok) throw new Error(`payments-4.integration: ${msg}`); };
  need(process.env.DB_BACKEND === 'postgres', 'requires DB_BACKEND=postgres');
  need(String(process.env.STREAMING_BACKEND ?? '').toLowerCase() === 'kafka', 'requires STREAMING_BACKEND=kafka');
  need(String(process.env.CACHE_BACKEND ?? '').toLowerCase() === 'redis', 'requires CACHE_BACKEND=redis (REDIS_URL)');
  need(String(process.env.GRAPH_BACKEND ?? '').toLowerCase() === 'neo4j', 'requires GRAPH_BACKEND=neo4j (NEO4J_URL / NEO4J_PASSWORD)');
  streaming = await getStreamingBackend();
  need(getStreamingBackendType() === 'kafka', 'requires Kafka reachable (the streaming factory fell back)');
  await assertGatewayStopped({ streaming, suite: 'payments-4.integration' });   // fail fast, before anything is produced
  await initializeDb();
  need(getDbBackendType() === 'postgres', 'requires the Postgres database backend');
  for (const t of [...Object.keys(PAYMENTS_TABLES), ...Object.keys(PREVENTION_TABLES), ...Object.keys(DISPUTE_TABLES)]) await db().count(t);   // throws if 026-028 are missing
  try { for (const t of Object.keys(INTELLIGENCE_TABLES)) await db().count(t); } catch { need(false, 'pay_campaigns is missing: apply migration 029'); }
  registry = new PolicyRegistry({ store: readOnlyPolicies() });
  await registry.init();
  need(registry.get(PAYMENTS_MODEL_POLICY_ID)?.mode === 'shadow', `${PAYMENTS_MODEL_POLICY_ID} must exist in shadow: boot the gateway once on this branch first (it registers PAYMENTS_PACK), then stop it`);
  for (const id of ACTION_IDS) need(registry.get(id)?.mode === 'shadow', `${id} must exist in shadow: boot the gateway once on this branch first, then stop it`);
  controls = new SafetyControls({ store: readOnlyControls() });
  await controls.init();
  need(Boolean(String(process.env.TRITON_URL ?? '').trim()), 'requires TRITON_URL (Triton on host port 8010)');
  let ready = null;
  try { ready = (await fetch(`${String(process.env.TRITON_URL).trim().replace(/\/$/, '')}/v2/models/${MODEL_NAME}/ready`, { signal: AbortSignal.timeout(5000) })).status; } catch { ready = null; }
  need(ready === 200, `Triton must serve ${MODEL_NAME} (/v2/models/${MODEL_NAME}/ready answered ${ready ?? 'nothing'}): place the model and restart Triton (14b)`);
  need(Boolean(getRedisClient()), 'requires Redis (CACHE_BACKEND=redis, REDIS_URL)');
  for (let i = 0; i < 50 && !isRedisAvailable(); i++) await sleep(100);
  let pong = null;
  try { pong = await getRedisClient().ping(); } catch { pong = null; }
  need(pong === 'PONG', 'Redis PING did not answer PONG');
  graph = new Neo4jPaymentsGraph({ getDriver: getNeo4jDriver, timeoutMs: CAMPAIGN_CONFIG.graph.txTimeoutMs });
  need(await graph.ready(), 'Neo4j RETURN 1 failed (NEO4J_URL / NEO4J_USER / NEO4J_PASSWORD)');

  // Wiring exactly as boot does (boot.js prepareModel / prepareIntelligence / prepareGraph), under the test key.
  const meta = loadModelMeta();   // the PLACED copy (SERVED_DIR)
  verifyModelFile(meta);          // its ONNX sha256 must equal the meta's
  scorer = createTritonModelScorer({ env: process.env, meta });
  hasher = createKeyedHasher(TEST_KEY);
  const live = resolvePaymentsHashKey(process.env);
  if (live.ok) { liveKeyId = live.keyId; need(hasher.keyId !== liveKeyId, 'the test hash key id equals the live one (impossible unless the keys match)'); }
  counters = createVelocityCounters({ store: createRedisCounterStore({ getRedis: getRedisClient, isAvailable: isRedisAvailable }) });
  service = new CampaignService({ getDb: getDbOps, hasher, graph, store: new CampaignStore({ getDb: getDbOps }), scopeRunId: RUN_ID, log: (m) => console.warn(m) });
  hook = new IntelligenceHook({ hasher, counters, campaigns: service, config: CAMPAIGN_CONFIG });

  // Snapshots (read-only), before any row of the run exists.
  safetyBefore = await snapshotSafety(db());
  tablesBefore = await countTables(db(), WHOLE_TABLES);
  liveCampaignsBefore = await nonRunCampaignRows();
  keptRuns = await resolveKeptRuns();
  if (keptRuns.includes(RUN_ID)) throw new Error('payments-4.integration: the run id equals a kept run id');
  keptBefore = await keptRunCounts();
  redisSizeBefore = await getRedisClient().dbsize();
  neo4jBefore = await neo4jCounts();
  console.log(`[payments-4] start: ${RUN_ID}; tables ${JSON.stringify(tablesBefore)}; redis dbsize ${redisSizeBefore}; neo4j ${JSON.stringify(neo4jBefore)}; non-run campaigns ${Object.keys(liveCampaignsBefore).length}; kept runs ${keptRuns.join(',')}; test key id differs from live: ${liveKeyId ? 'yes' : 'no live key configured'}`);

  unsubscribe = getEventBus().subscribe('*', (event) => { bus.push(event); });
  getEventBus().publish(PROBE_TYPE, { probe: tag });   // proves the subscription sees events (the leak checks are not vacuous)

  ing = createPaymentsIngestion({ getDb: getDbOps, secret: TEST_KEY, groupId: GROUP, model: scorer, intelligence: hook, riskEventsEnabled: true, log: (m) => console.warn(m) });
  prevention = createPaymentsPrevention({ getDb: getDbOps, getRegistry: () => registry, getControls: () => controls, getAudit: () => null, log: (m) => console.warn(m) });
  ing.setPrevention(prevention);   // before start (A6), as boot does
  await ing.start({ streaming });
  prevention.start();
  await waitReady(ing);

  const merchants = await selectMerchants({ getDb: getDbOps, count: MERCHANTS, seed: SEED });
  const atoLinked = await resolveAtoLinkedIps({ getDb: getDbOps, nowMs: ANCHOR_MS });
  plan = planRun({ runId: RUN_ID, seed: SEED, hasher, merchants, buyers: BUYERS, anchorMs: ANCHOR_MS, minutes: MINUTES, historyDays: HISTORY_DAYS, atoLinked });
  await writeRun({ plan, getDb: getDbOps, produce: (topic, key, value) => streaming.produce(topic, key, value) });
  const end = Date.now() + 300000;   // a stalled model or counter step would show here (both are bounded and fail open)
  while (Date.now() < end) {
    const rows = await runCheckouts();
    if (rows.length >= plan.counts.checkouts && rows.every(r => r.issuer)) break;
    await sleep(2000);
  }
  if ((await prevention.drain({ timeoutMs: 60000 })) !== 'drained') console.warn('[payments-4] prevention drain timed out');
  await sleep(1000);
}, 600000);

afterAll(async () => {
  const warn = (what) => (err) => console.warn(`[payments-4] ${what} failed: ${String(err?.code || err?.message || err).slice(0, 120)}`);
  try { unsubscribe?.(); } catch (e) { warn('unsubscribe')(e); }
  try { server?.close(); } catch (e) { warn('server close')(e); }
  try { await ing?.stop(); } catch (e) { warn('ingestion stop')(e); }
  try { await prevention?.stop({ timeoutMs: 5000 }); } catch (e) { warn('prevention stop')(e); }
  try { await service?.stop({ timeoutMs: 5000 }); } catch (e) { warn('campaign service stop')(e); }
  // safety net: the cleanup case deletes and asserts; this acts only when it did not run (a case failed before it)
  if (!cleaned) {
    try {
      await sleep(1000);
      const left = await countRunRows({ getDb: getDbOps, runId: RUN_ID });
      const nodes = graph ? num((await neo4jRun(`${RUN_NODES} RETURN count(a) AS n`, { runId: RUN_ID })).records[0]?.get('n')) : 0;
      if (Object.values(left).some(n => n > 0) || nodes > 0) {
        const r = await cleanupRun({ getDb: getDbOps, runId: RUN_ID, graph });
        console.warn(`[payments-4] safety-net cleanup of ${RUN_ID}: ${JSON.stringify({ pay_checkouts: r.pay_checkouts, pay_campaigns: r.pay_campaigns, neo4j: r.neo4j })}`);
      }
    } catch (e) { warn('safety-net cleanup')(e); }
  }
  try { await closeNeo4j(); } catch (e) { warn('neo4j close')(e); }
  try { await closeRedis(); } catch (e) { warn('redis close')(e); }
}, 200000);

describe('Payments P4 on the production stack (Triton model, Redis counters, Neo4j graph; every TS-PAY policy shadow)', () => {
  it('model beside the score: deterministic fields stored unchanged, a pay-risk-v1 model key on every score; bands rule holds', async () => {
    const checkouts = await runCheckouts();
    const scores = await runScores();
    expect(plan.counts.checkouts).toBeGreaterThan(0);
    expect(checkouts.length).toBe(plan.counts.checkouts);
    expect(scores.length).toBe(plan.counts.checkouts);
    const st = ing.status();
    console.log(`[payments-4] ${RUN_ID}: ingested ${st.ingested}, rejected ${st.rejected}, failed ${st.failed}, patterns ${plan.patterns.join(',')}, skipped ${JSON.stringify(plan.skipped)}`);
    expect(st).toMatchObject({ rejected: 0, failed: 0 });
    for (const s of scores) {
      for (const k of ['value', 'band', 'factors', 'weightsVersion', 'featuresVersion', 'computedMs']) expect(s[k], `${s.checkoutId}.${k}`).not.toBeUndefined();
      expect(s.weightsVersion).toBe(PAYMENTS_WEIGHTS.version);
      expect(Object.keys(s.model).sort()).toEqual(MODEL_FIELDS);
      expect(s.model.version).toBe('pay-risk-v1');
      if (s.model.status === 'ok') {
        expect(s.model.reason).toBeNull();
        expect(Number.isInteger(s.model.value) && s.model.value >= 0 && s.model.value <= 100).toBe(true);
        expect(['low', 'grey', 'high']).toContain(s.model.band);   // the model never produces critical
      } else {
        expect(s.model.status).toBe('unavailable');
        expect(s.model.value).toBeNull();
        expect(s.model.reason).toMatch(MODEL_REASONS);
      }
      expect(s.band).toBe(bandsRule(s));   // A14: the stored band is the bands rule over the stored value and floors (pay-weights-v0)
    }
    const ok = scores.filter(s => s.model.status === 'ok').length;
    const reasons = countBy(scores.filter(s => s.model.status !== 'ok'), s => s.model.reason);
    console.log(`[payments-4] model ok ${ok}/${scores.length} (${pct(ok, scores.length)}%), unavailable ${JSON.stringify(reasons)}; /status.model latency ${JSON.stringify(scorer.status().latencyMs)} ms, breaker ${scorer.status().breaker}; model bands ${JSON.stringify(countBy(scores, s => s.model.band ?? 'none'))}`);
    expect(ok / scores.length).toBeGreaterThanOrEqual(0.95);

    // A14: live Kafka order is not replay order (P1 Known limits), so the offline replay's bands are LOGGED, not asserted.
    const inputs = await gatherRunInputs({ getDb: getDbOps, runId: RUN_ID, anchorMs: ANCHOR_MS, historyDays: HISTORY_DAYS, minutes: MINUTES });
    const { db: replayDb } = await replayPaymentsPlan({ plan, secret: TEST_KEY, weights: PAYMENTS_WEIGHTS, atoRows: inputs.atoRows });
    const replayBand = new Map([...replayDb.tables.get('pay_scores').values()].map(r => [r.data.checkoutId, r.data.band]));
    const diffs = scores.filter(s => replayBand.get(s.checkoutId) !== s.band);
    console.log(`[payments-4] live vs offline replay: ${diffs.length}/${scores.length} checkouts differ in band ${JSON.stringify(countBy(diffs, s => `${replayBand.get(s.checkoutId) ?? 'missing'}->${s.band}`))}`);
  });

  it('decisions in shadow: would-have records only; no model_raise; band differs from the deterministic band only low -> grey by the boost', async () => {
    const actions = await runActions();
    expect(actions.length).toBeGreaterThan(0);
    let withModel = 0;
    let boosted = 0;
    for (const a of actions) {
      expect(a).toMatchObject({ outcome: 'would_have', mode: 'shadow', wouldHave: true, runId: RUN_ID, simulated: true });
      expect(a.reasonCodes).not.toContain('model_raise');
      if (a.band !== a.deterministicBand) {
        expect([a.deterministicBand, a.band]).toEqual(['low', 'grey']);
        expect(a.reasonCodes).toContain('campaign_boost');
        boosted++;
      }
      if (a.model) {
        withModel++;
        expect(a.model.mode).toBe('shadow');
        expect(a.model.raised).toBe(false);
      }
      if (a.campaign) {
        expect(Object.keys(a.campaign).sort()).toEqual(['hits', 'version']);
        for (const h of a.campaign.hits) expect(h).toMatch(/^(counter|graph):[a-z_]{1,32}$/);
      }
    }
    expect(withModel).toBeGreaterThan(0);   // the model reached the executor
    const json = JSON.stringify(actions);
    expect(json).not.toMatch(IDENTITY_RE);
    expect(json).not.toMatch(INFRA_ANY);
    console.log(`[payments-4] actions ${actions.length} by policy ${JSON.stringify(countBy(actions, a => a.policyId))}; with model ${withModel}; model_would_raise ${actions.filter(a => a.reasonCodes.includes('model_would_raise')).length}; boosted low->grey ${boosted}; with campaign hits ${actions.filter(a => a.campaign).length}; hook ${JSON.stringify(hook.status())}`);
  });

  it('Redis holds keyed keys only: the run\'s counter keys carry a TTL within window + 60 min and infrastructure-key members', async () => {
    const redis = getRedisClient();
    const candidates = runCounterKeys(await runCheckouts());
    expect(candidates.size).toBeGreaterThan(0);
    const mine = [];
    const runKeys = new Set();
    for (const c of await runCheckouts()) for (const v of Object.values(infraKeysOf(hasher, storedKeySource(c)))) if (v) runKeys.add(v);
    let foreignMembers = 0;
    const members = [];
    for (const [k, s] of candidates) {
      if (!(await redis.exists(k))) continue;
      mine.push(k);
      const ttl = await redis.ttl(k);
      expect(ttl).toBeGreaterThan(0);
      expect(ttl).toBeLessThanOrEqual((s.windowMinutes + CAMPAIGN_CONFIG.counters.ttlSlackMinutes) * 60);
      const ms = await redis.zrange(k, 0, -1);
      expect(ms.length).toBeGreaterThan(0);
      for (const m of ms) {
        expect(m).toMatch(INFRA_KEY_RE);
        expect(infraKindOf(m)).toBe(s.member);
        if (!runKeys.has(m)) foreignMembers++;   // an earlier run of this suite under the same test key (never a live key)
        members.push(m);
      }
    }
    expect(mine.length).toBeGreaterThan(0);
    const all = await scanKeys(redis, `${COUNTER_PREFIX}:*`);
    expect(all.length).toBeGreaterThanOrEqual(mine.length);
    for (const k of all) {
      const [seed, ...rest] = k.slice(COUNTER_PREFIX.length + 1).split(':');
      expect(Object.keys(CAMPAIGN_CONFIG.seeds)).toContain(seed);
      expect(rest.join(':')).toMatch(INFRA_KEY_RE);   // live keys too: format only
    }
    const json = JSON.stringify([...all, ...members]);
    expect(json).not.toMatch(IDENTITY_RE);
    expect(json).not.toMatch(BIN_LEAK);
    expect(IPV4.test(json)).toBe(false);
    console.log(`[payments-4] redis: ${all.length} ${COUNTER_PREFIX} keys, ${mine.length} of this run (seeds ${JSON.stringify(countBy(mine, k => k.split(':')[3]))}); ${members.length} members, ${foreignMembers} from an earlier run of this suite (test key only)`);
  });

  it('graph: one scoped tick through Neo4j; keys-only nodes; ATO labels untouched; the ring campaign; non-run rows byte-identical', async () => {
    const nowIso = finalTickIso(plan);
    tickResult = await service.tick({ nowIso });
    console.log(`[payments-4] tick at ${nowIso}: ${JSON.stringify(tickResult)}; service ${JSON.stringify(service.status())}`);
    expect(tickResult.status).toBe('ok');
    const res = await neo4jRun(`${RUN_NODES} MATCH (a)-[u:PAY_USED]->(i:PayInfra) RETURN properties(a) AS a, properties(u) AS u, properties(i) AS i LIMIT 20000`, { runId: RUN_ID });
    expect(res.records.length).toBeGreaterThan(0);
    const props = [];
    for (const r of res.records) {
      const a = r.get('a'); const u = r.get('u'); const i = r.get('i');
      props.push(a, u, i);
      expect(Object.keys(a).every(k => ['key', 'runId', 'simulated', 'runIds'].includes(k))).toBe(true);
      expect(infraKindOf(a.key)).toBe('account');
      expect(a.runId).toBe(RUN_ID);
      expect(a.simulated).toBe(true);
      expect(Object.keys(i).every(k => ['key', 'kind'].includes(k))).toBe(true);
      expect(i.key).toMatch(INFRA_KEY_RE);
      expect(infraKindOf(i.key)).toBe(i.kind);
      expect(Object.keys(u).every(k => ['edge', 'firstTs', 'lastTs'].includes(k))).toBe(true);
    }
    const pj = JSON.stringify(props);
    expect(pj).not.toMatch(IDENTITY_RE);
    expect(pj).not.toMatch(BIN_LEAK);
    expect(IPV4.test(pj)).toBe(false);
    const now = await neo4jCounts();
    expect(now.AtoAccount).toBe(neo4jBefore.AtoAccount);
    expect(now.AtoInfra).toBe(neo4jBefore.AtoInfra);

    const campaigns = await runCampaigns();
    console.log(`[payments-4] neo4j ${res.records.length} PAY_USED edges of the run; counts ${JSON.stringify(now)}; run campaigns ${campaigns.length} ${JSON.stringify(countBy(campaigns, c => `${c.status}:${(c.seedKinds || []).join('+')}`))}`);
    for (const c of campaigns) {
      expect(() => validateCampaign(c)).not.toThrow();
      expect(c.campaignId).toMatch(CAMPAIGN_ID_RE);
      expect(c).toMatchObject({ runIds: [RUN_ID], runId: RUN_ID, simulated: true, keyId: hasher.keyId });
      const cj = JSON.stringify(c);
      expect(cj).not.toMatch(IDENTITY_RE);
      expect(cj).not.toMatch(LABEL_VOCAB);
      expect(cj).not.toMatch(BIN_LEAK);
      expect(IPV4.test(cj)).toBe(false);
      expect(findPanLike(c)).toBeNull();
    }
    // The ring (evaluation reads the plan: this test may read labels): mules sharing one drop address.
    const byId = new Map(checkoutEvents().map(e => [e.value.checkoutId, e.value]));
    const ring = plan.labels.filter(l => l.pattern === 'reshipping_ring');
    const drops = new Map();
    for (const l of ring) for (const id of l.checkoutIds) { const v = byId.get(id); if (v?.shipping?.hash) drops.set(v.shipping.hash, (drops.get(v.shipping.hash) ?? new Set()).add(v[ACCOUNT_FIELD])); }
    const best = [...drops.values()].sort((a, b) => b.size - a.size)[0] ?? new Set();
    if (best.size >= CAMPAIGN_CONFIG.graph.seeds.shipping.minAccounts) {
      const mules = [...best].map(b => hasher.infraKey('account', b));
      const hit = campaigns.find(c => c.status === 'ACTIVE' && mules.every(m => c.members.some(x => x.key === m)));
      expect(hit, `one ACTIVE campaign holds all ${mules.length} mules sharing a drop (${campaigns.length} run campaigns)`).toBeTruthy();
      expect(hit.seedKinds).toContain('shipping');
      console.log(`[payments-4] ring: ${mules.length} mules sharing one drop found together in one ACTIVE campaign (${hit.memberCount} members, seeds ${hit.seedKinds.join('+')})`);
    } else {
      console.log(`[payments-4] ring campaign not asserted: ${ring.length ? `at most ${best.size} mule account(s) share one drop (< ${CAMPAIGN_CONFIG.graph.seeds.shipping.minAccounts})` : `no reshipping_ring label planned (skipped ${JSON.stringify(plan.skipped)})`}`);
    }
    expect(await nonRunCampaignRows()).toEqual(liveCampaignsBefore);   // the scoped tick wrote no live or kept-run row
  });

  it('routes: open /status and /overview carry counts and codes only; admin campaign views need the token and show 16-character prefixes', async () => {
    const runtime = {
      ingestion: ing, ingestionStatus: { enabled: true, reason: null }, prevention, preventionStatus: { enabled: true, reason: null },
      model: scorer, modelStatus: { enabled: true, reason: null }, intelligence: hook, campaigns: service,
      campaignsStatus: { enabled: true, reason: null, countersEnabled: true, countersReason: null, graphEnabled: true, graphReason: null }
    };
    const adminRead = requireSafetyAdminRead({ getToken: () => ADMIN });
    const app = express();
    app.use(express.json());
    app.use('/risk/intelligence', createPaymentsIntelligenceRouter({ getDb: getDbOps, getRuntime: () => runtime, adminRead }));
    app.use('/risk', createPaymentsRiskRouter({ getDb: getDbOps, getRuntime: () => runtime, getRegistry: () => registry, adminRead }));
    server = app.listen(0);
    base = `http://127.0.0.1:${server.address().port}`;

    const st = await call('/risk/status');
    const ov = await call('/risk/overview?hours=24');
    expect(st.status).toBe(200);
    expect(ov.status).toBe(200);
    console.log(`[payments-4] /status.model ${JSON.stringify(st.body.data.model)}; /status.campaigns ${JSON.stringify(st.body.data.campaigns)}; /overview.intelligence ${JSON.stringify(ov.body.data.intelligence)}`);
    expect(st.body.data.model).toMatchObject({ enabled: true, version: 'pay-risk-v1', backend: 'triton' });
    expect(st.body.data.campaigns).toMatchObject({ enabled: true, countersEnabled: true, graphEnabled: true });
    expect(ov.body.data.intelligence).toBeTruthy();
    const runBuyers = [...new Set(checkoutEvents().map(e => e.value[ACCOUNT_FIELD]))];
    for (const json of [JSON.stringify(st.body), JSON.stringify(ov.body)]) {
      expect(json).not.toMatch(OPEN_ROUTE_IDS);
      expect(json).not.toMatch(INFRA_ANY);
      expect(json).not.toMatch(BIN_LEAK);
      expect(json.includes(RUN_ID)).toBe(false);
      expect(json.includes(TEST_KEY)).toBe(false);
      expect(runBuyers.filter(b => json.includes(b))).toEqual([]);
    }

    // fix round 1 M4: the admin gate runs before the lookup, so the 401 checks never depend on the run having a campaign
    const NO_SUCH = 'PCX-AAAAAAAAAAAAAAAA';
    for (const p of [`/risk/intelligence/campaigns/${NO_SUCH}`, `/risk/intelligence/campaigns/${NO_SUCH}/graph`, '/risk/intelligence/campaigns', '/risk/model/drift']) expect((await call(p)).status, p).toBe(401);
    expect((await call(`/risk/intelligence/campaigns/${NO_SUCH}`, { admin: true })).status).toBe(404);   // positive control: the token passes the gate
    const campaigns = await runCampaigns();
    if (!campaigns.length) { console.log('[payments-4] admin campaign detail / graph not exercised: the run produced no campaign (401 checks ran)'); return; }
    const id = campaigns[0].campaignId;
    expect((await call(`/risk/intelligence/campaigns/${id}`)).status).toBe(401);
    expect((await call(`/risk/intelligence/campaigns/${id}/graph`)).status).toBe(401);
    const one = await call(`/risk/intelligence/campaigns/${id}`, { admin: true });
    const g = await call(`/risk/intelligence/campaigns/${id}/graph`, { admin: true });
    expect(one.status).toBe(200);
    expect(g.status).toBe(200);
    expect(one.body.data.campaignId).toBe(id);
    for (const m of one.body.data.members) expect(m).toMatch(/^pia_[a-p]{12}$/);
    for (const i of one.body.data.infrastructure) expect(i.prefix).toMatch(/^pi[cdis]_[a-p]{12}$/);
    for (const n of g.body.data.nodes) expect(n.id).toMatch(/^pi[acdibs]_[a-p]{12}$/);
    for (const json of [JSON.stringify(one.body), JSON.stringify(g.body)]) {
      expect(json).not.toMatch(INFRA_FULL);
      expect(json).not.toMatch(IDENTITY_RE);
      expect(json).not.toMatch(BIN_LEAK);
    }
    console.log(`[payments-4] admin campaign ${id}: ${one.body.data.members.length} member prefixes, graph ${g.body.data.nodes.length} nodes / ${g.body.data.links.length} links`);
  });

  it('nothing of the run reached the WebSocket bus', async () => {
    expect(bus.some(e => e.type === PROBE_TYPE)).toBe(true);
    const json = JSON.stringify(bus.filter(e => e.type !== PROBE_TYPE));
    const campaigns = await runCampaigns();
    expect(json).not.toContain(RUN_ID);
    expect(json).not.toMatch(/PCX-/);
    expect(json).not.toMatch(INFRA_ANY);
    expect(json).not.toContain('"domain":"payments"');
    for (const c of campaigns) expect(json).not.toContain(c.campaignId);
    for (const e of checkoutEvents()) { expect(json).not.toContain(e.value.checkoutId); expect(json).not.toContain(e.value[ACCOUNT_FIELD]); }
    console.log(`[payments-4] bus: ${bus.length} events, 0 matches`);
  });

  it('policies and controls: 40 rows (KYA_PACK included), every row identical, TS-PAY-MODEL shadow v1; manifests and controls identical', async () => {
    const now = await snapshotSafety(db());
    expect(Object.keys(now.policies)).toHaveLength(40);
    expect(Object.keys(safetyBefore.policies)).toHaveLength(40);
    const model = JSON.parse(now.policies[PAYMENTS_MODEL_POLICY_ID]);
    expect(model).toMatchObject({ mode: 'shadow', version: 1 });
    for (const id of ALL_PAY_IDS) expect(JSON.parse(now.policies[id]).mode).toBe('shadow');
    expect(stripProductionEvidence(now.policies)).toEqual(stripProductionEvidence(safetyBefore.policies));   // P3 rule: TS-ATO metrics.production aside
    expect(now.modes).toBe(safetyBefore.modes);
    expect(now.manifests).toBe(safetyBefore.manifests);
    expect(now.controls).toBe(safetyBefore.controls);
  });

  it('benchmark isolation: a free smoke run (seed 9801, write: false) leaves every live table, Redis and Neo4j unchanged', async () => {
    const redis = getRedisClient();
    const tables = await countTables(db(), WHOLE_TABLES);
    const keys = new Set(await scanKeys(redis, '*'));
    const size = await redis.dbsize();
    const graphCounts = await neo4jCounts();
    const { reports, written } = await runBenchmark({ seeds: [9801], configs: ['rules', 'rules_no_campaign', 'rules_model'], dataset: { buyers: 60, merchants: 5, minutes: 30, historyDays: 3 }, write: false, log: (m) => console.log(`[payments-4] ${m}`) });
    expect(Object.keys(reports).sort()).toEqual(['rules', 'rules_model', 'rules_no_campaign']);
    expect(written).toEqual({});
    for (const r of Object.values(reports)) expect(r.complete).toBe(true);
    expect(await countTables(db(), WHOLE_TABLES)).toEqual(tables);
    // Redis: no key added; a key that vanished can only have expired by TTL (the shared Redis keeps expiring live keys)
    const after = new Set(await scanKeys(redis, '*'));
    const added = [...after].filter(k => !keys.has(k));
    const removed = [...keys].filter(k => !after.has(k));
    expect(added).toEqual([]);   // fix round 1 M1: the assertion; DBSIZE also counts expired-but-unreclaimed keys, so it is logged only
    const sizeAfter = await redis.dbsize();
    expect(await neo4jCounts()).toEqual(graphCounts);
    console.log(`[payments-4] benchmark smoke: ${Object.entries(reports).map(([c, r]) => `${c} blocked $${r.metrics.fraudBlockedUsd.total}`).join(', ')}; redis dbsize ${size} -> ${sizeAfter} (${removed.length} keys vanished by TTL, 0 added; expected ${size - removed.length} if no other key was reclaimed); tables and neo4j unchanged`);
  }, 600000);

  it('cleanup by run id: zero run rows (pay_campaigns included), zero run nodes in Neo4j; kept runs and whole-table counts as at start', async () => {
    server?.close();
    await ing.stop();   // no in-flight ingestion may re-add rows while the run is deleted
    await prevention.drain({ timeoutMs: 30000 });
    await prevention.stop({ timeoutMs: 5000 });
    await service.stop({ timeoutMs: 5000 });
    await sleep(1000);
    const counterKeys = runCounterKeys(await runCheckouts());   // read before the rows are deleted
    // fix round 1 M5: the run's own infrastructure keys (graph kinds), read before the rows are deleted
    const runInfra = [...new Set((await runCheckouts()).flatMap(c => { const k = infraKeysOf(hasher, storedKeySource(c)); return ['card', 'device', 'ip', 'shipping'].map(x => k[x]).filter(Boolean); }))];
    expect(runInfra.length).toBeGreaterThan(0);
    expect(num((await neo4jRun('MATCH (i:PayInfra) WHERE i.key IN $keys RETURN count(i) AS n', { keys: runInfra })).records[0].get('n'))).toBeGreaterThan(0);   // non-vacuous: the tick wrote them
    const pre = await countRunRows({ getDb: getDbOps, runId: RUN_ID });
    for (const t of ['pay_cards', 'pay_checkouts', 'pay_scores', 'pay_ground_truth', 'pay_actions']) expect(pre[t], `${t} rows before cleanup`).toBeGreaterThan(0);
    const result = await cleanupRun({ getDb: getDbOps, runId: RUN_ID, graph });
    cleaned = true;
    console.log(`[payments-4] cleanup ${JSON.stringify(result)}`);
    expect(result.neo4j).toBeTruthy();
    expect(result.neo4j.error).toBeUndefined();
    expect(result.neo4j.deleted).toBeGreaterThan(0);
    const left = await countRunRows({ getDb: getDbOps, runId: RUN_ID });
    expect(Object.keys(left)).toContain('pay_campaigns');
    expect(Object.entries(left).filter(([, n]) => n > 0)).toEqual([]);
    expect(num((await neo4jRun(`${RUN_NODES} RETURN count(a) AS n`, { runId: RUN_ID })).records[0].get('n'))).toBe(0);
    expect(await countTables(db(), WHOLE_TABLES)).toEqual(tablesBefore);
    expect(await keptRunCounts()).toEqual(keptBefore);
    expect(await nonRunCampaignRows()).toEqual(liveCampaignsBefore);   // cleanup touched no live or kept-run campaign
    const graphAfter = await neo4jCounts();
    expect(graphAfter.PayAccount).toBe(neo4jBefore.PayAccount);
    expect(num((await neo4jRun('MATCH (i:PayInfra) WHERE i.key IN $keys RETURN count(i) AS n', { keys: runInfra })).records[0].get('n'))).toBe(0);   // M5: the run's own infrastructure is gone
    console.log(`[payments-4] PayInfra start ${neo4jBefore.PayInfra} -> end ${graphAfter.PayInfra} (global, logged only: N2 round 2)`);
    expect(graphAfter.AtoAccount).toBe(neo4jBefore.AtoAccount);
    expect(graphAfter.AtoInfra).toBe(neo4jBefore.AtoInfra);
    // Redis: no delete by design (ruling 23); the run's keys stay until their TTL (test key only, keyed values only)
    const redis = getRedisClient();
    let remaining = 0;
    for (const [k, s] of counterKeys) {
      if (!(await redis.exists(k))) continue;
      remaining++;
      const ttl = await redis.ttl(k);
      expect(ttl).toBeGreaterThan(0);
      expect(ttl).toBeLessThanOrEqual((s.windowMinutes + CAMPAIGN_CONFIG.counters.ttlSlackMinutes) * 60);
    }
    const after = await snapshotSafety(db());
    expect(stripProductionEvidence(after.policies)).toEqual(stripProductionEvidence(safetyBefore.policies));
    expect(after.modes).toBe(safetyBefore.modes);
    expect(after.manifests).toBe(safetyBefore.manifests);
    expect(after.controls).toBe(safetyBefore.controls);
    console.log(`[payments-4] after cleanup: neo4j ${JSON.stringify(graphAfter)} (start ${JSON.stringify(neo4jBefore)}; orphan PayInfra pruning may lower PayInfra); ${remaining} run Redis keys left to expire by TTL (test key only)`);
  });
});
