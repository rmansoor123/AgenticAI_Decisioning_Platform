// backend/evaluation/kya/replay.js — offline replay of a KYA plan through the REAL ingress, admin and analyst routers over
// loopback HTTP (plan K1 R10, ruling 20): a fresh in-memory db, the memory nonce store, rate limits on an in-memory Redis, one virtual
// clock shared by the verifier, the services and the runner, a test-only hash key, a stub reviewer store (two evaluation
// reviewers) and a captured audit. Touches no Postgres, Redis, Kafka or network beyond 127.0.0.1. Evaluation only.
import express from 'express';
import { fakeQueryDb } from '../shared/memory-query-db.js';
import { buildKyaServices } from '../../services/kya/services.js';
import { loadIngressConfig } from '../../services/kya/boot.js';
import { createKyaIngressRouter, kyaRawBodyParsers } from '../../services/kya/ingress.js';
import { createKyaRouter } from '../../services/kya/api.js';
import { createKyaAnalystRouter } from '../../services/kya/analyst-api.js';
import { runPlan } from '../../services/kya/simulator/runner.js';
import { httpTransport } from '../../services/kya/simulator/agent-client.js';
import { createHttpAnalyst } from '../../services/kya/simulator/analyst-client.js';
import { requireSafetyAdmin, requireSafetyAdminRead } from '../../services/trust-safety/api/admin-auth.js';
import { MemoryNonceStore } from './memory-nonce-store.js';
import { MemoryRedis } from './memory-redis.js';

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
  return { origin, db, audits, built, close };
}

export async function replayKyaPlan(plan, { anchorMs }) {
  let virtual = anchorMs;
  const clock = () => virtual;
  const { origin, audits, built, close } = await startOfflineGateway({ clock });
  try {
    const analyst = createHttpAnalyst({ origin, adminToken: EVAL_ADMIN_TOKEN, reviewerTokens: EVAL_REVIEWER_TOKENS });
    const outcomes = await runPlan({ plan, origin, send: httpTransport(origin), clock: { now: clock, until: async (ms) => { if (ms > virtual) virtual = ms; } }, toTime: (at) => anchorMs + at / plan.speed, analyst, principals: built.services.principals });
    return { outcomes, audits, analyst: analyst.stats, verifierStatus: built.verifier.status(), stores: built.services.stores };
  } finally { await close(); }
}
