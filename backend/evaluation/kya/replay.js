// backend/evaluation/kya/replay.js — offline replay of a KYA plan through the REAL ingress, admin and analyst routers over
// loopback HTTP (plan K1 R10, ruling 20): a fresh in-memory db, the memory nonce store, rate limits on an in-memory Redis, one virtual
// clock shared by the verifier, the services and the runner, a test-only hash key, a stub reviewer store (two evaluation
// reviewers) and a captured audit. Touches no Postgres, Redis, Kafka or network beyond 127.0.0.1. Evaluation only.
// With `k2: true` the verification, the hand-over to Payments and the settlement run in process too, and pages are scanned by the
// rules layer alone (no similarity service, no judge).
// With `payments: true` as well, the real PaymentsIngestion scores the handed-over checkouts on the same db, asks KYA about each and
// is observed (plan K3 ruling S5): the counters are in memory and every wait is long, so a busy machine changes no result.
// With `extend` (plan K4, ruling U7) a caller gets the running stack before the first step and again after the last one, while the
// server is still open; without it nothing here differs from what K3 measured with.
// With `jobs` the farm job and the reputation run as they do live, every 5 minutes of virtual time (plan K3 Task 7).
import express from 'express';
import { fakeQueryDb } from '../shared/memory-query-db.js';
import { loadIngressConfig } from '../../services/kya/boot.js';
import { createKyaIngressRouter, kyaRawBodyParsers } from '../../services/kya/ingress.js';
import { createKyaRouter } from '../../services/kya/api.js';
import { createKyaAnalystRouter } from '../../services/kya/analyst-api.js';
import { httpTransport } from '../../services/kya/simulator/agent-client.js';
import { createHttpAnalyst } from '../../services/kya/simulator/analyst-client.js';
import { requireSafetyAdmin, requireSafetyAdminRead } from '../../services/trust-safety/api/admin-auth.js';
import { MemoryNonceStore } from './memory-nonce-store.js';
import { MemoryRedis } from './memory-redis.js';
import { MemoryCounterStore } from '../shared/memory-counter-store.js';
import { createPaymentsIngestion } from '../../services/payments/ingestion.js';
import { buildKyaIntelligence } from '../../services/kya/behaviour/compose.js';
import { TICK_EVERY_MS as REPUTATION_EVERY_MS } from '../../services/kya/behaviour/reputation-service.js';
import { COUNTER_LIMITS } from '../../services/kya/behaviour/counters.js';
import { TICK_EVERY_MS } from '../../services/kya/farms/service.js';
import { createTrustResolver } from '../../services/kya/trust-resolver.js';
import { PAYMENTS_CHECKOUT_TOPIC, PAYMENTS_ISSUER_TOPIC } from '../../services/kya/constants.js';
import { buildKyaServices, buildKyaVerification } from '../../services/kya/services.js';
import { SCAN_POLICY_ID } from '../../services/kya/page-scan.js';
import { handOffCheckout } from '../../services/kya/checkout-handoff.js';
import { createHandOvers } from '../../services/kya/simulator/payment-event.js';
import { runPlan, storePages } from '../../services/kya/simulator/runner.js';
import { SafetyCascade } from '../../agents/core/safety/safety-cascade.js';
import { RulesLayer } from '../../agents/core/safety/layers/rules-layer.js';
import { normalizePolicy } from '../../agents/core/safety/policy-registry.js';
import { AGENT_SAFETY_POLICIES } from '../../agents/core/safety/policies/agent-safety-pack.js';

export const EVAL_SECRET = 'e7'.repeat(32);
/** Payments hashes with a key of its own, as in the live stack. */
const EVAL_PAYMENTS_SECRET = 'f3'.repeat(32);
const PATIENT_MS = 60000;
/** Tokens of the in-process stack only: no gateway knows them. */
export const EVAL_ADMIN_TOKEN = 'kya-eval-admin-token';
export const EVAL_REVIEWER_TOKENS = Object.freeze(['kya-eval-reviewer-token-a-0001', 'kya-eval-reviewer-token-b-0002']);
const REVIEWERS = new Map(EVAL_REVIEWER_TOKENS.map((t, i) => [t, { reviewerId: `kya-eval-${'ab'[i]}`, active: true }]));

