// plan K1 Task 8 (N1, N12, N13, N15, body bytes): the order of the ingress checks and what each step may give away or let
// through — body bytes, who can use up a key's limit, what a caller without the key learns, revocations that land in the
// middle of a request, parallel replays, stores that fail or answer nonsense, and the router's codes-only errors.
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import http from 'http';
import { gzipSync } from 'zlib';
import express from 'express';
import { testKey } from '../../../agents/core/agent-identity/__tests__/helpers.js';
import { createKeyedLock } from '../keyed-lock.js';
import { createKyaIngressRouter, ingressEnabled } from '../ingress.js';
import { MemoryNonceStore } from '../../../evaluation/kya/memory-nonce-store.js';
import { startKyaWorld, RUN } from './helpers/kya-world.js';

const WHOAMI = '/api/kya/agent/whoami';
const CHECKOUT = '/api/kya/agent/checkout';
const OTHER_RUN = 'KSIM-3048_20261221T1200';
const REVIEWER = { reviewerId: 'kya1-a' };
const COMPANY = { legalName: 'Kestrel Commerce Automation GmbH', country: 'DE', registryNumber: 'SR-100103', contactDomain: 'kestrel-auto.test' };
const purchase = (mandateId, ref = 'chk_ref_0001') => ({ mandateId, checkoutRef: ref, amountCents: 100, currency: 'USD', counterparty: 'SLR-A1', category: 'electronics' });
const outcome = (r) => [r.verdict, r.codes];
const rowOf = (w, r) => w.stores.requests.get(r.requestId);
/** A request naming the owner's key id, signed by somebody else. */
const forge = (w, a, options = {}) => w.send('GET', WHOAMI, { key: { ...testKey('attacker-1'), keyid: a.agentKey.keyid }, opId: a.opId, run: OTHER_RUN, ...options });

describe('body bytes', () => {
  let w; let a;
  beforeAll(async () => { w = await startKyaWorld(); a = await w.onboard(); });
  afterAll(() => w.close());
  const bodyless = (method = 'GET') => w.sign(method, WHOAMI, { key: a.agentKey, opId: a.opId });
  const bytes = Buffer.from('{"amountCents":1}');

  it('a genuine bodyless GET verifies, also with content-length 0', async () => {
    expect((await w.resend(bodyless())).verdict).toBe('verified');
    const s = bodyless();
    expect((await w.resend({ ...s, headers: { ...s.headers, 'content-length': 0 } })).verdict).toBe('verified');
  });
  it('a bodyless signature on a request that carries a body is refused', async () => {
    expect(outcome(await w.resend({ ...bodyless(), bytes }))).toEqual(['invalid', ['components_invalid']]);
    const s = bodyless();
    expect(outcome(await w.resend({ ...s, headers: { ...s.headers, 'transfer-encoding': 'chunked' }, bytes }))).toEqual(['invalid', ['components_invalid']]);
  });
  it('a compressed body is refused with a fixed error', async () => {
    const body = JSON.stringify(purchase('KMD-AAAAAAAAAAAAAAAA'));
    const s = w.sign('POST', CHECKOUT, { key: a.agentKey, opId: a.opId, body });
    const r = await w.resend({ ...s, headers: { ...s.headers, 'content-encoding': 'gzip' }, bytes: gzipSync(body) });
    expect(r).toEqual({ status: 400, verdict: 'invalid', codes: ['body_unreadable'] });
  });
  it('when another body parser ran first, a body is refused and a bodyless GET still verifies', async () => {
    const x = await startKyaWorld();
    const b = await x.onboard();
    const y = await startKyaWorld({ bodyParsers: () => [express.json({ strict: false })] });
    try {
      // same stores, other parser: only the way the body arrives differs
      Object.assign(y.runtime.verifier, { stores: x.stores });
      const sign = (method, path, o = {}) => y.sign(method, path, { key: b.agentKey, opId: b.opId, ...o });
      expect((await y.resend(sign('GET', WHOAMI))).verdict).toBe('verified');
      for (const sent of ['{"amountCents":1}', '{}', 'null', '""', '0']) {
        expect(outcome(await y.resend({ ...sign('GET', WHOAMI), bytes: Buffer.from(sent) })), sent).toEqual(['invalid', ['body_invalid']]);
      }
      expect(outcome(await y.resend(sign('POST', CHECKOUT, { body: { x: 1 } })))).toEqual(['invalid', ['body_invalid']]);
      const statement = await y.revokeMandate({ mandateId: 'KMD-AAAAAAAAAAAAAAAA', credentialId: 'KPC-AAAAAAAAAAAAAAAA', principalKey: testKey('principal-1') });
      expect(outcome(statement)).toEqual(['invalid', ['body_invalid']]);
    } finally { await x.close(); await y.close(); }
  });
  it('handle(): only a Buffer, or a request that declares no body and has none parsed, is accepted', async () => {
    const run = (body, extra = {}) => {
      const s = bodyless();
      const headers = { ...s.headers, ...extra };
      return w.runtime.verifier.handle({ route: 'whoami', params: {}, request: { method: 'GET', originalUrl: WHOAMI, headers, rawHeaders: Object.entries(headers).flat(), body, remoteAddress: '127.0.0.1' } });
    };
    for (const none of [undefined, null, {}, Buffer.alloc(0)]) expect((await run(none)).verdict).toBe('verified');
    for (const parsed of [{ a: 1 }, [], 'text', '', 0, false, new Uint8Array(0), new Date(0)]) expect((await run(parsed)).codes, String(parsed)).toEqual(['body_invalid']);
    for (const none of [undefined, {}]) {
      expect((await run(none, { 'content-length': '5' })).codes).toEqual(['body_invalid']);
      expect((await run(none, { 'transfer-encoding': 'chunked' })).codes).toEqual(['body_invalid']);
    }
    expect((await run(Buffer.alloc(0), { 'content-length': '5' })).codes).toEqual(['body_invalid']);
    expect((await run(Buffer.from('{}'), { 'content-encoding': 'gzip' })).codes).toEqual(['body_invalid']);
  });
  it('a signed body that is not a JSON object in UTF-8 is refused', async () => {
    for (const sent of ['[]', 'null', '1', '{', '\ufeff{}']) {
      expect(outcome(await w.send('POST', CHECKOUT, { key: a.agentKey, opId: a.opId, body: sent })), sent).toEqual(['invalid', ['body_invalid']]);
    }
  });
});

