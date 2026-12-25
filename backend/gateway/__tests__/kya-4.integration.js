// backend/gateway/__tests__/kya-4.integration.js
/**
 * Know Your Agent K4 (disputes on agent purchases, liability, operator reserves) on the production stack (plan K4 Task 7a; run by the
 * controller only, in 7b). Lives here because it needs KYA and Payments, which import nothing from each other.
 *
 * Prerequisites: Postgres with migrations up to 033, Kafka and Redis up; DB_BACKEND=postgres, STREAMING_BACKEND=kafka,
 * CACHE_BACKEND=redis; the gateway booted once on this branch (40 policies), then STOPPED (checked), 15 minutes after a live run.
 *
 * Free: the dispute service is built with `drafter: null`, whatever PAYMENTS_DISPUTE_DRAFTER says, and the page scan has the rules layer
 * alone. No other part of this suite can reach a model.
 *
 * A small world made by hand under the run id of seed 3073, no simulator plan: five operators, 25 agent purchases, one ordinary one, a
 * dispute on each. They go through the real ingress, monitor, verification, hand-over, checkout and dispute consumers, in this process,
 * on consumer groups of its own and under TEST-ONLY hash keys. Purchases above the mandate's cap are refused in shadow, so they are paid
 * and their proposal names the operator. No timer runs: the sweeps are called by hand, and the one of Payments sees this run only.
 * It shows that the parts work together, and says NOTHING about how good the proposals are.
 *
 * Next to data that must survive: preconditions are proven and the start state recorded before the first row is written (kept runs row by
 * row, the whole ledger); afterAll removes the run, its reserve postings and its three reviewers, also after a failure. Policies, modes,
 * containment and controls are only read; audit entries go to an array. No FLUSH, no KEYS.
 *
 * IF THE PROCESS DIES, the reserve postings can only be found with this file's KYA_KEY. ALWAYS set KYA_HASH_KEY to it for the KYA cleanup:
 * with the key of .env it refuses with reserve_key_mismatch when a recovery was posted, but a deposit alone is not noticed and stays behind.
 * The start of the run prints the commands, the consumer groups and the SQL that removes the reviewers.
 * Kept runs, other KYA runs and the Payments runs that hold disputes are compared row by row; other Payments runs are only counted.
 * AFTERWARDS the restarted gateway (PAYMENTS_DISPUTE_DRAFTER must not be true: it would draft these disputes with a paid model) reads this run's Payments events again (known since P1): once `lastIngestedAt` settles, run
 * npm run kya:simulate -- --cleanup <run id>, then the same with payments:simulate.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import express from 'express';
import { createHash, randomBytes } from 'crypto';
import { initializeDb, getDbOps, getDbBackendType } from '../../shared/common/database-factory.js';
import { getStreamingBackend, getStreamingBackendType } from '../../streaming/streaming-factory.js';
import { getRedisClient, isRedisAvailable, closeRedis } from '../../shared/common/redis-client.js';
import { queryAllByRun, queryAllWhere, rowData } from '../../agents/core/account-security/fields.js';
import { toUpperLetters } from '../../agents/core/agent-identity/ids.js';
import { createKeyedHasher } from '../../agents/core/agent-identity/hashing.js';
import { SafetyCascade } from '../../agents/core/safety/safety-cascade.js';
import { RulesLayer } from '../../agents/core/safety/layers/rules-layer.js';
import { ReviewerStore } from '../../agents/core/safety/governance/reviewer-store.js';
import { requireSafetyAdmin, requireSafetyAdminRead } from '../../services/trust-safety/api/admin-auth.js';
import { assertK4Seed, KYA_K4_SEEDS } from '../../evaluation/kya/seeds.js';
import { snapshotSafety, countTables, stripProductionEvidence, stable } from '../../services/ato/__tests__/helpers/stack.js';
import financialRoutes from '../../services/financial-platform/api/financial-routes.js';
import { getLedger } from '../../services/financial-platform/services/ledger.js';
import { buildKyaServices, buildKyaVerification } from '../../services/kya/services.js';
import { runKeysPattern } from '../../services/kya/behaviour/counters.js';
import { loadIngressConfig } from '../../services/kya/boot.js';
import { KyaStreamMonitor } from '../../services/kya/monitor.js';
import { SWEEP_SCAN, SWEEP_WINDOW_MS } from '../../services/kya/verification-service.js';
import { createTrustResolver } from '../../services/kya/trust-resolver.js';
import { createKyaIngressRouter, kyaRawBodyParsers } from '../../services/kya/ingress.js';
import { createKyaRouter } from '../../services/kya/api.js';
import { createKyaAnalystRouter } from '../../services/kya/analyst-api.js';
import { createKyaStores } from '../../services/kya/stores.js';
import { handOffCheckout } from '../../services/kya/checkout-handoff.js';
import { operatorIdFor, keyRefFor } from '../../services/kya/ids.js';
import { LIABILITY_STATUSES } from '../../services/kya/k4-tables.js';
import { startLiability } from '../../services/kya/liability/boot.js';
import { LiabilityService, liabilityIdFor } from '../../services/kya/liability/service.js';
import { AgentEvidence } from '../../services/kya/liability/agent-evidence.js';
import { LEDGER_SOURCE, ReserveLedger, postingKeyFor } from '../../services/kya/liability/reserve-ledger.js';
import { KYA_MODEL_POLICY_ID, KYA_POLICY_IDS } from '../../services/kya/policies/kya-pack.js';
import { KYA_REQUESTS_TOPIC, KYA_REGISTRY_TOPIC, PAYMENTS_ISSUER_TOPIC, PAYMENTS_CHECKOUT_TOPIC, SIM_RUN_ID_RE } from '../../services/kya/constants.js';
import { APPLICATIONS } from '../../services/kya/simulator/catalog.js';
import { paymentEventFor, issuerEventFor } from '../../services/kya/simulator/payment-event.js';
import { disputeEventFor, disputeIdsFor, NETWORK_OF_BIN, REASON_CODES, RESPONSE_DAYS } from '../../services/kya/simulator/dispute-event.js';
import { httpTransport, signedRequest, signMandate } from '../../services/kya/simulator/agent-client.js';
import { createHttpAnalyst } from '../../services/kya/simulator/analyst-client.js';
import { deriveKeyPair } from '../../services/kya/simulator/keys.js';
import { simRunIdFor, principalIdFor, agentRefFor, checkoutRefFor, counterpartyFor, nonceFor } from '../../services/kya/simulator/ids.js';
import { KEPT_SEEDS } from '../../services/kya/simulator/seed-rules.js';
import { cleanupRun as cleanupKya, countRunRows as countKya, RUN_TABLES, K2_RUN_TABLES, K3_RUN_TABLES, K4_RUN_TABLES } from '../../services/kya/simulator/cleanup.js';
import { assertKyaPortClosed, assertKyaGatewayStopped, kafkaGroupOf } from '../../services/kya/__tests__/helpers/gateway-guard.js';
import { createPaymentsIngestion } from '../../services/payments/ingestion.js';
import { DISPUTES_TOPIC } from '../../services/payments/constants.js';
import { PaymentsLedger, ledgerRowsOf } from '../../services/payments/disputes/ledger-adapter.js';
import { createDisputeRiskEventWriter } from '../../services/payments/disputes/risk-events.js';
import { LossService } from '../../services/payments/disputes/losses.js';
import { EvidenceBuilder } from '../../services/payments/disputes/evidence.js';
import { EVIDENCE_WEIGHTS } from '../../services/payments/disputes/evidence-config.js';
import { DisputeService } from '../../services/payments/disputes/dispute-service.js';
import { PaymentsDisputeIngestion } from '../../services/payments/disputes/dispute-ingestion.js';
import { createAgentDisputeReader } from '../../services/payments/disputes/agent-dispute-view.js';
import { createPaymentsDisputesRouter } from '../../services/payments/disputes/api.js';
import { createSimulatedIssuerDecider } from '../../services/payments/simulator/issuer-decision.js';
import { PAYMENTS_TABLES, PREVENTION_TABLES, DISPUTE_TABLES, INTELLIGENCE_TABLES } from '../../services/payments/tables.js';
import { cleanupRun as cleanupPayments, countRunRows as countPayments, RUN_TABLES as PAYMENTS_RUN_TABLES } from '../../services/payments/simulator/cleanup.js';
import { assertGatewayStopped } from '../../services/payments/__tests__/helpers/gateway-guard.js';
import { createAgentEvidencePort } from '../agent-evidence-port.js';
import { PAUSE, centsByAccount, moneyOfCases, pairProblems, sumTotals } from './helpers/kya-4-checks.js';

const SUITE = 'kya-4.integration';
const SEED = assertK4Seed(KYA_K4_SEEDS.integration[0], 'integration');   // fixed: no variable can point this suite elsewhere
const RUN_ID = simRunIdFor(SEED, Math.floor(Date.now() / 60000) * 60000);
const KYA_KEY = 'c8'.repeat(32);
const PAYMENTS_KEY = 'd9'.repeat(32);
const tag = randomBytes(3).toString('hex');
const GROUP = `kya4-it-${tag}`;
const PAYMENTS_GROUP = `kya4-it-pay-${tag}`;
const DISPUTES_GROUP = `kya4-it-dsp-${tag}`;
const ADMIN = `kya4-it-admin-${randomBytes(12).toString('hex')}`;
const REVIEWER_PREFIX = 'kya4-it-';
const REVIEWER_IDS = Object.freeze(Object.fromEntries(['a', 'b', 'c'].map(x => [x, `${REVIEWER_PREFIX}${x}-${tag}`])));
const POLICY_COUNT = 40;
const KYA_POLICIES = Object.freeze([...Object.values(KYA_POLICY_IDS), KYA_MODEL_POLICY_ID].sort());
const KYA_ROWS = Object.freeze([...RUN_TABLES, ...K2_RUN_TABLES, ...K3_RUN_TABLES, ...K4_RUN_TABLES].map(([t]) => t));
const ALL_ROWS = Object.freeze([...new Set([...KYA_ROWS, ...PAYMENTS_RUN_TABLES.map(([t]) => t), 'cases'])]);
const CAMPAIGN_TABLES = Object.freeze(['kya_campaigns', 'pay_campaigns']);   // these name their runs in a list
const COUNTED_TABLES = Object.freeze([...new Set([...KYA_ROWS, ...Object.keys({ ...PAYMENTS_TABLES, ...PREVENTION_TABLES, ...DISPUTE_TABLES, ...INTELLIGENCE_TABLES }),
  'financial_ledger', 'cases', 'auth_events', 'ato_actions', 'ato_campaigns', 'sellers', 'safety_verdicts', 'safety_audit_log', 'safety_reviewers'])]);
const PAYMENTS_KEPT_RUNS = Object.freeze(['PSIM-1616_20261216T2231', 'PSIM-2626_20261217T0337', 'PSIM-3636_20261218T0139', 'PSIM-4646_20261220T2052']);
const COUNTER_KEYS = runKeysPattern(RUN_ID);
const AGENT_FACT_IDS = Object.freeze(['F14', 'F15', 'F16', 'F17', 'F18', 'F19', 'F20', 'F21']);
/** What one purchase may cost under every mandate here; a purchase above it is outside the mandate. */
const CAP_CENTS = 5000;
const DAY_MS = 60000;        // 20 simulated days to answer = 20 minutes: no deadline passes during the suite
const SHORT_DAY_MS = 500;    // 10 seconds: this one is missed on purpose
const EXTRA = 900000;        // ordinals no plan reaches

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const db = () => getDbOps();
const need = (ok, msg) => { if (!ok) throw new Error(`${SUITE}: ${msg}`); };
const say = (m) => console.log(`[kya-4] ${m}`);
const codeOf = (err) => String(err?.code || err?.message || err).slice(0, 160);
const iso = (ms) => new Date(ms).toISOString();
const usd = (cents) => cents / 100;
const allZero = (counts) => Object.values(counts).every(n => n === 0);
const hasher = createKeyedHasher(KYA_KEY);
/** What removes this run when no hook does. Names where the key stands, never the key. */
const BY_HAND = Object.freeze([
  `KYA_HASH_KEY=<value of the constant KYA_KEY in backend/gateway/__tests__/kya-4.integration.js> npm run kya:simulate -- --cleanup ${RUN_ID}`, `npm run payments:simulate -- --cleanup ${RUN_ID}`,
  `DELETE FROM safety_reviewers WHERE reviewer_id IN (${Object.values(REVIEWER_IDS).map(id => `'${id}'`).join(', ')});`
]);
const digest = (rows) => `${rows.length}:${createHash('sha256').update(rows.map(stable).sort().join('\n')).digest('hex').slice(0, 16)}`;