/** The KYA routes as the gateway mounts them, in process on `clock`. `before`: middleware in front of the ingress (tests). */
export async function startOfflineGateway({ clock, secret = EVAL_SECRET, before = (_req, _res, next) => next() }) {
  const db = fakeQueryDb({ recordCalls: false });
  const audits = [];
  const redis = new MemoryRedis({ clock });   // rate limits only: the nonce store is its own
  const built = buildKyaServices({ getDb: () => db, secret, origin: 'http://127.0.0.1:0', config: loadIngressConfig(), getStreaming: () => null, getRedis: () => redis, isRedisAvailable: () => true, getAudit: () => ({ record: async (e) => { audits.push(e); } }), simRunTags: true, clock, nonceStore: new MemoryNonceStore({ clock }) });
  const runtime = { ...built, coreStatus: { enabled: true, reason: null }, ingressStatus: { enabled: true, reason: null } };
  const getRuntime = () => runtime;
  const app = express();
  app.use('/api/kya/agent', before, ...kyaRawBodyParsers());
  app.use(express.json({ limit: '100kb' }));
  app.use('/api/kya/agent', createKyaIngressRouter({ getRuntime, enabled: () => true }));
  app.use('/api/kya', createKyaAnalystRouter({ getRuntime, getReviewerStore: () => ({ resolve: async (t) => REVIEWERS.get(t) ?? null }), adminWrite: requireSafetyAdmin({ getToken: () => EVAL_ADMIN_TOKEN }) }));
  app.use('/api/kya', createKyaRouter({ getRuntime, adminRead: requireSafetyAdminRead({ getToken: () => EVAL_ADMIN_TOKEN }), now: clock }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });
  const origin = `http://127.0.0.1:${server.address().port}`;
  built.verifier.origin = origin;   // the target URI the ingress rebuilds must be the one the simulator signs
  const close = () => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
  return { origin, db, audits, built, runtime, close };
}

const OPEN_BREAKER = Object.freeze({ canExecute: () => true, recordSuccess() {}, recordFailure() {} });
/** The real cascade with the real rules layer and nothing else: without an installed similarity layer the scan's `similarity`
 *  is not tried, so it degrades nothing. The clock stands still: a busy machine cannot use up the scan's time. */
const rulesOnlyCascade = () => new SafetyCascade({ layers: [new RulesLayer()], breakerFor: () => OPEN_BREAKER, clock: () => 0 });

/** What follows a checkout (plan K2): verification, the hand-over and the issuer's decision, in this process. `quiet` resolves
 *  when nothing of it is in progress, so that the virtual clock never moves under a request that is still being worked on. */
function startK2({ plan, db, built, clock, hijackConfig, payments, intelligence }) {
  const { scanner, hijack, stores } = built.services;
  const cascade = rulesOnlyCascade();
  const policy = normalizePolicy(AGENT_SAFETY_POLICIES.find(p => p.policyId === SCAN_POLICY_ID));
  Object.assign(scanner, { getCascade: () => cascade, getPolicy: () => policy });
  if (hijackConfig) { scanner.config = hijackConfig; hijack.config = hijackConfig; }
  let k3 = null;
  const observers = [(rows) => k3?.reputation.onVerification(rows)];
  const { verification, settlement } = buildKyaVerification({ getDb: () => db, services: built.services, clock, observers });
  if (payments && intelligence) k3 = buildKyaIntelligence({ getDb: () => db, services: built.services, verification, clock, streamSettled: true, counterStore: new MemoryCounterStore(), counterLimits: { ...COUNTER_LIMITS, timeoutMs: PATIENT_MS }, observerOptions: { lateMs: PATIENT_MS } });
  const pay = payments ? startPayments({ db, clock, runtime: { services: { ...built.services, verification }, intelligence: k3 } }) : null;
  const open = new Set();
  const track = (work) => { const p = work().finally(() => open.delete(p)); open.add(p); return p; };
  const produce = (topic, _key, value) => track(async () => {
    if (topic === 'kya.requests' && value.route === 'checkout') await verification.ingest(value.requestId, { event: value });
    await pay?.ingest(topic, value);
    if (topic === PAYMENTS_ISSUER_TOPIC) await settlement.onIssuer(value);
  });
  built.publisher.getStreaming = () => ({ produce });
  // the hand-over's patience is real time; its events carry the virtual time
  const { onCheckout, handoffs } = createHandOvers({ plan, stores, publish: produce, clock, handOff: (o) => handOffCheckout({ ...o, clock: Date.now }), stepMs: 5, claims: new Map() });
  const turn = () => new Promise((resolve) => { setImmediate(resolve); });
  const quiet = async () => { await turn(); while (open.size) { await Promise.allSettled([...open]); await turn(); } };
  return { onCheckout: (c) => track(() => onCheckout(c)), handoffs, quiet, pay, k3 };
}

/** The consumer of Payments: one event after the other. `checkoutMs`: how long each checkout took. */
function startPayments({ db, clock, runtime }) {
  const trust = createTrustResolver({ getRuntime: () => runtime, observeWaitMs: PATIENT_MS, budgetMs: PATIENT_MS });
  const ingestion = createPaymentsIngestion({ getDb: () => db, secret: EVAL_PAYMENTS_SECRET, clock, log: () => {}, getAgentTrust: (q) => trust.resolve(q), agentTrustTimeoutMs: 2 * PATIENT_MS });
  const checkoutMs = []; const problems = [];
  let last = Promise.resolve();
  const ingest = (topic, value) => {
    if (topic !== PAYMENTS_CHECKOUT_TOPIC && topic !== PAYMENTS_ISSUER_TOPIC) return undefined;
    last = last.then(async () => {
      const startedAt = performance.now();
      const { status, reason } = await ingestion.ingest(topic, value);
      if (topic === PAYMENTS_CHECKOUT_TOPIC) checkoutMs.push(performance.now() - startedAt);
      if (status !== 'ingested') problems.push(reason ?? status);
    });
    return last;
  };
  return { ingest, checkoutMs, problems };
}