describe('a caller who does not hold the key', () => {
  let w; let a; let clock;
  beforeAll(async () => {
    clock = { now: Date.now() };
    w = await startKyaWorld({ clock: () => clock.now, limits: { key: { limit: 120, windowSec: 10 }, ip: { limit: 5000, windowSec: 10 } } });
    a = await w.onboard();
  });
  afterAll(() => w.close());

  it('cannot use up the key\'s limit: 120 forged requests, then the owner verifies', async () => {
    for (let i = 0; i < 120; i++) expect((await forge(w, a)).codes).toEqual(['signature_invalid']);
    expect((await w.send('GET', WHOAMI, { key: a.agentKey, opId: a.opId })).verdict).toBe('verified');
    expect(w.runtime.verifier.status().rateLimited).toBe(0);
  });
  it('the key\'s own holder is limited, and a limited request is answered 429 and not logged', async () => {
    clock.now += 20000;
    const before = (await w.stores.requests.listByRun(RUN)).length;
    const seen = [];
    for (let i = 0; i < 121; i++) seen.push(await w.send('GET', WHOAMI, { key: a.agentKey, opId: a.opId }));
    expect(seen.slice(0, 120).every(r => r.verdict === 'verified')).toBe(true);
    expect(seen[120]).toMatchObject({ status: 429, verdict: 'unverified', codes: ['rate_limited'] });
    expect(seen[120]).not.toHaveProperty('requestId');
    expect((await w.stores.requests.listByRun(RUN)).length).toBe(before + 120);
  });
  it('learns only signature_invalid about a revoked or rotated key, and is not logged under its run or key', async () => {
    clock.now += 20000;
    const b = await w.onboard({ rootLabel: 'root-n15', agentLabel: 'agent-key-n15', application: COMPANY });
    const next = testKey('agent-key-n15-next');
    const rotate = await w.send('POST', `/api/kya/agent/operators/${b.opId}/keys/${b.keyRef}/rotate`, { key: b.root, opId: b.opId, body: { newPublicKey: next.publicJwk, validTo: new Date(clock.now + 86400e3).toISOString(), overlapSec: 0 } });
    expect(rotate.codes).toEqual(['key_rotated']);
    clock.now += 2000;
    const check = async (code) => {
      const r = await forge(w, b);
      expect(outcome(r)).toEqual(['invalid', ['signature_invalid']]);
      expect(await rowOf(w, r)).toMatchObject({ keyRef: null, operatorId: null, agentId: null, runId: OTHER_RUN });
      const real = await forge(w, b, { run: null });
      expect(await rowOf(w, real)).toMatchObject({ keyRef: null, runId: null, simulated: false });
      const own = await w.send('GET', WHOAMI, { key: b.agentKey, opId: b.opId, run: OTHER_RUN });
      expect(own.codes).toEqual([code]);
      expect(await rowOf(w, own)).toMatchObject({ keyRef: b.keyRef, runId: RUN, simulated: true });
    };
    await check('key_rotated_out');
    await w.registry.revokeKeyByPlatform({ keyRef: b.keyRef, reasonCode: 'key_compromise_suspected', reviewer: REVIEWER });
    await check('key_revoked');
  });
  it('learns nothing from a wrong role either, and a forged application names nobody', async () => {
    const wrongRole = await w.send('POST', `/api/kya/agent/operators/${a.opId}/agents`, { key: { ...testKey('attacker-1'), keyid: a.agentKey.keyid }, opId: a.opId, body: { x: 1 } });
    expect(wrongRole.codes).toEqual(['signature_invalid']);
    const apply = await w.send('POST', '/api/kya/agent/operators/apply', { key: { ...testKey('attacker-1'), keyid: a.root.keyid }, opId: a.opId, run: OTHER_RUN, body: { rootKey: a.root.publicJwk } });
    expect(apply.codes).toEqual(['signature_invalid']);
    expect(await rowOf(w, apply)).toMatchObject({ keyRef: null, operatorId: null, runId: OTHER_RUN });
  });
});

