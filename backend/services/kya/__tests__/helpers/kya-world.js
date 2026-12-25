// backend/services/kya/__tests__/helpers/kya-world.js — an in-process KYA stack for unit tests: memory db, memory nonce
// store, rate limits on an in-memory Redis, captured audit and Kafka, the real ingress router over loopback HTTP (node:http, so duplicate
// headers are real). Test-only keys; nothing here touches Redis, Kafka, Postgres or the network.
import http from 'http';
import express from 'express';
import { randomBytes } from 'crypto';
import { fakeQueryDb } from '../../../../evaluation/shared/memory-query-db.js';
import { createKeyedHasher } from '../../../../agents/core/agent-identity/hashing.js';
import { signRequest, signBytes } from '../../../../agents/core/agent-identity/signing.js';
import { canonicalMandateBytes, canonicalRevocationBytes } from '../../../../agents/core/agent-identity/mandate.js';
import { testKey } from '../../../../agents/core/agent-identity/__tests__/helpers.js';
import { createKyaStores, createCheckoutRead } from '../../stores.js';
import { RegistryService } from '../../registry.js';
import { PrincipalService } from '../../principals.js';
import { MandateService } from '../../mandates.js';
import { KyaVerifier } from '../../verifier.js';
import { RateLimiter } from '../../rate-limit.js';
import { KyaPublisher } from '../../events.js';
import { loadKybData } from '../../kyb.js';
import { createKyaIngressRouter, kyaRawBodyParsers } from '../../ingress.js';
import { signatureAgentFor, operatorIdFor } from '../../ids.js';
import { PendingCap } from '../../pending-cap.js';
import { MemoryNonceStore } from '../../../../evaluation/kya/memory-nonce-store.js';
import { MemoryRedis } from '../../../../evaluation/kya/memory-redis.js';

export const TEST_KEY = 'ab'.repeat(32);
export const RUN = 'KSIM-3047_20261221T1200';
export const APPLICATION = { legalName: 'Northwind Agent Works Ltd', country: 'GB', registryNumber: 'SR-100101', contactDomain: 'northwind-agents.test' };

const LIMITS = { key: { limit: 1000, windowSec: 10 }, ip: { limit: 5000, windowSec: 10 }, apply: { limit: 1000, windowSec: 3600 } };
/** db_ops.raw for the one statement a checkout reads with (scalar subselects by primary key), on the tables of a memory db.
 *  Any other statement throws. `statements` collects { sql, params }. */
