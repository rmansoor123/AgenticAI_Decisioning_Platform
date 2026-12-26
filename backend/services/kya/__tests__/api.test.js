// plan K1 Task 11 (R12, R5): open routes carry counts and codes only; admin reads need the read token and mask the principal;
// analyst actions need the admin token AND a reviewer token; strict bodies; KYA OFF / migration missing answer 503.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import express from 'express';
import { requireSafetyAdmin, requireSafetyAdminRead } from '../../trust-safety/api/admin-auth.js';
import { createKyaRouter } from '../api.js';
import { createKyaAnalystRouter } from '../analyst-api.js';
import { startKyaWorld } from './helpers/kya-world.js';
import { buildKyaOverview } from '../overview.js';
import { operatorView, keyView, keyDirectoryView, mandateView, requestView } from '../views.js';
import { kyaRawBodyParsers, createKyaIngressRouter } from '../ingress.js';
import { KyaError } from '../registry.js';
import { createKyaStores } from '../stores.js';
import { RedisNonceStore } from '../nonce-store.js';
import { publicCode, publicReason } from '../public-codes.js';
import { readdirSync, readFileSync } from 'fs';

const TOKEN = 'kya-test-admin-token';
const REVIEWERS = { 'reviewer-token-aaaaaaaaaaaa': { reviewerId: 'kya1-a' }, 'reviewer-token-bbbbbbbbbbbb': { reviewerId: 'kya1-b' } };
let w; let a; let m; let server; let base; let runtime;
const IDS = /KOP-[A-P]{16}|KAG-[A-P]{16}|KKY-[A-P]{16}|KMD-[A-P]{16}|KRQ-[A-P]{16}|KPC-[A-P]{16}|BYR-|KSIM-|kpr_|knc_|kip_/;