describe('replay', () => {
  it('ten identical requests in parallel: exactly one verifies', async () => {
    const w = await startKyaWorld();
    try {
      const a = await w.onboard();
      const s = w.sign('GET', WHOAMI, { key: a.agentKey, opId: a.opId });
      const res = await Promise.all(Array.from({ length: 10 }, () => w.resend(s)));
      expect(res.filter(r => r.verdict === 'verified')).toHaveLength(1);
      expect(res.filter(r => r.codes.join() === 'replay' && r.verdict === 'invalid')).toHaveLength(9);
    } finally { await w.close(); }
  });
  it('accepted 5 s before `created`, the same bytes 60.5 s after it are a replay', async () => {
    const clock = { now: Date.parse('2026-12-21T12:00:00.000Z') };
    const w = await startKyaWorld({ clock: () => clock.now });
    try {
      const a = await w.onboard();
      const createdSec = clock.now / 1000 + 5;
      const s = w.sign('GET', WHOAMI, { key: a.agentKey, opId: a.opId, createdSec, lifetimeSec: 300 });
      expect((await w.resend(s)).verdict).toBe('verified');
      clock.now = createdSec * 1000 + 60500;
      expect((await w.resend(s)).codes).toEqual(['replay']);
    } finally { await w.close(); }
  });
  it('a request that waited past its window is refused, even if its nonce was forgotten meanwhile', async () => {
    const clock = { now: Date.parse('2026-12-21T12:00:00.000Z') };
    const nonces = new MemoryNonceStore({ clock: () => clock.now });
    let wait = null;
    const w = await startKyaWorld({ clock: () => clock.now, nonceStore: { claim: async (h, ttl) => { if (wait) await wait(); return nonces.claim(h, ttl); } } });
    try {
      const a = await w.onboard();
      const s = w.sign('GET', WHOAMI, { key: a.agentKey, opId: a.opId });
      expect((await w.resend(s)).verdict).toBe('verified');
      wait = async () => { clock.now += 71000; };
      expect((await w.resend(s)).verdict).toBe('invalid');
    } finally { await w.close(); }
  });
});