/** The purchases, by operator. Amounts are odd on purpose: a sum in floating dollars would show. */
const BOUGHT = Object.freeze({
  inside: { op: 'A', amountCents: 2319 }, overridden: { op: 'A', amountCents: 1999 }, revoked: { op: 'A', agent: 'second', amountCents: 2903 },
  missed: { op: 'M', amountCents: 7919, dayMs: SHORT_DAY_MS },
  ...Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`crowd${i}`, { op: 'B', amountCents: 6117 }])),
  beforeLedger: { op: 'C', amountCents: 5101 }, afterFirstLeg: { op: 'C', amountCents: 5203 }, afterPair: { op: 'C', amountCents: 5309 }, afterRow: { op: 'C', amountCents: 5417 },
  adopted: { op: 'C', amountCents: 5519 }, twins: { op: 'C', amountCents: 5623 }, restarted: { op: 'C', amountCents: 5701 },
  over1: { op: 'D', amountCents: 6421 }, over2: { op: 'D', amountCents: 6421 }, landed: { op: 'C', amountCents: 5807 }, changed: { op: 'D', agent: 'second', amountCents: 6007 }
});
const CROWD = Object.keys(BOUGHT).filter(k => k.startsWith('crowd'));
const PLAIN_CENTS = 1234;

const audits = [];
const servers = [];
const instances = [];            // liability services beside the main one, to be stopped
const owned = [];                // consumer groups to delete
const operators = {};            // name -> { operatorId, root, agents: { name -> a function that signs one checkout } }
const operatorIds = [];          // also of an operator whose registration failed later
const bought = {};               // name -> { requestId, checkoutId, principalId, network, amountCents, disputeId, liabilityId }
const deposits = [];             // cents that were posted
const tokens = {};               // a, b, c; never printed
const strayEntries = [];         // rows a route wrote that it should have refused
let streaming = null; let before = null; let writing = false; let cleaned = false; let aborted = false; let setup = null;
let built; let runtime; let monitor = null; let ingestion = null; let disputeIngestion = null; let disputes = null; let origin; let send; let main; let plain; let disputeN = 0;
let nonceN = 0;

async function until(done, ms, stepMs = 250) {
  for (const end = Date.now() + ms; ;) {
    if (await done()) return true;
    if (Date.now() >= end) return false;
    await sleep(stepMs);
  }
}
const goOn = () => need(!aborted, 'stopped: the suite is shutting down');
const rowsOf = (table) => queryAllByRun(db(), table, RUN_ID);
const reviewers = new ReviewerStore({ getDb: getDbOps, audit: null });   // the real store: only a hash of a token is written

// ---- the ledger -----------------------------------------------------------------------------------------------------------

const allLedgerRows = () => queryAllWhere(db(), 'financial_ledger', '', [], () => true);
/** Every row on the reserve of an operator of this suite, by the hash of its id and not by any row of the run. */
async function ownReserveRows() {
  const out = [];
  for (const id of operatorIds) { const subject = hasher.hash('reserve', id); out.push(...await queryAllWhere(db(), 'financial_ledger', "data->>'sellerId' = ?", [subject], r => r.sellerId === subject)); }
  return out;
}
/** The rows of one case, all its recoveries and reversals. */
async function legsOf({ liabilityId }) {
  const rows = [];
  for (const kind of ['recovery', 'reversal']) for (const seq of ['1', '2', '3']) for (const side of ['D', 'C']) {
    const row = rowData(await db().getById('financial_ledger', 'entry_id', `LED-${postingKeyFor(kind, liabilityId, seq)}-${side}`));
    if (row) rows.push(row);
  }
  return rows;
}
async function expectOnePair(c) {
  const rows = await legsOf(c);
  expect(rows).toHaveLength(2);
  expect(pairProblems(rows)).toEqual([]);
  expect(centsByAccount(rows)).toEqual({ FRAUD_LOSS: c.amountCents, OPERATOR_RESERVE: -c.amountCents });
}
const balanceOf = (name) => main.ledger.balanceCents(operators[name].operatorId);

// ---- what must survive ----------------------------------------------------------------------------------------------------

async function fingerprint(runId) {
  const out = {};
  for (const table of ALL_ROWS) out[table] = digest(await queryAllByRun(db(), table, runId));
  for (const table of CAMPAIGN_TABLES) out[`${table}.runIds`] = digest(await queryAllWhere(db(), table, "data->'runIds' @> ?::jsonb", [JSON.stringify([runId])], () => true));
  return out;
}
const runsIn = async (table, keep = () => true) => (await queryAllWhere(db(), table, '', [], keep)).map(row => row.runId).filter(Boolean);
async function otherRuns() {
  const rows = await queryAllWhere(db(), 'kya_operators', '', [], (o) => typeof o.runId === 'string' && o.runId !== RUN_ID);
  const runs = [...new Set([...rows.map(o => o.runId), ...PAYMENTS_KEPT_RUNS, ...await runsIn('pay_disputes'), ...await runsIn('kya_liability')])].filter(run => run !== RUN_ID).sort();
  const out = {};
  for (const run of runs) out[run] = await fingerprint(run);
  return out;
}
async function takeState() {
  const safety = await snapshotSafety(db());
  const ledger = await allLedgerRows();
  return {
    policies: stripProductionEvidence(safety.policies), modes: safety.modes, manifests: safety.manifests, controls: safety.controls, tables: await countTables(db(), COUNTED_TABLES), runs: await otherRuns(),
    ledger: { rows: digest(ledger), ...centsByAccount(ledger, { loose: true }) }
  };
}
/** What is no longer as at the start, by name ([]: nothing). */
async function changedSinceStart() {
  const now = await takeState();
  return Object.keys(before).flatMap((part) => {
    if (typeof before[part] === 'string') return before[part] === now[part] ? [] : [part];
    return [...new Set([...Object.keys(before[part]), ...Object.keys(now[part])])].filter(k => stable(before[part][k]) !== stable(now[part][k])).map(k => `${part}.${k}`);
  });
}
async function assertAsAtStart() {
  const changed = await changedSinceStart();
  if (changed.length) throw new Error(`changed since the start: ${changed.join(', ')}`);
  say('kept runs, ledger, policies, modes, controls and counted tables are as at the start');
}

// ---- set-up ---------------------------------------------------------------------------------------------------------------