beforeAll(async () => {
  w = await startKyaWorld();
  a = await w.onboard();
  m = await w.mandateFor({ agentId: a.agentId, agentKey: a.agentKey, opId: a.opId });
  await w.send('POST', '/api/kya/agent/checkout', { key: a.agentKey, opId: a.opId, body: { mandateId: m.mandateId, checkoutRef: 'chk_ref_0001', amountCents: 100, currency: 'USD', counterparty: 'SLR-A1', category: 'electronics' } });
  runtime = { coreStatus: { enabled: true, reason: null, keyId: 'abcd1234' }, ingressStatus: { enabled: true, reason: null }, monitorStatus: { enabled: false, reason: 'kafka_unavailable' }, verifier: w.runtime.verifier, services: { stores: w.stores, registry: w.registry }, nonceStore: w.nonces, rateLimiter: null, publisher: null };
  const app = express();
  app.use(express.json());
  app.use('/api/kya', createKyaAnalystRouter({ getRuntime: () => runtime, getReviewerStore: () => ({ resolve: async (t) => REVIEWERS[t] ?? null }), adminWrite: requireSafetyAdmin({ getToken: () => TOKEN }) }));
  app.use('/api/kya', createKyaRouter({ getRuntime: () => runtime, adminRead: requireSafetyAdminRead({ getToken: () => TOKEN }) }));
  const off = express(); off.use('/api/kya', createKyaRouter({ getRuntime: () => ({ coreStatus: { enabled: false, reason: 'migration_030_missing' } }), adminRead: requireSafetyAdminRead({ getToken: () => TOKEN }) }));
  app.use('/off', off);
  server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
afterAll(async () => { await new Promise(r => server.close(r)); await w.close(); });
const get = (p, admin = false) => fetch(base + p, { headers: admin ? { 'x-safety-admin-token': TOKEN } : {} }).then(async r => ({ status: r.status, body: await r.json() }));
const post = (p, body, { admin = true, reviewer = 'reviewer-token-aaaaaaaaaaaa' } = {}) => fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json', ...(admin ? { 'x-safety-admin-token': TOKEN } : {}), ...(reviewer ? { 'x-safety-reviewer-token': reviewer } : {}) }, body: JSON.stringify(body) }).then(async r => ({ status: r.status, body: await r.json() }));

describe('open routes', () => {
  it('/status: whitelisted components, no key id, no ids', async () => {
    const r = await get('/api/kya/status');
    expect(r.status).toBe(200);
    expect(r.body.data.core).toEqual({ enabled: true, reason: null });
    expect(JSON.stringify(r.body)).not.toMatch(IDS);
    expect(JSON.stringify(r.body)).not.toContain('abcd1234');
  });
  it('/overview: counts and codes only, snapped hours', async () => {
    const r = await get('/api/kya/overview?hours=3');
    expect(r.body.data.hours).toBe(6);
    expect(r.body.data.operators.active).toBe(1);
    expect(r.body.data.mandates.active).toBe(1);
    expect(r.body.data.requests.verdicts.verified).toBeGreaterThan(0);
    expect(JSON.stringify(r.body)).not.toMatch(IDS);
    expect((await get('/api/kya/overview?hours=abc')).status).toBe(400);
  });
  it('KYA OFF -> 503 with the reason (migrationRequired for 030)', async () => {
    const r = await get('/off/api/kya/overview');
    expect([r.status, r.body.error, r.body.migrationRequired]).toEqual([503, 'migration_030_missing', true]);
  });
});

describe('admin reads', () => {
  it('need the read token', async () => {
    for (const p of ['/api/kya/operators', '/api/kya/kyb-queue', `/api/kya/operators/${a.opId}`, '/api/kya/agents', '/api/kya/mandates', '/api/kya/requests', `/api/kya/operators/${a.opId}/key-directory`]) expect((await get(p)).status, p).toBe(401);
  });
  it('mandates show the masked principal only; scopes summarised; no hashes or signatures', async () => {
    const r = await get('/api/kya/mandates', true);
    const v = r.body.data.mandates[0];
    expect(v.principal).toBe('BYR-…GHIJ');
    expect(JSON.stringify(r.body)).not.toMatch(/BYR-ABCDEFGHIJ|kpr_|principalSignature|canonical/);
    expect(v.scope).toMatchObject({ currency: 'USD', cumulativeCapCents: 1000, categories: ['electronics'] });
    expect(v.spentCents).toBe(100);
  });
  it('agents and keys: keyRef and status, never the JWK; the key directory serves JWKs (admin, unverified shape)', async () => {
    const r = await get('/api/kya/agents', true);
    expect(r.body.data.agents[0].keys[0]).toMatchObject({ keyRef: a.keyRef, status: 'active', role: 'agent' });
    expect(JSON.stringify(r.body)).not.toContain(a.agentKey.publicJwk.x);
    const d = await get(`/api/kya/operators/${a.opId}/key-directory`, true);
    expect(d.body.data).toMatchObject({ shape: 'web-bot-auth-draft', verification: 'unverified' });
    expect(d.body.data.keys[0].x).toBe(a.agentKey.publicJwk.x);
  });
  it('the request log carries codes; strict queries', async () => {
    const r = await get('/api/kya/requests?verdict=verified', true);
    expect(r.body.data.requests.every(x => x.verdict === 'verified')).toBe(true);
    expect(JSON.stringify(r.body)).not.toMatch(/knc_|nonceHash|keyId"/);
    expect((await get('/api/kya/requests?verdict=maybe', true)).status).toBe(400);
    expect((await get('/api/kya/operators/KOP-bad', true)).status).toBe(400);
  });
});

describe('analyst actions', () => {
  it('admin token AND reviewer token; strict body; codes on refusal', async () => {
    const p = `/api/kya/operators/${a.opId}/restrict`;
    expect((await post(p, { reasonCode: 'abuse_reports' }, { admin: false })).status).toBe(401);
    const noReviewer = await post(p, { reasonCode: 'abuse_reports' }, { reviewer: null });
    expect([noReviewer.status, noReviewer.body.reviewerRequired]).toEqual([401, true]);
    expect((await post(p, { reasonCode: 'abuse_reports', reviewerId: 'kya1-z' })).status).toBe(400);
    expect((await post(p, { reasonCode: 'nope' })).body.error).toBe('reason_invalid');
    const ok = await post(p, { reasonCode: 'abuse_reports' });
    expect([ok.status, ok.body.data.status]).toEqual([200, 'restricted']);
    expect((await post(p, { reasonCode: 'abuse_reports' })).body.error).toBe('transition_not_allowed');
    expect(w.audits.filter(e => e.type === 'kya.operator_restricted')).toHaveLength(1);
  });
  it('platform key revocation', async () => {
    const r = await post(`/api/kya/keys/${a.keyRef}/revoke`, { reasonCode: 'key_compromise_suspected' });
    expect(r.body.data.status).toBe('revoked');
    expect((await post(`/api/kya/keys/${a.keyRef}/revoke`, { reasonCode: 'key_compromise_suspected' })).body.error).toBe('key_already_revoked');
  });
});

// ---- beyond the plan's cases: odd values, failures, leaks ---------------------------------------------------------------

const iso = (ms) => new Date(ms).toISOString();
const NOW = Date.parse('2026-12-21T12:00:00.000Z');
const id = (prefix, c) => `${prefix}-${c.repeat(16)}`;
const code = (c, message = `detail postgres://user:pw@db ${c}`) => Object.assign(new Error(message), { code: c });
/** Both routers over a given runtime; the tokens are those of the suite. */
async function serve(rt, { now = Date.now, log = () => {}, getReviewerStore = () => ({ resolve: async (t) => REVIEWERS[t] ?? null }), before = null, ingress = false, overviewWaitMs = undefined } = {}) {
  const app = express();
  if (before) app.use('/api/kya/agent', ...before());
  app.use(express.json());
  if (ingress) app.use('/api/kya/agent', createKyaIngressRouter({ getRuntime: () => rt, enabled: () => true }));
  app.use('/api/kya', createKyaAnalystRouter({ getRuntime: () => rt, getReviewerStore, adminWrite: requireSafetyAdmin({ getToken: () => TOKEN }), log }));
  app.use('/api/kya', createKyaRouter({ getRuntime: () => rt, adminRead: requireSafetyAdminRead({ getToken: () => TOKEN }), now, log, overviewWaitMs }));
  const s = app.listen(0, '127.0.0.1');
  await new Promise(r => s.once('listening', r));
  const url = `http://127.0.0.1:${s.address().port}/api/kya`;
  const call = async (path, { method = 'GET', headers = { 'x-safety-admin-token': TOKEN, 'x-safety-reviewer-token': 'reviewer-token-aaaaaaaaaaaa' }, body = undefined } = {}) => {
    const r = await fetch(url + path, { method, headers: { 'content-type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, body: await r.json() };
  };
  return { call, close: () => new Promise(r => s.close(r)) };
}
/** Stores whose every read answers `rows`, or fails. */
const storesOf = (read) => Object.fromEntries(['operators', 'agents', 'keys', 'credentials', 'mandates', 'requests', 'verifications', 'actions'].map(k => [k, { get: async () => read(k), listWhere: async (f, v) => read(k, f, v), listSince: async () => ({ rows: read(k), truncated: false }) }]));
const on = (stores, registry = {}) => ({ coreStatus: { enabled: true, reason: null }, services: { stores, registry } });

describe('query values', () => {
  it('a repeated, nested or empty parameter is 400, never 500 and never ignored', async () => {
    const op = `operatorId=${a.opId}`; const ag = `agentId=${a.agentId}`;
    const bad = [
      `/agents?${op}&${op}`, `/agents?operatorId=`, `/mandates?${ag}&${ag}`, '/mandates?agentId=', '/mandates?status=active&status=active', '/mandates?status=', '/operators?status=active&status=active',
      '/operators?limit=5&limit=5', '/operators?limit=201', '/operators?offset=-1', '/operators?limit=1e1', '/requests?verdict=verified&verdict=verified', '/requests?hours=1&hours=1', '/requests?hours=0', '/overview?hours=6&hours=6', '/overview?hours=721', '/overview?hours='
    ];
    for (const p of bad) { const r = await get(`/api/kya${p}`, true); expect([r.status, r.body.success], p).toEqual([400, false]); expect(JSON.stringify(r.body), p).not.toMatch(IDS); }
    expect((await get(`/api/kya/agents?${op}`, true)).body.data.total).toBe(1);
  });
  it('a path that cannot be decoded is a fixed 400 in both routers', async () => {
    for (const p of ['/api/kya/operators/%E0%A4%A', '/api/kya/operators/%E0%A4%A/key-directory']) expect(await get(p, true)).toEqual({ status: 400, body: { success: false, error: 'invalid_path' } });
    expect(await post('/api/kya/keys/%E0%A4%A/revoke', { reasonCode: 'abuse_reports' })).toEqual({ status: 400, body: { success: false, error: 'invalid_path' } });
  });
  it('an unknown operator is 404', async () => {
    expect((await get(`/api/kya/operators/${id('KOP', 'P')}`, true)).body.error).toBe('operator_not_found');
  });
});

describe('/status through the route', () => {
  it('the ingress part carries bodyRefused, and rises when the ingress refuses a body', async () => {
    const s = await serve({ ...runtime, ingressStatus: { enabled: false, reason: 'disabled_by_env' } }, { before: kyaRawBodyParsers });
    const refused = async () => (await s.call('/status')).body.data.ingress.bodyRefused;
    const before = await refused();
    expect(before).toEqual(expect.any(Number));
    expect((await s.call('/agent/whoami', { method: 'POST', body: { x: 'y'.repeat(17 * 1024) } })).status).toBe(413);
    expect((await s.call('/status')).body.data.ingress).toEqual({ enabled: false, reason: 'disabled_by_env', bodyRefused: before + 1 });
    await s.close();
  });
  it('answers without a runtime and with an off runtime', async () => {
    const off = { enabled: false, reason: 'core_off' };
    for (const [rt, core, rest] of [[null, 'not_started', 'not_started'], [{ coreStatus: { enabled: false, reason: 'hash_key_missing' }, ingressStatus: off, monitorStatus: off, verifier: null, services: null, monitor: null, publisher: null, nonceStore: null, rateLimiter: null }, 'hash_key_missing', 'core_off']]) {
      const s = await serve(rt);
      const { status, body } = await s.call('/status', { headers: {} });
      expect([status, body.data.core, body.data.monitor]).toEqual([200, { enabled: false, reason: core }, { enabled: false, reason: rest }]);
      expect(body.data.ingress).toMatchObject({ enabled: false, reason: rest });
      expect([body.data.verifier, body.data.replayStore, body.data.rateLimits, body.data.events]).toEqual([null, null, null, null]);
      const o = await s.call('/overview'); expect([o.status, o.body.error]).toEqual([503, rt ? 'hash_key_missing' : 'kya_unavailable']);
      const p = await s.call(`/operators/${id('KOP', 'A')}/restrict`, { method: 'POST', body: { reasonCode: 'abuse_reports' } }); expect([p.status, p.body.error]).toEqual([503, rt ? 'hash_key_missing' : 'kya_unavailable']);
      await s.close();
    }
  });
});

describe('failures', () => {
  it('a failing database is a fixed answer on every route; the log gets a code, never a message', async () => {
    const lines = []; let err;
    const throwing = () => { throw err; };
    const s = await serve(on(storesOf(throwing), { restrictOperator: async () => throwing(), revokeKeyByPlatform: async () => throwing() }), { log: (m) => lines.push(m) });
    const routes = [['/operators'], ['/kyb-queue'], [`/operators/${id('KOP', 'A')}`], [`/operators/${id('KOP', 'A')}/key-directory`], ['/agents'], ['/mandates'], ['/requests'],
      [`/operators/${id('KOP', 'A')}/restrict`, { method: 'POST', body: { reasonCode: 'abuse_reports' } }], [`/keys/${id('KKY', 'A')}/revoke`, { method: 'POST', body: { reasonCode: 'abuse_reports' } }]];
    for (const [e, answer] of [
      [code('ECONNREFUSED'), [500, { success: false, error: 'kya_error' }]], [code('password=hunter2 x'), [500, { success: false, error: 'kya_error' }]], [new TypeError('x of undefined'), [500, { success: false, error: 'kya_error' }]],
      [code('kya_store_timeout'), [503, { success: false, error: 'kya_store_timeout' }]], [code('42P01', 'relation "kya_keys" does not exist'), [503, { success: false, error: 'migration_030_missing', migrationRequired: true }]]
    ]) {
      err = e;
      for (const [p, opts] of routes) { const r = await s.call(p, opts); expect([r.status, r.body], p).toEqual(answer); }
    }
    expect(lines.join('\n')).toContain('code=ECONNREFUSED');
    expect(lines.join('\n')).not.toMatch(/hunter2|postgres:|undefined|relation/);
    expect(lines.length).toBeLessThan(10);   // an open route must not be able to fill the log
    await s.close();
  });
  it('a log sink or a reviewer store lookup that throws does not leave a request open', async () => {
    const s = await serve(on(storesOf(() => { throw code('X'); })), { log: () => { throw new Error('log down'); }, getReviewerStore: () => { throw new Error('safety down'); } });
    expect((await s.call('/operators')).status).toBe(500);
    expect((await s.call(`/operators/${id('KOP', 'A')}/restrict`, { method: 'POST', body: { reasonCode: 'abuse_reports' } })).status).toBe(503);
    await s.close();
  });
  it('one overview load per window for everybody; a failed one is not kept', async () => {
    let reads = 0; let broken = true; let t = NOW;
    const s = await serve(on(storesOf(() => { reads++; if (broken) throw code('X'); return []; })), { now: () => t });
    expect((await s.call('/overview')).status).toBe(503);
    broken = false; reads = 0; t += 15000;
    const all = await Promise.all([s.call('/overview'), s.call('/overview?hours=20'), s.call('/overview?hours=24')]);
    expect(all.map(r => [r.status, r.body.data.hours])).toEqual(Array(3).fill([200, 24]));
    const once = reads;
    await s.call('/overview'); expect(reads).toBe(once);
    t += 20001; await s.call('/overview'); expect(reads).toBe(once * 2);
    await s.close();
  });
});

describe('the overview', () => {
  const M = (over = {}) => ({ status: 'active', expiresAt: iso(NOW + 1000), ...over });
  it('expired mandates are counted as expired, not as active; a revoked one stays revoked', async () => {
    const mandates = [M(), M({ expiresAt: iso(NOW) }), M({ expiresAt: iso(NOW - 1) }), M({ expiresAt: 'never' }), M({ status: 'revoked', expiresAt: iso(NOW - 1) })];
    const o = await buildKyaOverview({ stores: storesOf((k, f, v) => (k === 'mandates' ? mandates.filter(m => m[f] === v) : [])), hours: 24, nowMs: NOW });
    expect(o.mandates).toEqual({ active: 1, revoked: 1, expired: 3 });
  });
  it('only a first approval that still counts waits for a second reviewer', async () => {
    const approval = (at) => ({ status: 'pending', kyb: { recommendation: 'review' }, pendingApproval: { action: 'activate', reviewerId: 'kya1-a', reasonCode: 'kyb_verified', at } });
    const rows = [approval(iso(NOW - 1000)), approval(iso(NOW - 24 * 3600e3)), { status: 'pending', kyb: { recommendation: 'constructor' }, pendingApproval: null }];
    const o = await buildKyaOverview({ stores: storesOf((k, f, v) => (k === 'operators' && v === 'pending' ? rows : [])), hours: 1, nowMs: NOW });
    expect(o.kybQueue).toEqual({ pending: 3, approve: 0, review: 2, decline: 0, awaitingSecondReviewer: 1 });
    expect(o.reinstatementsAwaitingSecondReviewer).toBe(0);
    expect(operatorView({ ...rows[0] }, NOW).pendingApproval).toEqual({ action: 'activate', reviewerId: 'kya1-a', at: iso(NOW - 1000) });
    expect(operatorView({ ...rows[1] }, NOW).pendingApproval).toBeNull();
  });
  it('suspended operators waiting for their second reinstatement approval have their own count, with the same age rule', async () => {
    const S = (action, at) => ({ status: 'suspended', pendingApproval: at && { action, reviewerId: 'kya1-a', at } });
    const rows = [S('reinstate', iso(NOW - 1000)), S('reinstate', iso(NOW - 24 * 3600e3)), S('reinstate', iso(NOW + 1000)), S('activate', iso(NOW - 1000)), S()];
    const o = await buildKyaOverview({ stores: storesOf((k, f, v) => (k === 'operators' && v === 'suspended' ? rows : [])), hours: 1, nowMs: NOW });
    expect([o.reinstatementsAwaitingSecondReviewer, o.kybQueue.awaitingSecondReviewer]).toEqual([1, 0]);
  });
  it('a stored value that is not a known code or a route name never reaches the open route', async () => {
    const rows = [{ verdict: 'verified', route: 'whoami', codes: ['replay'], verifyMs: 2 }, { verdict: 'constructor', route: 'BYR-ABCDEFGHIJ', codes: ['BYR-X', 'constructor', 'toString', null], verifyMs: 'x' }, { verdict: 'invalid', route: null, codes: 'replay' }];
    const { requests } = await buildKyaOverview({ stores: storesOf((k) => (k === 'requests' ? rows : [])), hours: 1, nowMs: NOW });
    expect(requests).toEqual({ total: 3, truncated: false, verdicts: { verified: 1, unverified: 0, invalid: 1 }, routes: { whoami: 1 }, topCodes: { replay: 1 }, verifyMs: { checkout: { p50: null, p95: null, samples: 0 }, allRoutes: { p50: 2, p95: 2, samples: 1 } } });
  });
  it('check time: checkouts apart from all routes', async () => {
    const rows = [['checkout', 8], ['checkout', 12], ['whoami', 1], ['browse', 2]].map(([route, verifyMs]) => ({ verdict: 'verified', route, codes: [], verifyMs }));
    const { requests } = await buildKyaOverview({ stores: storesOf((k) => (k === 'requests' ? rows : [])), hours: 1, nowMs: NOW });
    expect(requests.verifyMs).toEqual({ checkout: { p50: 8, p95: 12, samples: 2 }, allRoutes: { p50: 2, p95: 12, samples: 4 } });
  });
});

describe('views', () => {
  const jwk = { kty: 'OKP', crv: 'Ed25519', x: 'x'.repeat(43) };
  const K = (over = {}) => ({ role: 'agent', status: 'active', keyId: 'kid', publicJwk: { ...jwk, d: 'private' }, validFrom: iso(NOW - 1000), validTo: iso(NOW + 1000), ...over });
  it('the key directory lists only keys that are valid now', () => {
    const shown = [K({ keyId: 'active' }), K({ keyId: 'overlap', status: 'rotated', overlapUntil: iso(NOW + 1) })];
    const hidden = [
      K({ status: 'rotated', overlapUntil: iso(NOW) }), K({ status: 'rotated' }), K({ validTo: iso(NOW) }), K({ status: 'rotated', overlapUntil: iso(NOW + 5000), validTo: iso(NOW - 1) }),
      K({ status: 'revoked' }), K({ status: 'pending' }), K({ role: 'operator_root' }), K({ publicJwk: null })
    ];
    expect(keyDirectoryView([...shown, ...hidden], NOW).keys).toEqual(['active', 'overlap'].map(kid => ({ ...jwk, kid })));
  });
  it('the key directory route drops a key past its overlap', async () => {
    const keys = [K(), K({ keyId: 'old', status: 'rotated', overlapUntil: iso(NOW - 1) })];
    let operator = { status: 'suspended' };
    const s = await serve(on({ ...storesOf(() => keys), operators: { get: async () => operator } }), { now: () => NOW });
    const { data } = (await s.call(`/operators/${id('KOP', 'A')}/key-directory`)).body;
    expect([data.keys.map(k => k.kid), data.operatorStatus]).toEqual([['kid'], 'suspended']);
    operator = null;
    expect((await s.call(`/operators/${id('KOP', 'A')}/key-directory`)).body.error).toBe('operator_not_found');
    await s.close();
  });
  it('a mandate past its expiry reads expired, on the list and by filter', async () => {
    const M = (c, over) => ({ mandateId: id('KMD', c), agentId: id('KAG', 'A'), operatorId: id('KOP', 'A'), status: 'active', scope: { currency: 'USD', counterparties: ['SLR-SECRET', 'SLR-B'] }, createdAt: iso(NOW), expiresAt: iso(NOW + 1), ...over });
    const rows = [M('A'), M('B', { expiresAt: iso(NOW) }), M('C', { status: 'revoked', expiresAt: iso(NOW - 1) })];
    const s = await serve(on(storesOf((_k, f, v) => rows.filter(m => m[f] === v))), { now: () => NOW });
    for (const filter of ['', `&agentId=${id('KAG', 'A')}`]) {
      for (const [status, c] of [['active', 'A'], ['expired', 'B'], ['revoked', 'C']]) {
        const { data } = (await s.call(`/mandates?status=${status}${filter}`)).body;
        expect([data.status, data.total, data.mandates.map(m => [m.mandateId, m.status])]).toEqual([status, 1, [[id('KMD', c), status]]]);
        expect(data.mandates[0].scope).toMatchObject({ counterpartyCount: 2, categories: [] });
        expect(JSON.stringify(data)).not.toContain('SLR-');
      }
    }
    expect((await s.call('/mandates')).body.data.mandates.map(m => m.status)).toEqual(['active']);
    await s.close();
  });
  it('the key id of a request refused before its signature verified is only a claim', () => {
    const row = { requestId: id('KRQ', 'A'), ts: iso(NOW), route: 'whoami', verdict: 'invalid', codes: ['signature_invalid'], keyId: 'claimed-kid', keyRef: null, nonceHash: 'knc_x' };
    expect(requestView(row)).toMatchObject({ keyRef: null, claimedKeyId: 'claimed-kid', operatorId: null, agentId: null });
    expect(requestView({ ...row, keyRef: id('KKY', 'A') })).toMatchObject({ keyRef: id('KKY', 'A'), claimedKeyId: null });
    for (const r of [row, { ...row, keyRef: id('KKY', 'A') }]) { expect(requestView(r)).not.toHaveProperty('keyId'); expect(JSON.stringify(requestView(r))).not.toContain('knc_'); }
  });
  it('through the ingress: a bad signature under a real key names the key as a claim only', async () => {
    const bad = await w.send('GET', '/api/kya/agent/whoami', { key: a.agentKey, opId: a.opId, mutate: (h) => ({ ...h, signature: h.signature.replace(/:([A-Za-z0-9+/])/, (_m, c) => `:${c === 'A' ? 'B' : 'A'}`) }) });
    expect(bad.codes).toEqual(['signature_invalid']);
    const { requests } = (await get('/api/kya/requests?verdict=invalid', true)).body.data;
    expect(requests.find(r => r.requestId === bad.requestId)).toMatchObject({ keyRef: null, claimedKeyId: a.agentKey.keyid, operatorId: null, agentId: null });
  });
  it('a row with missing nested parts does not break its page; unlisted fields stay out', () => {
    expect(mandateView({ mandateId: 'm', status: 'active', scope: null, canonical: 'c', principalHash: 'kpr_x', principalSignature: 's' }, NOW)).toMatchObject({ principal: null, scope: { counterpartyCount: 0, categories: [] } });
    const o = operatorView({ operatorId: 'o', status: 'pending', legalNameHash: 'h', registryHash: 'h', domainHash: 'h', kyb: { version: 'v', recommendation: 'review', codes: null, legalName: 'Northwind' }, history: null }, NOW);
    expect(JSON.stringify(o)).not.toMatch(/Hash|Northwind/);
    expect(o).toMatchObject({ kyb: { codes: [] }, history: [] });
  });
});

describe('the acting reviewer', () => {
  it('is the token\'s, whatever the request says; a second approval needs another one', async () => {
    const seen = [];
    const registry = { activateOperator: async (args) => { seen.push(args); if (seen.length === 2) throw new KyaError('second_reviewer_required', 409); return { status: 'pending', pendingSecondReview: true, internal: 'x' }; } };
    const s = await serve(on(storesOf(() => []), registry));
    const p = `/operators/${id('KOP', 'A')}/activate`;
    const headers = { 'x-safety-admin-token': TOKEN, 'x-safety-reviewer-token': 'reviewer-token-bbbbbbbbbbbb', 'x-reviewer-id': 'kya1-z' };
    expect(await s.call(`${p}?reviewerId=kya1-z`, { method: 'POST', headers, body: { reasonCode: 'kyb_verified' } })).toEqual({ status: 200, body: { success: true, data: { status: 'pending', pendingSecondReview: true } } });
    expect(seen).toEqual([{ operatorId: id('KOP', 'A'), reasonCode: 'kyb_verified', reviewer: { reviewerId: 'kya1-b' } }]);
    expect(await s.call(p, { method: 'POST', headers, body: { reasonCode: 'kyb_verified' } })).toEqual({ status: 409, body: { success: false, error: 'second_reviewer_required' } });
    for (const body of [undefined, [], { reasonCode: ['kyb_verified'] }, {}, { reasonCode: 'kyb_verified', reviewer: { reviewerId: 'kya1-z' } }]) expect((await s.call(p, { method: 'POST', headers, body })).status).toBe(400);
    expect((await s.call(p, { method: 'POST', headers: { ...headers, 'x-safety-reviewer-token': 'unknown-token-cccccccccc' }, body: { reasonCode: 'kyb_verified' } })).status).toBe(401);
    expect(seen).toHaveLength(2);
    await s.close();
  });
  it('with the real registry: a suspended company returns through two different reviewers, each audited by name', async () => {
    const act = (action, reviewer) => post(`/api/kya/operators/${a.opId}/${action}`, { reasonCode: 'appeal_upheld' }, { reviewer });
    const [one, two] = Object.keys(REVIEWERS);
    expect((await act('suspend', one)).body.data).toEqual({ status: 'suspended', pendingSecondReview: false });
    expect((await act('reinstate', one)).body.data).toEqual({ status: 'suspended', pendingSecondReview: true });
    expect(await act('reinstate', one)).toEqual({ status: 409, body: { success: false, error: 'second_reviewer_required' } });
    expect((await get(`/api/kya/operators/${a.opId}`, true)).body.data.operator.pendingApproval).toMatchObject({ action: 'reinstate', reviewerId: 'kya1-a' });
    expect((await act('reinstate', two)).body.data).toEqual({ status: 'active', pendingSecondReview: false });
    expect(w.audits.slice(-3).map(e => [e.type, e.actor])).toEqual([['kya.operator_suspended', 'kya1-a'], ['kya.operator_approval_recorded', 'kya1-a'], ['kya.operator_reinstated', 'kya1-b']]);
  });
});

describe('open routes show KYA codes only', () => {
  const FOREIGN = ['23505', '42P01', 'ECONNREFUSED', 'ERR_MODULE_NOT_FOUND', 'TypeError', 'error', 'BYR-X', 'constructor'];
  it('every failure code of every component, and every reason', async () => {
    const seen = async (rt) => { const s = await serve(rt); const r = (await s.call('/status', { headers: {} })).body.data; await s.close(); return r; };
    const failing = (c) => ({ status: () => ({ lastFailureCode: c }) });
    const throwing = (c) => ({ status: () => { throw code(c); } });
    const PARTS = { verifier: 'verifier', nonceStore: 'replayStore', publisher: 'events', monitor: 'monitor', rateLimiter: 'rateLimits' };
    const all = (make, c) => Object.fromEntries(Object.keys(PARTS).map(k => [k, make(c)]));
    for (const [c, shown] of [...FOREIGN.map(f => [f, 'dependency_error']), ['kya_store_timeout', 'kya_store_timeout'], ['redis_unavailable', 'redis_unavailable']]) {
      const last = await seen(all(failing, c)); const thrown = await seen(all(throwing, c));
      for (const part of Object.values(PARTS)) {
        if (part !== 'rateLimits') expect(last[part].lastFailureCode, `${part} ${c}`).toBe(shown);   // the rate limiter only counts
        expect(thrown[part].statusError, `${part} ${c}`).toBe(shown);
      }
      for (const kind of ['db_probe_failed', 'start_failed', 'config_invalid']) {
        const off = { enabled: false, reason: `${kind}:${c}` };
        const r = await seen({ coreStatus: off, ingressStatus: off, monitorStatus: off });
        for (const part of ['core', 'ingress', 'monitor']) expect(r[part].reason, `${part} ${c}`).toBe(shown === c ? `${kind}:${c}` : kind);
      }
    }
    expect((await seen({ coreStatus: { enabled: false, reason: 'config_invalid:origin' } })).core.reason).toBe('config_invalid:origin');
    expect((await seen({ coreStatus: { enabled: false, reason: 'ECONNREFUSED' } })).core.reason).toBe('dependency_error');
  });
  it('/overview and the signed ingress name the same reason while KYA is off', async () => {
    for (const [reason, shown] of [['db_probe_failed:ECONNREFUSED', 'db_probe_failed'], ['db_probe_failed:kya_boot_timeout', 'db_probe_failed:kya_boot_timeout'], ['hash_key_missing', 'hash_key_missing']]) {
      const rt = { coreStatus: { enabled: false, reason } };
      const s = await serve(rt, { ingress: true });
      expect(await s.call('/overview', { headers: {} })).toEqual({ status: 503, body: { success: false, error: shown } });
      expect(await s.call('/agent/whoami', { headers: {} })).toEqual({ status: 503, body: { verdict: 'unverified', codes: [shown] } });
      await s.close();
    }
  });
  it('what is cut from an answer is in the log', async () => {
    const lines = []; const log = (m) => lines.push(m);
    const s = await serve({ verifier: { status: () => { throw code('23505'); } } }, { log });
    await s.call('/status'); await s.call('/status');
    expect(lines).toEqual(['[kya] api request failed: code=23505']);
    await s.close();
    const nonces = new RedisNonceStore({ getRedis: () => ({ set: async () => { throw code('ECONNRESET'); } }), isAvailable: () => true, log });
    for (const h of ['knc_a', 'knc_b']) expect(await nonces.claim(h, 1000)).toBe('unavailable');
    expect(lines.slice(1)).toEqual(['[kya] replay store failed: code=ECONNRESET']);
  });
  it('the list holds every code the KYA modules raise', () => {
    const dir = new URL('../', import.meta.url);
    const read = (at) => readdirSync(at).filter(f => f.endsWith('.js')).map(f => readFileSync(new URL(f, at), 'utf8')).join('\n');
    const source = read(dir);
    // every refusal and flag of the liability part, whatever it ends in
    const liability = [...read(new URL('liability/', dir)).matchAll(/\b(?:fault|refuse|off|KyaError|_flag|ApiError)\((?:row, )?'([a-z0-9_]+)'/g)].map(m => m[1]);
    expect(new Set(liability).size).toBeGreaterThan(30);
    expect([...new Set(liability)].filter(c => publicCode(c) !== c)).toEqual([]);
    const raised = [...source.matchAll(/(?:\b(?:fault|refuse|_unavailable)\(|\bcode: |, )'([a-z]+(?:_[a-z0-9]+)*_(?:invalid|unknown|missing|incomplete|timeout|unavailable|reply|error|synthetic))'/g)].map(m => m[1]);
    expect(new Set(raised).size).toBeGreaterThan(20);
    expect([...new Set(raised)].filter(c => publicCode(c) !== c)).toEqual([]);
    expect([publicCode(['kya_store_timeout']), publicReason(undefined), publicReason(['origin'])]).toEqual(Array(3).fill('dependency_error'));
  });
});

describe('the overview under a slow or failing store', () => {
  const HOURS = [1, 6, 24, 168, 720];
  /** A database whose reads run until `answer` settles them; `most` is the highest number at once. */
  function database(answer) {
    const d = { started: 0, running: 0, most: 0 };
    d.query = () => { d.started++; d.running++; d.most = Math.max(d.most, d.running); return Promise.resolve().then(answer).finally(() => { d.running--; }); };
    return d;
  }
  const pause = (ms) => new Promise(r => setTimeout(r, ms));
  const over = (db, { readTimeoutMs = 20, ...opts } = {}) => serve(on(createKyaStores({ getDb: () => db, readTimeoutMs })), opts);
  /** For what is about the order and not the time: a busy machine needs seconds for reads of a millisecond. */
  const PATIENT_MS = 60000;
  const DOWN = { status: 503, body: { success: false, error: 'overview_unavailable' } };

  it('after a failure no window reads anything for 15 s, then it loads again', async () => {
    let t = NOW; let broken = true; const lines = [];
    const db = database(async () => { if (broken) throw code('ECONNREFUSED'); return []; });
    const s = await over(db, { now: () => t, log: (m) => lines.push(m) });
    expect(await s.call('/overview')).toEqual(DOWN);
    await pause(5);
    const { started } = db;
    expect(started).toBeLessThanOrEqual(4);   // the first failure stops the rest
    t += 14999;
    for (const h of HOURS) expect(await s.call(`/overview?hours=${h}`)).toEqual(DOWN);
    expect(db.started).toBe(started);
    expect(lines).toEqual(['[kya] api request failed: code=ECONNREFUSED']);
    t += 1; broken = false;
    expect((await s.call('/overview')).status).toBe(200);
    await s.close();
  });
  it('a window that is still fresh is served during the back-off', async () => {
    let broken = false; const db = database(async () => { if (broken) throw code('X'); return []; });
    const s = await over(db, { now: () => NOW });
    expect((await s.call('/overview?hours=1')).status).toBe(200);
    broken = true;
    expect(await s.call('/overview?hours=6')).toEqual(DOWN);
    expect((await s.call('/overview?hours=1')).status).toBe(200);
    await s.close();
  });
  it('five windows at once: one load after the other, at most 4 reads at a time', async () => {
    const db = database(async () => { await pause(1); return []; });
    const s = await over(db, { readTimeoutMs: PATIENT_MS, overviewWaitMs: PATIENT_MS });
    const all = await Promise.all([...HOURS, ...HOURS].map(h => s.call(`/overview?hours=${h}`)));
    expect(all.map(r => [r.status, r.body.data?.hours])).toEqual([...HOURS, ...HOURS].map(h => [200, h]));
    expect([db.started, db.most]).toEqual([17 * 5, 4]);
    await s.close();
  }, PATIENT_MS);
  it('a store that never answers: the abandoned reads are never added to, however often it is asked', async () => {
    let t = NOW; const waiting = [];
    const db = database(() => new Promise(r => { waiting.push(r); }));
    const s = await over(db, { now: () => t });
    for (let i = 0; i < 6; i++) { for (const r of await Promise.all(HOURS.map(h => s.call(`/overview?hours=${h}`)))) expect(r).toEqual(DOWN); t += 15000; }
    expect(db.started).toBe(4);
    for (const r of waiting) r([]);   // the database answers at last: the next load may start
    db.query = async () => [];
    await pause(5);
    expect((await s.call('/overview')).status).toBe(200);
    await s.close();
  });
  it('a load that takes too long is given up: callers get the 503, and it starts nothing more', async () => {
    const db = database(async () => { await pause(15); return []; });   // each read is in time, all of them are not
    const s = await over(db, { overviewWaitMs: 25 });
    expect(await Promise.all([s.call('/overview'), s.call('/overview?hours=1')])).toEqual([DOWN, DOWN]);
    const { started } = db;
    expect(started).toBeLessThan(15);
    await pause(40);
    expect(db.started).toBe(started);
    await s.close();
  });
});

describe('key view: expired (the key-status rule, the server clock)', () => {
  const at = Date.parse('2026-12-23T12:00:00.000Z');
  const key = (more) => ({ keyRef: 'KKY-A', role: 'agent', operatorId: 'KOP-A', status: 'active', validFrom: '2026-12-01T00:00:00.000Z', validTo: '2027-01-01T00:00:00.000Z', ...more });
  it('is true from validTo on for an active or rotated key, false otherwise', () => {
    expect(keyView(key(), at).expired).toBe(false);
    expect(keyView(key({ validTo: '2026-12-23T12:00:00.000Z' }), at).expired).toBe(true);
    expect(keyView(key({ status: 'rotated', validTo: '2026-12-02T00:00:00.000Z' }), at).expired).toBe(true);
    expect(keyView(key({ status: 'revoked', validTo: '2026-12-02T00:00:00.000Z' }), at).expired).toBe(false);
    expect(keyView(key({ status: 'pending', validFrom: null, validTo: null }), at).expired).toBe(false);
  });
});