describe('standing that changes during a request', () => {
  let w; let a; let m; let atClaim = null; let atLock = null;
  beforeAll(async () => {
    const nonces = new MemoryNonceStore();
    const inner = createKeyedLock();
    const once = async (hook) => { if (hook) await hook(); };
    w = await startKyaWorld({
      nonceStore: { claim: async (h, ttl) => { const f = atClaim; atClaim = null; await once(f); return nonces.claim(h, ttl); } },
      lock: async (key, fn) => { const f = atLock; atLock = null; await once(f); return inner(key, fn); }
    });
  });
  afterAll(() => w.close());
  afterEach(() => { atClaim = null; atLock = null; });
  let n = 0;
  const fresh = async () => {
    n++;
    a = await w.onboard({ rootLabel: `root-n13-${n}`, agentLabel: `agent-key-n13-${n}` });
    expect(a.keyRes.codes).toEqual(['key_registered']);
    m = await w.mandateFor({ agentId: a.agentId, agentKey: a.agentKey, opId: a.opId, principalLabel: `principal-n13-${n}` });
    expect(m.codes).toEqual(['mandate_created']);
  };
  const revoke = () => w.registry.revokeKeyByPlatform({ keyRef: a.keyRef, reasonCode: 'key_compromise_suspected', reviewer: REVIEWER });
  const suspend = () => w.registry.suspendOperator({ operatorId: a.opId, reasonCode: 'abuse_reports', reviewer: REVIEWER });
  const retire = async () => { await w.stores.agents.update({ ...(await w.stores.agents.get(a.agentId)), status: 'retired' }); };
  const whoami = () => w.send('GET', WHOAMI, { key: a.agentKey, opId: a.opId });
  const checkout = () => w.send('POST', CHECKOUT, { key: a.agentKey, opId: a.opId, body: purchase(m.mandateId) });
  const spent = async () => (await w.stores.mandates.get(m.mandateId)).spentCents;

  it('a key revoked between the first key read and the nonce claim is refused, for whoami and for checkout', async () => {
    await fresh();
    atClaim = revoke;
    expect(outcome(await whoami())).toEqual(['invalid', ['key_revoked']]);
    await fresh();
    atClaim = revoke;
    expect(outcome(await checkout())).toEqual(['invalid', ['key_revoked']]);
    expect(await spent()).toBe(0);
  });
  it('a checkout waiting for the mandate lock sees a revoked key, a suspended operator and a retired agent', async () => {
    for (const [change, expected] of [[revoke, ['invalid', ['key_revoked']]], [suspend, ['unverified', ['operator_suspended']]], [retire, ['unverified', ['agent_not_active']]]]) {
      await fresh();
      atLock = change;
      const r = await checkout();
      expect(outcome(r)).toEqual(expected);
      expect(await rowOf(w, r)).toMatchObject({ reservationId: null, mandateId: m.mandateId });
      expect(await spent()).toBe(0);
    }
  });
  it('a restricted operator keeps buying: the info code stays on the verdict and never reaches reserve as a refusal', async () => {
    await fresh();
    atLock = () => w.registry.restrictOperator({ operatorId: a.opId, reasonCode: 'verification_failures', reviewer: REVIEWER });
    expect(outcome(await checkout())).toEqual(['verified', ['operator_restricted', 'reservation_ok']]);
    expect(outcome(await checkout())).toEqual(['verified', ['operator_restricted', 'reservation_existing']]);
    const register = await w.send('POST', `/api/kya/agent/operators/${a.opId}/agents`, { key: a.root, opId: a.opId, body: { agentRef: 'ref_restricted', purpose: 'shopping', categories: ['home'] } });
    expect(outcome(register)).toEqual(['unverified', ['operator_restricted_route']]);
  });
  it('a status outside the known ones never counts as good standing', async () => {
    await fresh();
    const op = await w.stores.operators.get(a.opId);
    await w.stores.operators.update({ ...op, status: 'Active' });
    expect(outcome(await whoami())).toEqual(['unverified', ['operator_not_active']]);
    await w.stores.operators.update({ ...op, status: null });
    expect(outcome(await whoami())).toEqual(['unverified', ['operator_not_active']]);
  });
  it('applying again with a revoked root key or as a suspended operator does not verify', async () => {
    await fresh();
    const again = () => w.resend(w.sign('POST', '/api/kya/agent/operators/apply', { key: a.root, opId: a.opId, body: JSON.parse(a.applied.sent.bytes) }));
    expect(outcome(await again())).toEqual(['verified', ['operator_exists']]);
    await suspend();
    expect(outcome(await again())).toEqual(['unverified', ['operator_suspended']]);
    await w.registry.revokeKeyByPlatform({ keyRef: (await w.stores.operators.get(a.opId)).rootKeyRef, reasonCode: 'key_compromise_suspected', reviewer: REVIEWER });
    expect(outcome(await again())).toEqual(['invalid', ['key_revoked']]);
  });
});