export function withStatements(db, statements = []) {
  const SUBSELECT = /\(SELECT data FROM (\w+) WHERE (\w+) = \?\) AS (\w+)/g;
  db.raw = async (sql, params) => {
    statements.push({ sql, params: [...params] });
    const parts = [...sql.matchAll(SUBSELECT)];
    if (sql.replace(SUBSELECT, '#') !== `SELECT ${parts.map(() => '#').join(', ')}` || parts.length !== params.length) throw new Error('withStatements: unsupported statement');
    return [Object.fromEntries(parts.map(([, table, , alias], i) => [alias, structuredClone(db.tables.get(table)?.get(params[i])?.data ?? null)]))];
  };
  return db;
}
/** `limits`: per kind, over LIMITS. `statements` (an array): the db also has `raw`, which records there. */
export async function startKyaWorld({ clock = Date.now, limits = {}, maxPendingOperators = 2000, capNow = undefined, slow = true, nonceStore = null, lock = undefined, bodyParsers = kyaRawBodyParsers, readTimeoutMs = undefined, logTimeoutMs = undefined, simRunTags = true, statements = null } = {}) {
  const db = statements ? withStatements(fakeQueryDb({ slow }), statements) : fakeQueryDb({ slow });
  const getDb = () => db;
  const hasher = createKeyedHasher(TEST_KEY);
  const stores = createKyaStores({ getDb, readTimeoutMs });
  const produced = [];
  const audits = [];
  const logs = [];
  const publisher = new KyaPublisher({ getStreaming: () => ({ produce: async (topic, key, value) => { produced.push({ topic, key, value }); } }) });
  const nonces = nonceStore ?? new MemoryNonceStore({ clock });
  const registry = new RegistryService({ stores, hasher, publisher, getAudit: () => ({ record: async (e) => { audits.push(e); } }), kybData: loadKybData(), pendingCap: new PendingCap({ stores, max: maxPendingOperators, now: capNow }), clock });
  const redis = new MemoryRedis({ clock });
  const principals = new PrincipalService({ stores, hasher, publisher, clock });
  const mandates = new MandateService({ stores, hasher, publisher, nonceStore: nonces, clock, ...(lock ? { lock } : {}) });
  const app = express();
  app.use('/api/kya/agent', ...bodyParsers());
  app.use(express.json());
  const runtime = {};
  app.use('/api/kya/agent', createKyaIngressRouter({ getRuntime: () => runtime, enabled: () => true }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  const origin = `http://127.0.0.1:${server.address().port}`;
  runtime.verifier = new KyaVerifier({ stores, hasher, nonceStore: nonces, rateLimiter: new RateLimiter({ getRedis: () => redis, isAvailable: () => redis.available, limits: { ...LIMITS, ...limits }, clock }), registry, mandates, checkoutRead: createCheckoutRead({ getDb, stores, readTimeoutMs }), publisher, origin, clock, logTimeoutMs, ...(simRunTags === null ? {} : { simRunTags }), log: (m) => { logs.push(m); } });

  const rawSend = (method, path, headers, bytes) => new Promise((resolve, reject) => {
    const req = http.request(origin + path, { method, headers: { ...(bytes ? { 'content-type': 'application/json' } : {}), ...(bytes && !headers['transfer-encoding'] ? { 'content-length': bytes.length } : {}), ...headers } }, (res) => {
      let d = ''; res.on('data', (c) => { d += c; }); res.on('end', () => resolve({ status: res.statusCode, ...JSON.parse(d) }));
    });
    req.on('error', reject); if (bytes) req.write(bytes); req.end();
  });
  /** A signed request, not sent yet. created defaults to the clock; `mutate(headers)` lets a test break one thing; `run` null
   *  leaves the simulator's run header out. */
  const sign = (method, path, { key, opId, body = null, createdSec = null, lifetimeSec = 60, nonce = null, mutate = null, run = RUN } = {}) => {
    const bytes = body === null ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    const created = createdSec ?? Math.floor(clock() / 1000);
    const { headers } = signRequest({ privateKey: key.privateKey, method, targetUri: origin + path, signatureAgent: signatureAgentFor(origin, opId), body: bytes, created, expires: created + lifetimeSec, nonce: nonce ?? randomBytes(16).toString('base64url'), keyid: key.keyid });
    const h = { ...(mutate ? mutate({ ...headers }) : headers), ...(run ? { 'x-kya-sim-run': run } : {}) };
    return { method, path, headers: h, bytes };
  };
  const resend = (s) => rawSend(s.method, s.path, s.headers, s.bytes);
  const send = (method, path, options) => { const sent = sign(method, path, options); return resend(sent).then(r => ({ ...r, sent })); };

  /** Apply + activate an operator, register one agent and one key: the common fixture. */
  async function onboard({ rootLabel = 'root-1', agentLabel = 'agent-key-1', application = APPLICATION, categories = ['electronics', 'home'] } = {}) {
    const root = testKey(rootLabel);
    const opId = operatorIdFor(root.keyid);
    const applied = await send('POST', '/api/kya/agent/operators/apply', { key: root, opId, body: { ...application, rootKey: root.publicJwk } });
    const act = await registry.activateOperator({ operatorId: opId, reasonCode: 'kyb_verified', reviewer: { reviewerId: 'kya1-a' } });
    if (act.pendingSecondReview) await registry.activateOperator({ operatorId: opId, reasonCode: 'kyb_verified', reviewer: { reviewerId: 'kya1-b' } });
    const agentRes = await send('POST', `/api/kya/agent/operators/${opId}/agents`, { key: root, opId, body: { agentRef: `ref_${agentLabel.replace(/[^a-z0-9]/g, '')}`, purpose: 'shopping', categories } });
    const agentKey = testKey(agentLabel);
    const keyRes = await send('POST', `/api/kya/agent/operators/${opId}/agents/${agentRes.ref}/keys`, { key: root, opId, body: { publicKey: agentKey.publicJwk, validTo: new Date(clock() + 86400e3).toISOString() } });
    return { root, opId, agentId: agentRes.ref, agentKey, keyRef: keyRes.ref, applied, agentRes, keyRes };
  }
  async function mandateFor({ agentId, agentKey, opId, principalLabel = 'principal-1', principalId = 'BYR-ABCDEFGHIJ', over = {} }) {
    const pk = testKey(principalLabel);
    const { credentialId } = await principals.enroll({ principalId, publicJwk: pk.publicJwk, runId: RUN, simulated: true });
    const doc = { v: 1, credentialId, agentId, currency: 'USD', perPurchaseCapCents: 500, cumulativeCapCents: 1000, categories: ['electronics'], issuedAt: new Date(clock() - 1000).toISOString(), expiresAt: new Date(clock() + 7 * 86400e3).toISOString(), nonce: randomBytes(16).toString('base64url'), ...over };
    const r = await send('POST', '/api/kya/agent/mandates', { key: agentKey, opId, body: { mandate: doc, principalSignature: signBytes(pk.privateKey, canonicalMandateBytes(doc)) } });
    return { ...r, mandateId: r.ref, credentialId, principalKey: pk, doc };
  }
  const revokeMandate = ({ mandateId, credentialId, principalKey, revokedAt = new Date(clock()).toISOString(), nonce = randomBytes(16).toString('base64url') }) => {
    const st = { v: 1, mandateId, credentialId, revokedAt, nonce };
    const bytes = Buffer.from(JSON.stringify({ revocation: st, principalSignature: signBytes(principalKey.privateKey, canonicalRevocationBytes(st)) }));
    return rawSend('POST', `/api/kya/agent/mandates/${mandateId}/revoke`, { 'x-kya-sim-run': RUN }, bytes);
  };
  const close = () => new Promise(r => server.close(r));
  return { db, getDb, stores, hasher, registry, principals, mandates, runtime, origin, produced, audits, logs, nonces, redis, sign, send, resend, rawSend, onboard, mandateFor, revokeMandate, close };
}