/** Reads only (one exception outside our data: connecting the streaming engine creates default Kafka topics that do not exist). */
async function checkPreconditions() {
  need(process.env.DB_BACKEND === 'postgres', 'requires DB_BACKEND=postgres');
  need(String(process.env.STREAMING_BACKEND ?? '').toLowerCase() === 'kafka', 'requires STREAMING_BACKEND=kafka');
  need(String(process.env.CACHE_BACKEND ?? '').toLowerCase() === 'redis', 'requires CACHE_BACKEND=redis (REDIS_URL)');
  need(SIM_RUN_ID_RE.test(RUN_ID) && !KEPT_SEEDS.includes(SEED), 'the run is not one this suite may write');
  await assertKyaPortClosed({ suite: SUITE });   // before any connection is opened

  await initializeDb();
  need(getDbBackendType() === 'postgres', 'requires Postgres reachable (the database factory fell back)');
  for (const t of COUNTED_TABLES) { try { await db().count(t); } catch (err) { need(false, `${t} cannot be read (${codeOf(err)}): apply the migrations up to 033`); } }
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
  // the monitor's own sweep is not limited to this run
  const stores = createKyaStores({ getDb: getDbOps });
  const since = iso(Date.now() - SWEEP_WINDOW_MS);
  const [log, made] = await Promise.all([stores.requests.listSince(since, SWEEP_SCAN), stores.verifications.listSince(since, SWEEP_SCAN)]);
  const known = new Set(made.rows.map(v => v.requestId));
  need(!log.truncated && !log.rows.some(r => r.route === 'checkout' && !known.has(r.requestId)), 'other checkouts of the last 15 minutes have no verification, and this suite would write one: wait 15 minutes');
  need(!made.rows.some(v => v.reservationId && v.outcome === null), 'other checkouts of the last 15 minutes are not settled, and this suite could write their outcome: wait 15 minutes');
  // the liability sweep follows live rows, and leaves every run alone that is older than this process
  const live = [...await createAgentDisputeReader({ getDb: getDbOps }).listAgentDisputes(), ...(await Promise.all(LIABILITY_STATUSES.map(s => stores.liability.listWhere('status', s)))).flat()].filter(r => !r.runId);
  need(live.length === 0, `${live.length} dispute(s) or liability case(s) without a run id exist, and the sweep of this suite would follow them: it can only run where all agent disputes are simulated`);
  const left = (await reviewers.list()).filter(r => r.reviewerId.startsWith(REVIEWER_PREFIX));
  if (left.length) say(`${left.length} reviewer(s) of an earlier, broken run are still there (${left.map(r => r.reviewerId).join(', ')}); left as they are`);
}

const CLOSED_BREAKER = Object.freeze({ canExecute: () => true, recordSuccess() {}, recordFailure() {} });
/** What KYA gets of the safety runtime: the stored policies, read-only, the kill switch as stored, and the rules layer alone. */
function safetyFrom(state) {
  const policies = new Map(Object.entries(state.policies).map(([id, json]) => [id, JSON.parse(json)]));
  const killSwitch = JSON.parse(state.controls)?.killSwitch?.on === true;
  const cascade = new SafetyCascade({ layers: [new RulesLayer()], breakerFor: () => CLOSED_BREAKER });
  return Object.freeze({ cascade, registry: { get: (id) => structuredClone(policies.get(id) ?? null) }, controls: { isKillSwitchOn: () => killSwitch }, audit: { record: async (e) => { audits.push(e); } } });
}

/** Both domains' routes as the gateway mounts them, on a free loopback port. */
async function serve(getRuntime) {
  const adminRead = requireSafetyAdminRead({ getToken: () => ADMIN });
  const adminWrite = requireSafetyAdmin({ getToken: () => ADMIN });
  const app = express();
  app.use('/api/kya/agent', ...kyaRawBodyParsers());
  app.use(express.json({ limit: '100kb' }));
  app.use('/api/kya/agent', createKyaIngressRouter({ getRuntime, enabled: () => true }));
  app.use('/api/kya', createKyaAnalystRouter({ getRuntime, getReviewerStore: () => reviewers, adminWrite }));
  app.use('/api/kya', createKyaRouter({ getRuntime, adminRead }));
  app.use('/api/payments/risk/disputes', createPaymentsDisputesRouter({ getRuntime: () => ({ disputes }), getReviewerStore: () => reviewers, adminRead, adminWrite }));
  app.use('/api/financial-platform', financialRoutes);
  const server = app.listen(0, '127.0.0.1');
  servers.push(server);
  await new Promise((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });
  return `http://127.0.0.1:${server.address().port}`;
}
const closeServers = () => Promise.all(servers.splice(0).map(s => new Promise((resolve) => { s.close(resolve); s.closeAllConnections(); })));