describe('a store or service that fails or answers nonsense never ends in verified', () => {
  let w; let a; let m; let v;
  beforeAll(async () => { w = await startKyaWorld(); a = await w.onboard(); m = await w.mandateFor(a); v = w.runtime.verifier; });
  afterAll(() => w.close());
  const secret = 'BYR-SECRETSECRET 10.0.0.1';
  const boom = async () => { throw new Error(secret); };
  const whoami = () => w.send('GET', WHOAMI, { key: a.agentKey, opId: a.opId });
  const checkout = (ref) => w.send('POST', CHECKOUT, { key: a.agentKey, opId: a.opId, body: purchase(m.mandateId, ref) });
  /** Runs fn with verifier members replaced. */
  const swapped = async (members, fn) => {
    const saved = Object.fromEntries(Object.keys(members).map(k => [k, v[k]]));
    Object.assign(v, members);
    try { return await fn(); } finally { Object.assign(v, saved); }
  };

  it('nonce store', async () => {
    for (const answer of [undefined, null, true, 'OK', 'CLAIMED', 'unavailable']) {
      expect(outcome(await swapped({ nonceStore: { claim: async () => answer } }, whoami)), String(answer)).toEqual(['unverified', ['replay_check_unavailable']]);
    }
    expect((await swapped({ nonceStore: { claim: boom } }, whoami)).verdict).toBe('unverified');
    expect((await swapped({ nonceStore: null }, whoami)).verdict).toBe('unverified');
  });
  it('key, agent and operator reads', async () => {
    for (const table of ['keys', 'agents', 'operators']) {
      const r = await swapped({ stores: { ...w.stores, [table]: { get: boom } } }, whoami);
      expect(outcome(r), table).toEqual(['unverified', ['dependency_unavailable']]);
      expect(JSON.stringify(r)).not.toContain('SECRET');
    }
    expect(w.logs.join(' ')).not.toContain('SECRET');
    for (const table of ['agents', 'operators']) expect((await swapped({ stores: { ...w.stores, [table]: { get: async () => null } } }, whoami)).verdict, table).toBe('unverified');
  });
  it('a service answer without its success code', async () => {
    for (const answer of [undefined, null, {}, { codes: [] }, { codes: null }, { codes: 'reservation_ok' }, { codes: ['operator_restricted'] }, { codes: ['mandate_created'] }, { codes: ['no_such_code'] }]) {
      const r = await swapped({ mandates: { reserve: async () => answer } }, () => checkout('chk_ref_0002'));
      expect(outcome(r), JSON.stringify(answer)).toEqual(['unverified', expect.arrayContaining(['dependency_unavailable'])]);
    }
    const revoked = await swapped({ mandates: { revokeByPrincipal: async () => ({ codes: [] }) } }, () => w.revokeMandate(m));
    expect(revoked.verdict).toBe('unverified');
  });
  it('rate limiter: only an explicit true lets a request through', async () => {
    for (const answer of [{}, { allowed: 'yes' }, undefined]) expect((await swapped({ rateLimiter: { hit: async () => answer } }, whoami)).verdict, JSON.stringify(answer)).toBe('unverified');
    expect(await swapped({ rateLimiter: { hit: boom } }, whoami)).toMatchObject({ status: 500, verdict: 'unverified', codes: ['dependency_unavailable'] });
  });
  it('an unreadable clock', async () => {
    const s = w.sign('GET', WHOAMI, { key: a.agentKey, opId: a.opId });
    expect((await swapped({ clock: () => NaN }, () => w.resend(s))).verdict).toBe('unverified');
  });
  it('a failing request log or publisher is counted and does not change the answer', async () => {
    const before = v.status().logFailed;
    expect((await swapped({ stores: { ...w.stores, requests: { put: boom } }, publisher: { publishRequest: () => { throw new Error(secret); } } }, whoami)).verdict).toBe('verified');
    expect(v.status().logFailed).toBe(before + 1);
  });
  it('an unknown route throws; ids in the path must have their form', async () => {
    await expect(v.handle({ route: 'constructor', request: {} })).rejects.toThrow(/route_unknown/);
    const r = await w.send('POST', '/api/kya/agent/operators/BYR-ABCDEFGHIJ/agents', { key: a.root, opId: a.opId, body: {} });
    expect(r.codes).toEqual(['target_uri_invalid']);
    const other = await w.send('POST', '/api/kya/agent/operators/KOP-AAAAAAAAAAAAAAAA/agents', { key: a.root, opId: a.opId, body: { x: 1 } });
    expect(outcome(other)).toEqual(['invalid', ['operator_mismatch']]);
  });
  it('another principal\'s revocation statement is logged without agent, operator or mandate', async () => {
    const stranger = testKey('principal-stranger');
    const { credentialId } = await w.principals.enroll({ principalId: 'BYR-STRANGERAA', publicJwk: stranger.publicJwk, runId: RUN, simulated: true });
    const r = await w.revokeMandate({ mandateId: m.mandateId, credentialId, principalKey: stranger });
    expect(r.codes).toEqual(['statement_invalid']);
    expect(await rowOf(w, r)).toMatchObject({ agentId: null, operatorId: null, mandateId: null, ref: null });
    expect(w.produced.find(e => e.value.requestId === r.requestId).value).toMatchObject({ agentId: null, operatorId: null, mandateId: null });
    const own = await w.revokeMandate(m);
    expect(await rowOf(w, own)).toMatchObject({ agentId: a.agentId, operatorId: a.opId, mandateId: m.mandateId });
  });
});