/** The K3 jobs of the gateway on the virtual clock: before it moves past a due time, the farm job (`farms`) and the reputation run then.
 *  -> { until(ms), count() } */
function startJobs({ k3, farms = true, onTick = null, anchorMs, setClock }) {
  if (TICK_EVERY_MS !== REPUTATION_EVERY_MS) throw Object.assign(new Error('job_intervals_differ'), { code: 'job_intervals_differ' });
  let ticks = 0;
  return {
    count: () => ticks,
    until: async (ms) => {
      for (let at = anchorMs + (ticks + 1) * TICK_EVERY_MS; at <= ms; at += TICK_EVERY_MS) {
        setClock(at);
        if (farms) await k3.farms.decide();
        await k3.reputation.tick();
        ticks++;
        await onTick?.({ atMs: at, intelligence: k3 });
      }
    }
  };
}

/** `k2: true` (a plan of planK2Run): also stores the pages and runs ingestion, hand-over and settlement, and adds the rows of the
 *  run to the result. `payments: true` (with k2) adds payCheckouts, payScores, behaviour (the kya_behaviour rows), payMs (the time
 *  of each checkout), payProblems (codes of events Payments did not take) and the K3 services as `intelligence`;
 *  `intelligence: false` runs Payments without an observer. `jobs` (with the observer): { farms, onTick, spanMs } runs the farm job, unless
 *  `farms` is false, and the reputation every 5 minutes until `spanMs` after the start, and adds their number as `jobTicks`. `hijackConfig`: the values to scan and assess with, in place of the active config.
 *  `extend` (with k2): async ({ getDb, services, clock, setClock, origin, principals, toTime }) -> { clockOf(clock), after({ outcomes, handoffs }) }, each optional: called before
 *  the first step; `clockOf` may wrap the clock of the run; `after` runs when everything is quiet, and its answer is added as `extended`. */
export async function replayKyaPlan(plan, { anchorMs, k2 = false, payments = false, intelligence = true, jobs = null, hijackConfig = null, extend = null }) {
  if (extend && !k2) throw Object.assign(new Error('extend_needs_k2'), { code: 'extend_needs_k2' });
  let virtual = anchorMs;
  const clock = () => virtual;
  const { origin, db, audits, built, close } = await startOfflineGateway({ clock });
  try {
    const analyst = createHttpAnalyst({ origin, adminToken: EVAL_ADMIN_TOKEN, reviewerTokens: EVAL_REVIEWER_TOKENS });
    const { stores, principals } = built.services;
    const after = k2 ? startK2({ plan, db, built, clock, hijackConfig, payments, intelligence }) : null;
    if (k2) await storePages({ plan, stores, nowMs: anchorMs });
    const setClock = (ms) => { if (ms > virtual) virtual = ms; };
    const running = jobs ? startJobs({ ...jobs, k3: after.k3, anchorMs, setClock }) : null;
    const until = async (ms) => { await after?.quiet(); await running?.until(ms); setClock(ms); };
    const toTime = (at) => anchorMs + at / plan.speed;
    const extension = extend ? await extend({ getDb: () => db, services: built.services, clock, setClock, origin, principals, toTime }) : null;
    const runClock = { now: clock, until };
    const outcomes = await runPlan({ plan, origin, send: httpTransport(origin), clock: extension?.clockOf?.(runClock) ?? runClock, toTime, analyst, principals, ...(after ? { onCheckout: after.onCheckout } : {}) });
    const result = { outcomes, audits, analyst: analyst.stats, verifierStatus: built.verifier.status(), stores };
    if (!k2) return result;
    if (running) await until(anchorMs + jobs.spanMs);
    await after.quiet();
    const extended = extension?.after ? { extended: await extension.after({ outcomes, handoffs: after.handoffs }) } : {};
    const [requests, verifications, mandates, pages] = await Promise.all(['requests', 'verifications', 'mandates', 'pages'].map(s => stores[s].listByRun(plan.runId)));
    const full = { ...result, requests, verifications, mandates, pages, handoffs: after.handoffs, ...extended };
    if (!payments) return full;
    const rowsOf = (table) => [...(db.tables.get(table)?.values() ?? [])].map(r => r.data).filter(r => r.runId === plan.runId);
    return { ...full, payCheckouts: rowsOf('pay_checkouts'), payScores: rowsOf('pay_scores'), behaviour: after.k3 ? await after.k3.stores.behaviour.listByRun(plan.runId) : [], payMs: after.pay.checkoutMs, payProblems: after.pay.problems, intelligence: after.k3, ...(running ? { jobTicks: running.count() } : {}) };
  } finally { await close(); }
}