/** One call with the admin token, and with a reviewer's when `who` is given. -> { status, data, error, codes } */
async function call(method, path, { who = null, body, at = origin } = {}) {
  const res = await fetch(`${at}${path}`, { method, headers: { 'content-type': 'application/json', 'x-safety-admin-token': ADMIN, ...(who ? { 'x-safety-reviewer-token': tokens[who] } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const json = await res.json().catch(() => null);
  return { status: res.status, data: json?.data ?? null, error: json?.error ?? null, ...(json?.codes ? { codes: json.codes } : {}) };
}
const refusal = (status, error) => ({ status, error, data: null });
const act = (c, action, who, body) => call('POST', `/api/kya/liability/${c.liabilityId}/${action}`, { who, body });
const caseOf = (c) => built.services.stores.liability.get(c.liabilityId);
const versionOf = async (c) => (await caseOf(c)).version;
const confirm = async (c, who, party = 'operator', reasonCode = 'evidence_reviewed') => act(c, 'confirm', who, { version: await versionOf(c), party, reasonCode });
const recover = async (c, who) => act(c, 'recover', who, { version: await versionOf(c) });
const onDispute = (c, action, who, body) => call('POST', `/api/payments/risk/disputes/${c.disputeId}/${action}`, { who, body });
async function deposit(name, cents, ref, who = 'a') {
  const r = await call('POST', `/api/kya/operators/${operators[name].operatorId}/reserve-deposits`, { who, body: { amountUsd: usd(cents), depositRef: `it_${tag}_${ref}` } });
  if (r.data?.status === 'posted') deposits.push(cents);
  return r;
}

async function waitStable(ms = 90000) {
  const end = Date.now() + ms;
  for (const { groupId, topic, group } of owned) {
    const ok = await until(async () => {
      goOn();
      try { const d = await group._kafkaConsumer?.describeGroup(); return d?.state === 'Stable' && d.members?.length > 0; } catch { return false; }
    }, Math.max(0, end - Date.now()), 500);
    need(ok, `consumer group ${kafkaGroupOf(groupId, topic)} did not become Stable`);
  }
  await sleep(PAUSE.settleMs);
}

const publish = (topic, key, value) => streaming.produce(topic, key, value);
/** Payments' disputes as disputes/boot.js builds them, without its timers and WITHOUT a drafter. Its sweep covers this run only. */
function buildDisputes() {
  const weights = EVIDENCE_WEIGHTS;
  const ledger = new PaymentsLedger({ getDb: getDbOps });
  const riskEvents = createDisputeRiskEventWriter({ getDb: getDbOps });
  const losses = new LossService({ getDb: getDbOps, ledger, riskEvents, getAudit: () => null, log: (m) => console.warn(m) });
  const evidence = new EvidenceBuilder({ getDb: getDbOps, weights, agentEvidence: createAgentEvidencePort({ getRuntime: () => runtime }) });
  const service = new DisputeService({ getDb: getDbOps, ledger, losses, riskEvents, evidence, decider: createSimulatedIssuerDecider({ weights }), drafter: null, getAudit: () => null, weights, log: (m) => console.warn(m) });
  for (const read of ['listAllByStates', 'listAllPendingFollowUps']) {
    const all = service.disputes[read].bind(service.disputes);
    service.disputes[read] = async (...args) => (await all(...args)).filter(d => d.runId === RUN_ID);
  }
  return { service, losses };
}
/** Another instance of the liability service over the same database: its own locks, as a second process has. */
function another({ ledger = null, store = main.store, reserve = new ReserveLedger({ getDb: getDbOps, hasher, ledger }) } = {}) {
  const { operators: ops, requests, evidence, disputes: reader, riskEvents, reviewRule, getAudit } = main;
  const service = new LiabilityService({ store, operators: ops, requests, evidence, disputes: reader, ledger: reserve, riskEvents, reviewRule, getAudit });
  instances.push(service);
  return service;
}

async function setUp() {
  await checkPreconditions();
  const state = await takeState();
  need(Object.keys(state.policies).length === POLICY_COUNT, `expected ${POLICY_COUNT} policies, found ${Object.keys(state.policies).length}: boot the gateway once on this branch, then stop it`);
  need(KYA_POLICIES.every(id => state.policies[id] && JSON.parse(state.policies[id]).mode === 'shadow'), 'the five TS-KYA policies must be stored in shadow');
  const empty = PAYMENTS_KEPT_RUNS.filter(run => state.runs[run].pay_checkouts.startsWith('0:'));
  need(empty.length === 0, `kept Payments run(s) without a pay_checkouts row: ${empty.join(', ')}. Is this the right database? Comparing nothing with nothing would prove nothing`);
  need(Object.keys(state.runs).some(run => KEPT_SEEDS.some(s => run.startsWith(`KSIM-${s}_`))), 'no kept KYA run in kya_operators. Is this the right database?');
  before = state;
  say(`start: run ${RUN_ID}; Kafka groups ${GROUP}, ${PAYMENTS_GROUP}, ${DISPUTES_GROUP}; if this process dies, run:\n  ${BY_HAND.join('\n  ')}`);
  say(`other runs ${Object.keys(before.runs).join(',')}; ledger ${JSON.stringify(before.ledger)}`);
  goOn();

  const safety = safetyFrom(state);
  const getSafetyRuntime = () => safety;
  built = buildKyaServices({ getDb: getDbOps, secret: KYA_KEY, origin: 'http://127.0.0.1:0', config: loadIngressConfig(), getStreaming: () => ({ produce: publish }), getRedis: getRedisClient, isRedisAvailable, getAudit: () => safety.audit, getSafetyRuntime, simRunTags: true });
  const { verification, settlement } = buildKyaVerification({ getDb: getDbOps, services: built.services, getSafetyRuntime });
  const on = { enabled: true, reason: null };
  runtime = { ...built, services: { ...built.services, verification, settlement }, coreStatus: on, ingressStatus: on, monitorStatus: on, verificationStatus: on, monitor: null };
  runtime.agentTrust = createTrustResolver({ getRuntime: () => runtime });
  const { liability, status } = await startLiability({ getDb: getDbOps, services: built.services, disputeReader: createAgentDisputeReader({ getDb: getDbOps }), getAudit: () => safety.audit });
  need(status.enabled, `liability did not start: ${status.reason}`);
  Object.assign(runtime, { liability, liabilityStatus: status });
  main = liability.service;
  await main.noteEarlierRuns();   // before the first row: this run is a new one, every other an earlier one
  need(main.earlierRuns !== null && !main.earlierRuns.has(RUN_ID), 'the runs that exist could not be read');
  const followed = [...await runsIn('kya_liability'), ...await runsIn('pay_disputes', d => d.agentPurchase === true)].filter(run => !main.earlierRuns.has(run));
  need(followed.length === 0, `the sweep of this suite would follow the disputes of ${[...new Set(followed)].join(', ')}: these runs are not known as earlier ones`);

  ingestion = createPaymentsIngestion({ getDb: getDbOps, secret: PAYMENTS_KEY, groupId: PAYMENTS_GROUP, getAgentTrust: (q) => runtime.agentTrust.resolve(q) });   // no prevention, model or campaigns
  disputes = buildDisputes();
  disputeIngestion = new PaymentsDisputeIngestion({ service: disputes.service, groupId: DISPUTES_GROUP, log: (m) => console.warn(m) });
  monitor = new KyaStreamMonitor({ stores: built.services.stores, streaming, verification, settlement, groupId: GROUP });
  monitor.start();
  runtime.monitor = monitor;
  for (const [group, topic] of [[monitor.groups.requests, KYA_REQUESTS_TOPIC], [monitor.groups.registry, KYA_REGISTRY_TOPIC], [monitor.groups.issuer, PAYMENTS_ISSUER_TOPIC]]) { need(Boolean(group), `no consumer for ${topic}`); owned.push({ groupId: GROUP, topic, group }); }
  await ingestion.start({ streaming });
  for (const { topic, group } of ingestion.groups) owned.push({ groupId: PAYMENTS_GROUP, topic, group });
  await disputeIngestion.start({ streaming });
  owned.push({ groupId: DISPUTES_GROUP, topic: DISPUTES_TOPIC, group: disputeIngestion.group });
  await waitStable();

  origin = await serve(() => runtime);
  built.verifier.origin = origin;   // the target URI the ingress rebuilds must be the one the agents sign
  send = httpTransport(origin);
  goOn();
  writing = true;
  for (const [x, reviewerId] of Object.entries(REVIEWER_IDS)) tokens[x] = (await reviewers.add({ reviewerId, actor: SUITE })).token;
  await makeWorld();
}

// ---- the world: operators, agents, purchases, disputes ----------------------------------------------------------------------

const signed = (fields) => signedRequest({ origin, runId: RUN_ID, nowMs: Date.now(), nonce: nonceFor(RUN_ID, nonceN++, 'it'), method: 'POST', ...fields });
/** Sends one signed request and stops unless it is answered `verified` with exactly this code. */
async function verified(req, code) {
  goOn();
  const r = await send(req);
  need(r.status === 200 && r.json?.verdict === 'verified' && r.json.codes?.length === 1 && r.json.codes[0] === code, `expected ${code}, got HTTP ${r.status} ${r.json?.verdict} ${JSON.stringify(r.json?.codes ?? r.error ?? null)}`);
  return r.json;
}
async function register(name, i) {
  const root = deriveKeyPair(RUN_ID, `it:root:${name}`);
  const operatorId = operatorIdFor(root.keyid);
  operatorIds.push(operatorId);
  operators[name] = { operatorId, root, agents: {} };
  goOn();
  const applied = await send(signed({ path: '/api/kya/agent/operators/apply', body: { ...APPLICATIONS.clean[i], rootKey: root.publicJwk }, operatorId, signer: root }));
  need(applied.status === 200 && applied.json?.codes?.includes('operator_pending'), `operator ${name}: HTTP ${applied.status} ${JSON.stringify(applied.json?.codes ?? applied.error ?? null)}`);
  const { activated } = await createHttpAnalyst({ origin, adminToken: ADMIN, reviewerTokens: [tokens.a, tokens.b] }).review(operatorId);
  need(activated, `operator ${name} was not activated`);
}
/** A new agent with its own key, account holder and mandate. */
async function addAgent(name, agentName, ordinal) {
  const { operatorId, root, agents } = operators[name];
  const asRoot = { operatorId, signer: root };
  const { ref: agentId } = await verified(signed({ ...asRoot, path: `/api/kya/agent/operators/${operatorId}/agents`, body: { agentRef: agentRefFor(RUN_ID, ordinal), purpose: 'shopping', categories: ['books'] } }), 'agent_registered');
  const key = deriveKeyPair(RUN_ID, `it:agent:${ordinal}`);
  const holder = deriveKeyPair(RUN_ID, `it:holder:${ordinal}`);
  await verified(signed({ ...asRoot, path: `/api/kya/agent/operators/${operatorId}/agents/${agentId}/keys`, body: { publicKey: key.publicJwk, validTo: iso(Date.now() + 3600000) } }), 'key_registered');
  const principal = { ordinal, principalId: principalIdFor(RUN_ID, ordinal) };
  const { credentialId } = await built.services.principals.enroll({ principalId: principal.principalId, publicJwk: holder.publicJwk, runId: RUN_ID, simulated: true });
  const nowMs = Date.now();
  const mandate = { v: 1, credentialId, agentId, currency: 'USD', perPurchaseCapCents: CAP_CENTS, cumulativeCapCents: 100000, categories: ['books'], issuedAt: iso(nowMs), expiresAt: iso(nowMs + 86400000), nonce: nonceFor(RUN_ID, nonceN++, 'mandate') };
  const asAgent = { operatorId, signer: key };
  const { ref: mandateId } = await verified(signed({ ...asAgent, path: '/api/kya/agent/mandates', body: { mandate, principalSignature: signMandate(mandate, holder) } }), 'mandate_created');
  agents[agentName] = { principal, key, sign: (checkout, n, extra = {}) => signed({ ...asAgent, path: '/api/kya/agent/checkout', body: { mandateId, checkoutRef: checkoutRefFor(RUN_ID, n), ...checkout }, ...extra }) };
}
/** The issuer's answer, always approved: only a paid purchase can be disputed. */
const approve = ({ principalId, checkoutId, n }) => publish(PAYMENTS_ISSUER_TOPIC, principalId, { ...issuerEventFor({ runId: RUN_ID, principalId, checkoutId, n, nowMs: Date.now() }), decision: 'approved', responseCode: '00' });

async function buy(name, i) {
  const { op, agent = 'first', amountCents } = BOUGHT[name];
  const { principal, sign } = operators[op].agents[agent];
  const n = EXTRA + i;
  const checkout = { amountCents, currency: 'USD', counterparty: counterpartyFor(0), category: 'books' };
  goOn();
  const r = await send(sign(checkout, n));
  const code = amountCents > CAP_CENTS ? 'over_per_purchase_cap' : 'reservation_ok';
  need(r.json?.requestId && r.json.codes?.includes(code), `purchase ${name}: expected ${code}, got HTTP ${r.status} ${JSON.stringify(r.json?.codes ?? r.error ?? null)}`);
  const event = paymentEventFor({ runId: RUN_ID, principal, checkout, n, nowMs: Date.now() });
  const { status, checkoutId } = await handOffCheckout({ stores: built.services.stores, publish, requestId: r.json.requestId, event });
  need(status === 'submitted', `purchase ${name} was not handed to Payments: ${status}`);
  bought[name] = { name, requestId: r.json.requestId, checkoutId, principalId: principal.principalId, network: NETWORK_OF_BIN[event.card.bin], amountCents, n };
  await approve(bought[name]);
}
/** An ordinary purchase of the same run: no agent, no reference. */
async function buyWithoutAgent() {
  const n = EXTRA + 500;
  const checkoutId = `CHK-PLAIN-${toUpperLetters(tag)}`;
  const principal = { ordinal: n, principalId: principalIdFor(RUN_ID, n) };
  const event = paymentEventFor({ runId: RUN_ID, principal, checkout: { counterparty: counterpartyFor(0), amountCents: PLAIN_CENTS, currency: 'USD', category: 'books' }, n, nowMs: Date.now() });
  await publish(PAYMENTS_CHECKOUT_TOPIC, principal.principalId, { ...event, checkoutId });
  plain = { name: 'plain', checkoutId, principalId: principal.principalId, network: NETWORK_OF_BIN[event.card.bin], amountCents: PLAIN_CENTS, n };
  await approve(plain);
}
async function dispute(c, dayMs) {
  const ids = disputeIdsFor(RUN_ID, disputeN++);
  const event = disputeEventFor({ runId: RUN_ID, dispute: { ...ids, checkoutId: c.checkoutId, network: c.network, reasonCode: REASON_CODES[c.network].fraud, amountCents: c.amountCents, responseDays: RESPONSE_DAYS.fraud }, openedMs: Date.now(), dayMs });
  await publish(DISPUTES_TOPIC, c.principalId, event);
}
async function makeWorld() {
  for (const [i, name] of ['A', 'M', 'B', 'C', 'D'].entries()) { await register(name, i); await addAgent(name, 'first', EXTRA + 100 + i); }
  await addAgent('A', 'second', EXTRA + 110);
  await addAgent('D', 'second', EXTRA + 111);
  await Promise.all(Object.keys(BOUGHT).map(buy));
  await buyWithoutAgent();
  const expected = Object.keys(BOUGHT).length + 1;
  const paid = async () => { goOn(); const rows = await rowsOf('pay_checkouts'); return rows.length === expected && rows.every(r => r.eventId && r.issuer); };
  need(await until(paid, 120000, 1000), `Payments did not store ${expected} checkouts with their issuer decision in 120 s: ${JSON.stringify(ingestion.status())}`);
  const all = [...Object.values(bought), plain];
  for (const c of all) await dispute(c, BOUGHT[c.name]?.dayMs ?? DAY_MS);
  const opened = async () => { goOn(); const rows = await rowsOf('pay_disputes'); return rows.length === expected && rows.every(d => d.state !== 'received' && d.followUpsDone); };
  need(await until(opened, 120000, 1000), `Payments did not open ${expected} disputes in 120 s: ${JSON.stringify(disputes.service.status())}`);
  const byCheckout = new Map((await rowsOf('pay_disputes')).map(d => [d.checkoutId, d.disputeId]));
  for (const c of all) { c.disputeId = byCheckout.get(c.checkoutId); c.liabilityId = liabilityIdFor(c.disputeId); }
  await main.sweep();
  const cases = await rowsOf('kya_liability');
  need(cases.length === Object.keys(BOUGHT).length, `expected ${Object.keys(BOUGHT).length} liability cases, found ${cases.length}: ${JSON.stringify(main.status())}`);
  say(`world: ${operatorIds.length} operators, ${Object.keys(BOUGHT).length} agent purchases and one ordinary one, ${expected} disputes, ${cases.length} liability cases`);
}

/** The platform gives a dispute up: its loss is booked at once. */
async function lose(c) {
  expect(await onDispute(c, 'accept', 'a', { reasonCode: 'confirmed_fraud' })).toMatchObject({ status: 200, data: { state: 'accepted' } });
  expect(await until(async () => { const d = await main.disputes.get(c.disputeId); return d?.settled === true && d.loss?.posted === true; }, 15000)).toBe(true);
}
/** Lost, and confirmed for the operator by reviewer a. */
async function readyToRecover(c) {
  await lose(c);
  expect(await confirm(c, 'a')).toMatchObject({ status: 200, data: { status: 'confirmed', pendingSecondReview: false } });
}
/** The operator reports a key of its agent stolen. */
async function reportStolen(name, agentName) {
  const { operatorId, root, agents } = operators[name];
  await verified(signed({ path: `/api/kya/agent/operators/${operatorId}/keys/${keyRefFor(agents[agentName].key.keyid)}/revoke`, body: { reasonCode: 'key_compromised' }, operatorId, signer: root }), 'key_revoked_now');
}
const reviewerC = () => reviewers.resolve(tokens.c);
/** The balance is given only when `parties` instances have asked for it, so that each decides on the same one. */
function meetingPoint(parties) {
  let asked = 0; let open; const all = new Promise((r) => { open = r; });
  return () => {
    const reserve = new ReserveLedger({ getDb: getDbOps, hasher });
    const balanceCents = reserve.balanceCents.bind(reserve);
    reserve.balanceCents = async (id) => { const cents = await balanceCents(id); if (++asked === parties) open(); await Promise.race([all, sleep(10000)]); return cents; };
    return reserve;
  };
}

beforeAll(() => { setup = setUp(); return setup; }, 540000);

// ---- clean-up -------------------------------------------------------------------------------------------------------------

async function stopConsumers() {
  await monitor?.stop();
  await ingestion?.stop();
  await disputeIngestion?.stop();
  await disputes?.service.stop();
  await main?.stop();
  for (const service of instances) await service.stop();   // none of them starts a posting after this
}
async function removeStrays() { while (strayEntries.length) { await db().delete('financial_ledger', 'entry_id', strayEntries[0]); strayEntries.shift(); } }
async function removeReviewers() {
  for (const id of Object.values(REVIEWER_IDS)) await db().delete('safety_reviewers', 'reviewer_id', id);
  for (const id of Object.values(REVIEWER_IDS)) need(!await db().getById('safety_reviewers', 'reviewer_id', id), 'a reviewer of this suite survived its delete');
}
/** What reached a reserve after its operator was deleted: the cleanup finds postings by the operators and refuses when the run has others; this
 *  finds them by the hash of their ids. */
async function removeLateReserve() {
  const rows = await ownReserveRows();
  const foreign = rows.filter(r => r.metadata?.source !== LEDGER_SOURCE || r.metadata.simulated !== true || r.metadata.keyId !== hasher.keyId);
  need(foreign.length === 0, `${foreign.length} row(s) on the reserves of this suite are not its own; none was deleted`);
  for (const { entryId } of rows) await db().delete('financial_ledger', 'entry_id', entryId);
  return rows.length;
}
/** Everything somebody needs who finishes a cleanup by hand; ids in full. */
async function sayWhatIsLeft() {
  const ids = (await ownReserveRows()).map(r => `'${r.entryId}'`);
  say(`the cleanup did not finish. By hand:\n  ${BY_HAND.join('\n  ')}${ids.length ? `\n  and, if these ${ids.length} reserve postings are still there afterwards, or the first command answers reserve_key_mismatch, delete them and run it again:\n  DELETE FROM financial_ledger WHERE entry_id IN (${ids.join(', ')});` : ''}`);
}
const leftOver = async () => ({ kya: await countKya({ getDb: getDbOps, runId: RUN_ID }), payments: await countPayments({ getDb: getDbOps, runId: RUN_ID }), reserve: { rows: (await ownReserveRows()).length } });
const isGone = (left) => Object.values(left).every(allZero);
/** Deletes the run in both domains and proves that it stays deleted: a write that outlived its request may still land on a slow
 *  database, then the run is deleted again, a few times, before this fails. A failure in one domain does not spare the other. */
async function removeRun() {
  await closeServers();
  await stopConsumers();
  const deleted = {};
  await removeStrays();
  for (let round = 1; ; round++) {
    await sleep(PAUSE.settleMs);
    let stuck = null; let failed = null;
    for (const clean of [(o) => cleanupPayments(o), (o) => cleanupKya({ ...o, hasher, graph: null })]) {   // Payments first: its postings are found by its disputes. No node was written
      try {
        for (const [t, n] of Object.entries(await clean({ getDb: getDbOps, runId: RUN_ID }))) deleted[t] = (deleted[t] ?? 0) + n;
      } catch (err) { if (['cleanup_stuck', 'reserve_key_mismatch'].includes(err?.code)) stuck = err; else failed ??= err; }   // the second: a posting arrived after its operator was deleted; removeLateReserve takes it
    }
    if (failed) throw failed;
    const late = await removeLateReserve();
    if (late) deleted.financial_ledger = (deleted.financial_ledger ?? 0) + late;
    await sleep(PAUSE.settleMs);
    const left = await leftOver();
    if (isGone(left)) return deleted;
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
  const attempt = async (what, work) => { try { await work(); } catch (err) { failures.push(`${what}: ${codeOf(err)}`); console.warn(`[kya-4] ${what} failed: ${codeOf(err)}`); } };
  await Promise.race([Promise.resolve(setup).catch(() => {}), sleep(90000)]);   // a beforeAll that timed out still runs: it stops at its next step
  await attempt('server close', closeServers);
  await attempt('consumer stop', stopConsumers);
  if (writing && !cleaned) {
    await attempt(`cleanup of ${RUN_ID}`, async () => { say(`cleanup after a failure: deleted ${JSON.stringify(await removeRun())}`); });
    await attempt('removal of the reviewers', removeReviewers);
    await attempt('comparison with the start state', assertAsAtStart);
  }
  await attempt(`Kafka groups ${GROUP}, ${PAYMENTS_GROUP}, ${DISPUTES_GROUP}`, deleteOwnGroups);
  if (writing) {
    const failed = failures.length;
    await attempt('last look for late rows', async () => {
      await sleep(PAUSE.lateMs);
      if (isGone(await leftOver())) return;
      say(`rows written after the cleanup: deleted ${JSON.stringify(await removeRun())}`);
      await assertAsAtStart();
    });
    if (failures.length > failed || failures.some(f => f.startsWith('cleanup of') || f.startsWith('removal of'))) await attempt('list of what is left', sayWhatIsLeft);
    say(`NEXT: after the gateway has restarted (PAYMENTS_DISPUTE_DRAFTER not true) and settled, run npm run kya:simulate -- --cleanup ${RUN_ID} and then npm run payments:simulate -- --cleanup ${RUN_ID} (its Payments consumers read this run's events again)`);
  }
  await attempt('Kafka disconnect', async () => { await streaming?.producer?.disconnect(); await streaming?.admin?.disconnect(); });
  await attempt('Redis close', closeRedis);
  if (failures.length) throw new Error(`${SUITE}: ${failures.join('; ')}`);
}, 420000);

// ---- cases ----------------------------------------------------------------------------------------------------------------

describe('KYA K4 on the production stack', () => {
  it('1. an agent purchase within its mandate: verified, paid, disputed, answered with F14 to F21; no fault found, so nobody is proposed (U34)', async () => {
    const c = bought.inside;
    expect(await built.services.stores.verifications.listByRun(RUN_ID).then(rows => rows.find(v => v.requestId === c.requestId))).toMatchObject({ result: 'verified', decision: 'submit', checkoutId: c.checkoutId });
    const d = await disputes.service.disputes.get(c.disputeId);
    expect(d).toMatchObject({ state: 'evidence_due', agentPurchase: true, amountCents: c.amountCents, runId: RUN_ID, simulated: true });
    const [ev] = (await rowsOf('pay_dispute_evidence')).filter(e => e.disputeId === c.disputeId);
    expect(ev.facts.filter(f => AGENT_FACT_IDS.includes(f.id)).map(f => [f.id, f.available])).toEqual(AGENT_FACT_IDS.map(id => [id, true]));
    expect(ev.draft.status).toBe('skipped');   // no drafter: no model was asked
    const row = await caseOf(c);
    expect(row).toMatchObject({ status: 'proposed', proposal: { party: null, rule: 'authorised_purchase' }, operatorId: operators.A.operatorId });
    // the finding rests on two signatures: the agent's is checked when it asks, the principal's again with every reading of the evidence
    const forged = await send(operators.A.agents.first.sign({ amountCents: 100, currency: 'USD', counterparty: counterpartyFor(0), category: 'books' }, EXTRA + 600, { variant: 'forged_signature' }));
    expect(forged).toMatchObject({ status: 401, json: { verdict: 'invalid', codes: ['signature_invalid'] } });
    const { stores, hasher: keyed, verificationOf } = main.evidence;
    const resigned = { get: async (id) => { const m = await stores.mandates.get(id); return { ...m, principalSignature: Buffer.alloc(64, 7).toString('base64url') }; } };
    const view = await main.disputes.get(c.disputeId);
    expect((await main.evidence.forLiability(view)).facts.mandateSignature).toBe('valid');
    expect((await new AgentEvidence({ stores: { ...stores, mandates: resigned }, hasher: keyed, verificationOf }).forLiability(view)).facts.mandateSignature).toBe('invalid');
    const read = await call('GET', `/api/kya/liability/${c.liabilityId}`);
    expect(read).toMatchObject({ status: 200, data: { evidence: 'same' } });
  });

  it('2. every purchase above its mandate is proposed to its operator, and to nobody else', async () => {
    const outside = Object.values(bought).filter(c => c.amountCents > CAP_CENTS);
    expect(outside).toHaveLength(22);
    for (const c of outside) expect(await caseOf(c), c.name).toMatchObject({ proposal: { party: 'operator', rule: 'outside_mandate' }, operatorId: operators[BOUGHT[c.name].op].operatorId });
  });

  it('3. JSONB gives keys back in its own order, and a sweep still sees the same evidence; one dispute can have one case only', async () => {
    const c = bought.inside;
    const stored = rowData(await db().getById('kya_liability', 'liability_id', c.liabilityId));
    expect(Object.keys(stored)[0]).not.toBe('liabilityId');   // written first: the database did not keep the order
    const was = { rows: digest(await rowsOf('kya_liability')), refreshed: main.status().refreshed, failed: main.status().sweepFailed };
    await main.sweep();
    expect({ rows: digest(await rowsOf('kya_liability')), refreshed: main.status().refreshed, failed: main.status().sweepFailed }).toEqual(was);
    const second = { ...stored, liabilityId: liabilityIdFor(`${c.disputeId}:it`) };
    await expect(db().insert('kya_liability', 'liability_id', second.liabilityId, second)).rejects.toMatchObject({ code: '23505' });   // the unique index of migration 033
  });

  it('4. the account holder, whom no rule suggests, is confirmed by two different reviewers only (U32, U34), and nothing can be recovered from them', async () => {
    const c = bought.inside;
    const seen = await versionOf(c);
    expect(await confirm(c, 'a', 'principal', 'override_documented')).toMatchObject({ status: 200, data: { status: 'proposed', pendingSecondReview: true, version: seen + 1 } });
    // b looked at the case before a approved: that screen said that one more approval confirms nothing
    expect(await act(c, 'confirm', 'b', { version: seen, party: 'principal', reasonCode: 'override_documented' })).toEqual(refusal(409, 'version_conflict'));
    expect(await caseOf(c)).toMatchObject({ status: 'proposed', version: seen + 1, pendingApproval: { reviewerId: REVIEWER_IDS.a } });
    expect(await confirm(c, 'a', 'principal', 'override_documented')).toEqual(refusal(409, 'second_reviewer_required'));
    expect(await confirm(c, 'b', 'principal', 'override_documented')).toMatchObject({ status: 200, data: { status: 'confirmed', pendingSecondReview: false } });
    expect((await caseOf(c)).confirmed).toMatchObject({ party: 'principal', override: true, firstReviewerId: REVIEWER_IDS.a, reviewerId: REVIEWER_IDS.b });
    expect(await recover(c, 'c')).toEqual(refusal(409, 'not_recoverable'));
    expect(await legsOf(c)).toEqual([]);
  });

  it('5. without migration 033 the cases answer 503 and Payments still gets its agent evidence (nothing is altered: one read is made to fail)', async () => {
    const without033 = () => new Proxy(db(), { get: (t, k) => (k === 'getById' ? async (table, ...rest) => { if (table === 'kya_liability') throw Object.assign(new Error('relation "kya_liability" does not exist'), { code: '42P01' }); return t.getById(table, ...rest); } : t[k]) });
    const { liability, status } = await startLiability({ getDb: without033, services: built.services, disputeReader: createAgentDisputeReader({ getDb: getDbOps }) });
    expect(status).toEqual({ enabled: false, reason: 'migration_033_missing' });
    const off = { ...runtime, liability, liabilityStatus: status };
    const at = await serve(() => off);
    for (const [method, path, who, body] of [['GET', '/api/kya/liability', null, undefined], ['GET', `/api/kya/liability/${bought.inside.liabilityId}`, null, undefined], ['POST', `/api/kya/liability/${bought.missed.liabilityId}/recover`, 'c', { version: 1 }]]) {
      expect(await call(method, path, { at, who, body }), `${method} ${path}`).toMatchObject({ status: 503, error: 'migration_033_missing' });
    }
    const { requestId, checkoutId } = bought.inside;
    const { purchase } = await main.disputes.get(bought.inside.disputeId);
    const input = { requestRef: requestId, checkoutId, purchase };
    expect(await createAgentEvidencePort({ getRuntime: () => off })(input)).toEqual(await createAgentEvidencePort({ getRuntime: () => runtime })(input));
  });

  it('6. a loss is recovered once by twenty calls at the same moment, given back, and taken again: six rows, exact cents', async () => {
    const c = bought.missed;
    const due = Date.parse((await disputes.service.disputes.get(c.disputeId)).dueAt);
    await sleep(Math.max(0, due - Date.now()) + 50);
    await disputes.service.sweep();
    expect(await disputes.service.disputes.get(c.disputeId)).toMatchObject({ state: 'lost', outcome: { decidedBy: 'deadline_missed' }, followUpsDone: true });
    expect(await confirm(c, 'a')).toMatchObject({ status: 200, data: { status: 'confirmed' } });
    expect((await rowsOf('risk_events')).filter(e => e.metadata?.liabilityId === c.liabilityId)).toMatchObject([{ domain: 'kya', eventType: 'LIABILITY_ASSIGNED', metadata: { party: 'operator' } }]);
    expect(await recover(c, 'a')).toEqual(refusal(409, 'second_reviewer_required'));
    expect(await recover(c, 'c')).toEqual(refusal(422, 'reserve_insufficient'));   // nothing was paid in
    expect(await caseOf(c)).toMatchObject({ status: 'confirmed', recovery: null });
    const paidIn = 10007;
    expect(await deposit('M', paidIn, 'm')).toMatchObject({ status: 200, data: { status: 'posted', balanceCents: paidIn } });
    expect(await deposit('M', paidIn, 'm', 'b')).toMatchObject({ status: 200, data: { status: 'exists', balanceCents: paidIn } });   // the same reference pays in once

    const version = await versionOf(c);
    const answers = await Promise.all(Array.from({ length: 20 }, () => act(c, 'recover', 'c', { version })));
    expect(answers.map(a => a.status)).toEqual(Array(20).fill(200));
    expect(answers.map(a => a.data.status).sort()).toEqual([...Array(19).fill('exists'), 'recovered']);
    await expectOnePair(c);
    expect(await balanceOf('M')).toBe(paidIn - c.amountCents);

    expect(await act(c, 'reverse', 'c', { version, reasonCode: 'assigned_in_error' })).toEqual(refusal(409, 'second_reviewer_required'));   // who took it does not give it back
    expect(await act(c, 'reverse', 'b', { version, reasonCode: 'assigned_in_error' })).toMatchObject({ status: 200, data: { status: 'reversed' } });
    expect(centsByAccount(await legsOf(c))).toEqual({});
    expect(await balanceOf('M')).toBe(paidIn);
    expect(await act(c, 'reopen', 'b', { version: await versionOf(c), reasonCode: 'recovery_reversed' })).toMatchObject({ status: 200, data: { status: 'proposed' } });
    expect(await confirm(c, 'a')).toMatchObject({ status: 200, data: { pendingSecondReview: true } });   // a reopened case needs two
    expect(await confirm(c, 'b')).toMatchObject({ status: 200, data: { status: 'confirmed' } });
    expect(await recover(c, 'c')).toMatchObject({ status: 200, data: { status: 'recovered', amountCents: c.amountCents } });
    const rows = await legsOf(c);
    expect(rows).toHaveLength(6);
    expect(pairProblems(rows)).toEqual([]);
    expect(centsByAccount(rows)).toEqual({ FRAUD_LOSS: c.amountCents, OPERATOR_RESERVE: -c.amountCents });
    expect(await balanceOf('M')).toBe(paidIn - c.amountCents);
    say(`recovery: 20 calls at once gave one pair; after a reversal and a second recovery 6 rows, reserve ${paidIn} - ${c.amountCents} = ${paidIn - c.amountCents} cents`);
  });

  it('7. another party than the proposed one needs two reviewers, and the money a third (U28)', async () => {
    const c = bought.overridden;
    expect((await caseOf(c)).proposal).toMatchObject({ party: null, rule: 'authorised_purchase' });
    expect(await confirm(c, 'a', 'operator')).toEqual(refusal(400, 'override_reason_required'));
    expect(await confirm(c, 'a', 'operator', 'override_documented')).toMatchObject({ status: 200, data: { pendingSecondReview: true } });
    expect(await confirm(c, 'b', 'operator', 'override_documented')).toMatchObject({ status: 200, data: { status: 'confirmed' } });
    expect(await recover(c, 'c')).toEqual(refusal(409, 'no_settled_loss'));   // the dispute is still open
    await lose(c);
    expect(await deposit('A', c.amountCents, 'a')).toMatchObject({ status: 200, data: { status: 'posted' } });
    for (const who of ['a', 'b']) expect(await recover(c, who), who).toEqual(refusal(409, 'second_reviewer_required'));
    expect(await legsOf(c)).toEqual([]);
    expect(await recover(c, 'c')).toMatchObject({ status: 200, data: { status: 'recovered', amountCents: c.amountCents } });
    await expectOnePair(c);
  });

  it('7b. no money moves on evidence that changed after the confirmation', async () => {
    const c = bought.changed;
    await readyToRecover(c);
    await reportStolen('D', 'second');
    expect(await recover(c, 'c')).toEqual(refusal(409, 'inputs_changed'));
    expect(await caseOf(c)).toMatchObject({ status: 'confirmed', recovery: null, attentionCodes: ['inputs_changed'] });
    expect(await legsOf(c)).toEqual([]);
  });

  it('8. ten recoveries at once on a reserve that holds three: exactly three, seven `reserve_insufficient`, never below zero', async () => {
    const cases = CROWD.map(k => bought[k]);
    for (const c of cases) await readyToRecover(c);
    const { amountCents } = cases[0];
    expect(await deposit('B', 3 * amountCents, 'b')).toMatchObject({ status: 200, data: { status: 'posted' } });
    const versions = await Promise.all(cases.map(versionOf));
    let watching = true; const seen = [];
    const watch = (async () => { while (watching) { seen.push(await balanceOf('B')); await sleep(5); } })();
    const answers = await Promise.all(cases.map((c, i) => act(c, 'recover', 'c', { version: versions[i] })));
    watching = false; await watch;
    expect(answers.filter(a => a.status === 200 && a.data.status === 'recovered')).toHaveLength(3);
    expect(answers.filter(a => a.status === 422 && a.error === 'reserve_insufficient')).toHaveLength(7);
    expect(Math.min(...seen)).toBeGreaterThanOrEqual(0);
    expect(await balanceOf('B')).toBe(0);
    for (const [i, c] of cases.entries()) if (answers[i].status === 200) await expectOnePair(c); else expect(await legsOf(c)).toEqual([]);
  });

  it('9. a failure before the ledger, after the first leg, after the pair and after the row: one pair each after the same click', async () => {
    const { beforeLedger, afterFirstLeg, afterPair, afterRow, adopted } = bought;
    const cases = [beforeLedger, afterFirstLeg, afterPair, afterRow, adopted];
    for (const c of cases) await readyToRecover(c);
    const total = cases.reduce((n, c) => n + c.amountCents, 0);
    const was = await balanceOf('C');
    expect(await deposit('C', total, 'faults')).toMatchObject({ status: 200, data: { status: 'posted' } });
    const reviewer = await reviewerC();
    const write = (...args) => getLedger().recordWithId(...args);
    const failing = (recordWithId) => another({ ledger: { recordWithId } });
    const store = Object.create(main.store, { update: { value: async (row) => { const saved = await main.store.update(row); if (row.status === 'recovered') throw new Error('injected'); return saved; } } });
    const fail = async (c, service) => expect(service.recover({ liabilityId: c.liabilityId, version: await versionOf(c), reviewer }), c.name).rejects.toThrow('injected');

    await fail(beforeLedger, failing(async () => { throw new Error('injected'); }));
    expect(await legsOf(beforeLedger)).toEqual([]);
    await fail(afterFirstLeg, failing(async (input, at) => { await write(input, at); await db().delete('financial_ledger', 'entry_id', `${at.entryId}-C`); throw new Error('injected'); }));   // the debit is written first
    expect(await legsOf(afterFirstLeg)).toHaveLength(1);
    await main.sweep();
    expect(await caseOf(beforeLedger)).toMatchObject({ status: 'confirmed', attentionCodes: [], recovery: { status: 'pending' } });
    expect(await caseOf(afterFirstLeg)).toMatchObject({ status: 'confirmed', attentionCodes: ['recovery_half_posted'], recovery: { status: 'pending' } });
    expect(await act(afterFirstLeg, 'reopen', 'b', { version: await versionOf(afterFirstLeg), reasonCode: 'new_evidence' })).toEqual(refusal(409, 'recovery_in_progress'));
    await fail(afterPair, failing(async (...args) => { await write(...args); throw new Error('injected'); }));
    await fail(afterRow, another({ store }));
    expect((await caseOf(afterRow)).status).toBe('recovered');
    for (const [c, status] of [[beforeLedger, 'recovered'], [afterFirstLeg, 'recovered'], [afterPair, 'recovered'], [afterRow, 'exists']]) {
      expect(await recover(c, 'c'), c.name).toMatchObject({ status: 200, data: { status, amountCents: c.amountCents } });
      await expectOnePair(c);
      expect(await caseOf(c), c.name).toMatchObject({ status: 'recovered', attentionCodes: [], recovery: { seq: 1, status: 'posted' } });
    }
    await fail(adopted, failing(async (...args) => { await write(...args); throw new Error('injected'); }));
    await main.sweep();   // nobody clicks again: the sweep finishes the row of a pair that landed
    expect(await caseOf(adopted)).toMatchObject({ status: 'recovered', recovery: { status: 'posted', completedBy: 'system' } });
    await expectOnePair(adopted);
    expect(await balanceOf('C')).toBe(was);
  });

  it('10. two instances with locks of their own recover one case at the same moment: one pair', async () => {
    const c = bought.twins;
    await readyToRecover(c);
    const was = await balanceOf('C');
    expect(await deposit('C', c.amountCents, 'twins')).toMatchObject({ status: 200, data: { status: 'posted' } });
    const reviewer = await reviewerC(); const version = await versionOf(c);
    const meet = meetingPoint(2);
    const answers = await Promise.all([another({ reserve: meet() }), another({ reserve: meet() })].map(s => s.recover({ liabilityId: c.liabilityId, version, reviewer })));
    expect(answers.map(a => a.amountCents)).toEqual([c.amountCents, c.amountCents]);
    await expectOnePair(c);
    expect(await caseOf(c)).toMatchObject({ status: 'recovered', recovery: { seq: 1, status: 'posted' } });
    expect(await balanceOf('C')).toBe(was);
  });

  it('11. a restart in the middle of two recoveries: the new process leaves both alone (U8, U30), one with its pair already in the ledger; the same click finishes them', async () => {
    const { restarted, landed } = bought;
    const cases = [restarted, landed];
    for (const c of cases) await readyToRecover(c);
    expect(await deposit('C', restarted.amountCents + landed.amountCents, 'restart')).toMatchObject({ status: 200, data: { status: 'posted' } });
    const reviewer = await reviewerC();
    const versions = new Map(await Promise.all(cases.map(async c => [c, await versionOf(c)])));
    const click = (service, c) => service.recover({ liabilityId: c.liabilityId, version: versions.get(c), reviewer });
    const dying = (write) => another({ ledger: { recordWithId: async (...args) => { await write(...args); throw new Error('injected'); } } });
    await expect(click(dying(async () => {}), restarted)).rejects.toThrow('injected');                                      // died before the ledger
    await expect(click(dying((...args) => getLedger().recordWithId(...args)), landed)).rejects.toThrow('injected');        // died after it
    await expectOnePair(landed);

    const { liability: { service: fresh } } = await startLiability({ getDb: getDbOps, services: built.services, disputeReader: createAgentDisputeReader({ getDb: getDbOps }) });
    instances.push(fresh);
    const was = digest(await rowsOf('kya_liability'));
    await fresh.sweep();
    expect(fresh.status()).toMatchObject({ sweeps: 1, sweepFailed: 0, adopted: 0 });
    for (const c of cases) expect(await caseOf(c), c.name).toMatchObject({ status: 'confirmed', recovery: { status: 'pending', entryIds: [] } });   // a sweep of its own run would finish `landed` (case 9)
    expect(digest(await rowsOf('kya_liability'))).toBe(was);
    expect(await legsOf(restarted)).toEqual([]);
    for (const c of cases) {
      expect(await click(fresh, c), c.name).toMatchObject({ status: 'recovered', amountCents: c.amountCents });
      await expectOnePair(c);
    }
  });

  it('12. two instances overdraw a reserve with two different recoveries (the known limit, U29): the sweep flags both cases, a deposit clears them', async () => {
    const cases = [bought.over1, bought.over2];
    for (const c of cases) await readyToRecover(c);
    const { amountCents } = cases[0];
    expect(await deposit('D', amountCents, 'd1')).toMatchObject({ status: 200, data: { status: 'posted' } });
    const reviewer = await reviewerC(); const meet = meetingPoint(2);
    const versions = await Promise.all(cases.map(versionOf));
    await Promise.all(cases.map((c, i) => another({ reserve: meet() }).recover({ liabilityId: c.liabilityId, version: versions[i], reviewer })));
    expect(await balanceOf('D')).toBe(-amountCents);
    await main.sweep();
    for (const c of cases) expect(await caseOf(c), c.name).toMatchObject({ status: 'recovered', attention: 'reserve_negative', attentionCodes: ['reserve_negative'] });
    expect(main.status().reserveNegative).toBeGreaterThanOrEqual(1);
    expect(await deposit('D', amountCents, 'd2')).toMatchObject({ status: 200, data: { status: 'posted', balanceCents: 0 } });
    await main.sweep();
    for (const c of cases) expect(await caseOf(c), c.name).toMatchObject({ status: 'recovered', attention: null, attentionCodes: [] });
  });

  it('13. a key reported stolen after the packet was approved: it cannot be submitted, is assembled again, and the proposal follows', async () => {
    const c = bought.revoked;
    const packetVersion = async () => (await rowsOf('pay_dispute_evidence')).find(e => e.disputeId === c.disputeId).packet.version;
    const version = await packetVersion();
    expect(await onDispute(c, 'packet/approve', 'a', { packetVersion: version })).toMatchObject({ status: 200 });
    await reportStolen('A', 'second');
    expect(await onDispute(c, 'submit', 'a', { packetVersion: version })).toMatchObject({ status: 409, error: 'agent_evidence_changed' });
    expect((await disputes.service.disputes.get(c.disputeId)).state).toBe('evidence_due');
    expect(await onDispute(c, 'evidence/reassemble', 'a', { packetVersion: version })).toMatchObject({ status: 200 });
    expect(await packetVersion()).toBeGreaterThan(version);
    const was = await caseOf(c);
    expect(was.proposal).toMatchObject({ party: null, rule: 'authorised_purchase' });
    await main.sweep();
    expect(await caseOf(c)).toMatchObject({ status: 'proposed', version: was.version + 1, proposal: { party: 'operator', rule: 'key_compromised' } });
    expect(await act(c, 'confirm', 'b', { version: was.version, party: 'principal', reasonCode: 'override_documented' })).toEqual(refusal(409, 'version_conflict'));
  });

  it('14. the open ledger routes write nothing on a reserve, whatever they are told', async () => {
    expect(await deposit('A', 101, 'routes')).toMatchObject({ status: 200, data: { status: 'posted' } });   // a posting to be reversed
    const [reserveRow] = await ownReserveRows();
    const was = digest(await allLedgerRows());
    const { SAFETY_ADMIN_TOKEN: stored } = process.env;
    process.env.SAFETY_ADMIN_TOKEN = ADMIN;   // these routes read it with every request
    try {
      const entry = { sellerId: `it-${tag}`, amount: 1, reference: `it-${tag}` };
      const attempts = [
        ...['OPERATOR_RESERVE_DEPOSIT', 'OPERATOR_RECOVERY', 'OPERATOR_RECOVERY_REVERSAL'].map(type => ['record', { ...entry, type }]),
        ['record', { ...entry, type: 'REVERSAL', metadata: { debitAccount: 'OPERATOR_RESERVE', creditAccount: 'SETTLEMENT' } }],
        ['reverse', { entryId: reserveRow.ledgerEntryGroup, reason: 'it' }]
      ];
      for (const [route, body] of attempts) {
        const res = await fetch(`${origin}/api/financial-platform/ledger/${route}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-safety-admin-token': ADMIN }, body: JSON.stringify(body) });
        const text = await res.text();
        for (const [id] of text.matchAll(/LED-[A-Z0-9]+-[A-Z0-9]+-[DC]\b/g)) strayEntries.push(id);   // written after all: removed below, or with the run
        expect(res.status, `${route} ${body.type ?? ''}`).toBe(400);
        expect(text).toContain('managed_type');
      }
    } finally {
      if (stored === undefined) delete process.env.SAFETY_ADMIN_TOKEN; else process.env.SAFETY_ADMIN_TOKEN = stored;
      await removeStrays();
    }
    expect(digest(await allLedgerRows())).toBe(was);
  });

  it('15. a chargeback without an agent is what it was before K4: no agent fact, no mark, no liability case', async () => {
    const d = await disputes.service.disputes.get(plain.disputeId);
    expect(d).toMatchObject({ state: 'evidence_due', amountCents: PLAIN_CENTS });
    const [ev] = (await rowsOf('pay_dispute_evidence')).filter(e => e.disputeId === plain.disputeId);
    expect(ev.facts.length).toBeGreaterThan(0);
    expect(ev.facts.filter(f => AGENT_FACT_IDS.includes(f.id))).toEqual([]);
    const text = JSON.stringify([d, ev]);
    expect(text).not.toMatch(/agent|mandate|kya/i);
    expect(await onDispute(plain, 'evidence/reassemble', 'a', { packetVersion: ev.packet.version })).toMatchObject({ status: 409, error: 'not_an_agent_dispute' });
    expect(await onDispute(plain, 'accept', 'a', { reasonCode: 'confirmed_fraud' })).toMatchObject({ status: 200, data: { state: 'accepted' } });
    await main.sweep();
    expect(await call('GET', `/api/kya/liability/${plain.liabilityId}`)).toMatchObject({ status: 404 });
  });

  it('16. the ledger of the whole run: every posting a pair, every account the sum of what the disputes and cases say', async () => {
    const [rows, losses, cases, reserve] = await Promise.all([rowsOf('pay_disputes'), rowsOf('pay_losses'), rowsOf('kya_liability'), ownReserveRows()]);
    const keys = new Set([...rows.flatMap(d => Object.values(d.postings ?? {}).map(p => p?.postingKey)), ...losses.map(l => l.posting?.postingKey)].filter(Boolean));
    const own = [...reserve];
    for (const key of keys) own.push(...await ledgerRowsOf(db(), key));
    expect(pairProblems(own)).toEqual([]);
    const opened = rows.reduce((n, d) => n + d.amountCents, 0);
    const lost = losses.reduce((n, l) => n + l.amountCents, 0);
    const paidIn = deposits.reduce((a, b) => a + b, 0);
    const { taken, givenBack } = moneyOfCases(cases);
    expect(taken).toBeGreaterThan(0);
    expect(centsByAccount(own)).toEqual(sumTotals({ SETTLEMENT: opened - paidIn, SUSPENSE: lost - opened }, { FRAUD_LOSS: taken - givenBack - lost, OPERATOR_RESERVE: paidIn - taken + givenBack }));
    const added = sumTotals(centsByAccount(await allLedgerRows(), { loose: true }), Object.fromEntries(Object.entries(before.ledger).filter(([k]) => k !== 'rows').map(([k, n]) => [k, -n])));
    expect(added).toEqual(centsByAccount(own));   // nothing in the ledger changed that is not listed above
    say(`ledger of the run: ${own.length} rows, ${JSON.stringify(centsByAccount(own))} cents`);
  });

  it('17. cleanup: the wrong hash key is refused before anything is deleted; then no row, posting, reviewer or counter of the suite is left and everything else is as at the start', async () => {
    const was = { reserve: (await ownReserveRows()).length, kya: await countKya({ getDb: getDbOps, runId: RUN_ID }) };
    expect(was.reserve).toBeGreaterThan(0);   // the search finds them while they are there
    await expect(cleanupKya({ getDb: getDbOps, runId: RUN_ID, hasher: createKeyedHasher('ee'.repeat(32)), graph: null })).rejects.toMatchObject({ code: 'reserve_key_mismatch' });
    expect({ reserve: (await ownReserveRows()).length, kya: await countKya({ getDb: getDbOps, runId: RUN_ID }) }).toEqual(was);

    // no behaviour counter is built here, so none may exist; one is planted to prove that the search would find it
    const planted = COUNTER_KEYS.replaceAll('*', `it-${tag}`);
    const counters = async () => { const found = new Set(); let cursor = '0'; do { const [next, keys] = await getRedisClient().scan(cursor, 'MATCH', COUNTER_KEYS, 'COUNT', 1000); cursor = next; keys.forEach(k => found.add(k)); } while (cursor !== '0'); return [...found]; };
    await getRedisClient().set(planted, '1', 'PX', 60000);
    expect(await counters()).toEqual([planted]);
    await getRedisClient().del(planted);
    expect(await counters()).toEqual([]);

    const deleted = await removeRun();
    await removeReviewers();
    for (const t of ['kya_operators', 'kya_requests', 'kya_verifications', 'kya_mandates', 'kya_liability', 'pay_checkouts', 'pay_disputes', 'pay_dispute_evidence', 'pay_losses', 'financial_ledger', 'risk_events']) expect(deleted[t], t).toBeGreaterThan(0);
    for (const t of ALL_ROWS) expect(await rowsOf(t), t).toHaveLength(0);   // read directly, whatever the domain
    expect(await ownReserveRows()).toEqual([]);
    expect(await changedSinceStart()).toEqual([]);
    cleaned = true;
    say(`cleanup ${JSON.stringify(deleted)}; everything else as at the start; ${audits.length} audit entries captured, none stored`);
  }, 300000);
});