describe('the router', () => {
  async function serve(options, fn) {
    const app = express();
    app.use('/api/kya/agent', createKyaIngressRouter(options));
    const server = app.listen(0, '127.0.0.1');
    await new Promise(r => server.once('listening', r));
    try {
      return await fn((path, method = 'GET') => new Promise((resolve, reject) => {
        http.request({ host: '127.0.0.1', port: server.address().port, path, method }, (res) => { let d = ''; res.on('data', (c) => { d += c; }); res.on('end', () => resolve([res.statusCode, d])); }).on('error', reject).end();
      }));
    } finally { await new Promise(r => server.close(r)); }
  }
  const json = ([status, d]) => [status, JSON.parse(d)];

  it('is off unless KYA_INGRESS_ENABLED is exactly true', async () => {
    for (const v of [undefined, '', 'TRUE', '1', 'yes', true]) expect(ingressEnabled({ KYA_INGRESS_ENABLED: v })).toBe(false);
    expect(ingressEnabled({ KYA_INGRESS_ENABLED: 'true' })).toBe(true);
    await serve({ getRuntime: () => null, enabled: () => false }, async (get) => {
      expect(json(await get(WHOAMI))).toEqual([404, { verdict: 'unverified', codes: ['ingress_disabled'] }]);
    });
  });
  it('without a verifier it answers 503 with the code', async () => {
    const off = [[() => null, 'kya_unavailable'], [() => ({ coreStatus: { reason: 'hash_key_missing' } }), 'hash_key_missing'], [() => { throw new Error('BYR-X'); }, 'kya_unavailable']];
    for (const [getRuntime, code] of off) {
      await serve({ getRuntime, enabled: () => true }, async (get) => expect(json(await get(WHOAMI))).toEqual([503, { verdict: 'unverified', codes: [code] }]));
    }
  });
  it('unknown routes, unreadable paths and thrown errors are answered with codes only', async () => {
    const errors = [];
    const runtime = { verifier: { handle: async () => { throw Object.assign(new Error('BYR-X at /srv/app'), { code: 'E_X' }); } } };
    await serve({ getRuntime: () => runtime, enabled: () => true, onError: (c) => { errors.push(c); throw new Error('logger down'); } }, async (get) => {
      expect(json(await get('/api/kya/agent/nope'))).toEqual([404, { verdict: 'unverified', codes: ['route_unknown'] }]);
      expect(json(await get('/api/kya/agent/operators/%zz/agents', 'POST'))).toEqual([400, { verdict: 'invalid', codes: ['target_uri_invalid'] }]);
      expect(json(await get(WHOAMI))).toEqual([500, { verdict: 'unverified', codes: ['dependency_unavailable'] }]);
    });
    expect(errors).toEqual(['E_X']);
  });
});
