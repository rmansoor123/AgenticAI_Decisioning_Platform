// backend/evaluation/kya/replay.js — offline replay of a KYA plan through the REAL ingress, admin and analyst routers over
// loopback HTTP (plan K1 R10, ruling 20): a fresh in-memory db, the memory nonce store, rate limits on an in-memory Redis, one virtual
// clock shared by the verifier, the services and the runner, a test-only hash key, a stub reviewer store (two evaluation
// reviewers) and a captured audit. Touches no Postgres, Redis, Kafka or network beyond 127.0.0.1. Evaluation only.
// With `k2: true` the verification, the hand-over to Payments and the settlement run in process too, and pages are scanned by the
// rules layer alone (no similarity service, no judge).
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
function startK2({ plan, db, built, clock, hijackConfig }) {
  const { scanner, hijack, stores } = built.services;
  const cascade = rulesOnlyCascade();
  const policy = normalizePolicy(AGENT_SAFETY_POLICIES.find(p => p.policyId === SCAN_POLICY_ID));
  Object.assign(scanner, { getCascade: () => cascade, getPolicy: () => policy });
  if (hijackConfig) { scanner.config = hijackConfig; hijack.config = hijackConfig; }
  const { verification, settlement } = buildKyaVerification({ getDb: () => db, services: built.services, clock });
  const open = new Set();
  const track = (work) => { const p = work().finally(() => open.delete(p)); open.add(p); return p; };
  const produce = (topic, _key, value) => track(async () => {
    if (topic === 'kya.requests' && value.route === 'checkout') await verification.ingest(value.requestId, { event: value });
    if (topic === 'payments.issuer') await settlement.onIssuer(value);
  });
  built.publisher.getStreaming = () => ({ produce });
  // the hand-over's patience is real time; its events carry the virtual time
  const { onCheckout, handoffs } = createHandOvers({ plan, stores, publish: produce, clock, handOff: (o) => handOffCheckout({ ...o, clock: Date.now }), stepMs: 5, claims: new Map() });
  const turn = () => new Promise((resolve) => { setImmediate(resolve); });
  const quiet = async () => { await turn(); while (open.size) { await Promise.allSettled([...open]); await turn(); } };
  return { onCheckout: (c) => track(() => onCheckout(c)), handoffs, quiet };
}

/** `k2: true` (a plan of planK2Run): also stores the pages and runs ingestion, hand-over and settlement, and adds the rows of the
 *  run to the result. `hijackConfig`: the values to scan and assess with, in place of the active config. */
export async function replayKyaPlan(plan, { anchorMs, k2 = false, hijackConfig = null }) {
  let virtual = anchorMs;
  const clock = () => virtual;
  const { origin, db, audits, built, close } = await startOfflineGateway({ clock });
  try {
    const analyst = createHttpAnalyst({ origin, adminToken: EVAL_ADMIN_TOKEN, reviewerTokens: EVAL_REVIEWER_TOKENS });
    const { stores, principals } = built.services;
    const after = k2 ? startK2({ plan, db, built, clock, hijackConfig }) : null;
    if (k2) await storePages({ plan, stores, nowMs: anchorMs });
    const until = async (ms) => { await after?.quiet(); if (ms > virtual) virtual = ms; };
    const outcomes = await runPlan({ plan, origin, send: httpTransport(origin), clock: { now: clock, until }, toTime: (at) => anchorMs + at / plan.speed, analyst, principals, ...(after ? { onCheckout: after.onCheckout } : {}) });
    const result = { outcomes, audits, analyst: analyst.stats, verifierStatus: built.verifier.status(), stores };
    if (!k2) return result;
    await after.quiet();
    const [requests, verifications, mandates, pages] = await Promise.all(['requests', 'verifications', 'mandates', 'pages'].map(s => stores[s].listByRun(plan.runId)));
    return { ...result, requests, verifications, mandates, pages, handoffs: after.handoffs };
  } finally { await close(); }
}
