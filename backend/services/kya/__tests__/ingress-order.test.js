// plan K1 Task 8 (N1, N12, N13, N15, body bytes): the order of the ingress checks and what each step may give away or let
// through — body bytes, who can use up a key's limit, what a caller without the key learns, revocations that land in the
// middle of a request, parallel replays, stores that fail or answer nonsense, and the router's codes-only errors.
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import http from 'http';
import { gzipSync } from 'zlib';
import express from 'express';
import { testKey } from '../../../agents/core/agent-identity/__tests__/helpers.js';
import { createKeyedLock } from '../keyed-lock.js';
import { KYA_TABLES } from '../tables.js';
import { createKyaIngressRouter, ingressEnabled, ingressStatus } from '../ingress.js';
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
  it('copies of one captured request never charge the key\'s limit and name the key only as a claim', async () => {
    const now = Date.now();
    const w = await startKyaWorld({ clock: () => now, limits: { key: { limit: 120, windowSec: 10 }, ip: { limit: 5000, windowSec: 10 } } });
    try {
      const a = await w.onboard();
      const captured = w.sign('GET', WHOAMI, { key: a.agentKey, opId: a.opId });
      expect((await w.resend(captured)).verdict).toBe('verified');
      const copy = { ...captured, headers: { ...captured.headers, 'x-kya-sim-run': OTHER_RUN } };
      let last;
      for (let i = 0; i < 125; i++) { last = await w.resend(copy); expect(outcome(last)).toEqual(['invalid', ['replay']]); }
      const claimOnly = { keyRef: null, operatorId: null, agentId: null, runId: OTHER_RUN, simulated: true };
      expect(await rowOf(w, last)).toMatchObject({ keyId: a.agentKey.keyid, ...claimOnly });
      const event = w.produced.find(e => e.value.requestId === last.requestId).value;
      expect(event).toMatchObject({ operatorId: null, agentId: null, runId: OTHER_RUN });
      const { 'x-kya-sim-run': _run, ...untagged } = captured.headers;
      expect(await rowOf(w, await w.resend({ ...captured, headers: untagged }))).toMatchObject({ keyRef: null, runId: null, simulated: false });
      // the owner has used 1 of 120: the rest of its limit is still its own, and then it ends
      const own = [];
      for (let i = 0; i < 120; i++) own.push((await w.send('GET', WHOAMI, { key: a.agentKey, opId: a.opId })).status);
      expect(own).toEqual([...Array(119).fill(200), 429]);
    } finally { await w.close(); }
  });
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
      expect(await rowOf(w, r)).toMatchObject({ reservationId: null, mandateId: m.mandateId, agentId: a.agentId, operatorId: a.opId });
      expect(await spent()).toBe(0);
    }
  });
  it('a checkout whose reads fail in the lock is logged with the ids on its key; a copy of it still names nobody', async () => {
    await fresh();
    const real = w.db.getById;
    atLock = () => { w.db.getById = async (t, ...rest) => { if (t === 'kya_operators') throw new Error('down'); return real(t, ...rest); }; };
    const r = await checkout();
    w.db.getById = real;
    expect(outcome(r)).toEqual(['unverified', ['dependency_unavailable']]);
    expect(await rowOf(w, r)).toMatchObject({ agentId: a.agentId, operatorId: a.opId, keyRef: a.keyRef, reservationId: null });
    const copy = await w.resend(r.sent);
    expect(outcome(copy)).toEqual(['invalid', ['replay']]);
    expect(await rowOf(w, copy)).toMatchObject({ agentId: null, operatorId: null, keyRef: null });
    const forged = await w.send('POST', CHECKOUT, { key: { ...testKey('attacker-1'), keyid: a.agentKey.keyid }, opId: a.opId, body: purchase(m.mandateId) });
    expect(forged.codes).toEqual(['signature_invalid']);
    expect(await rowOf(w, forged)).toMatchObject({ agentId: null, operatorId: null, keyRef: null });
    expect(await spent()).toBe(0);
  });
  it('the same on a route without a lock: whoami with a failing operator read names both, its replay neither', async () => {
    await fresh();
    const real = w.db.getById;
    w.db.getById = async (t, ...rest) => { if (t === 'kya_operators') throw new Error('down'); return real(t, ...rest); };
    let r; try { r = await whoami(); } finally { w.db.getById = real; }
    expect(outcome(r)).toEqual(['unverified', ['dependency_unavailable']]);
    expect(await rowOf(w, r)).toMatchObject({ agentId: a.agentId, operatorId: a.opId, keyRef: a.keyRef });
    const copy = await w.resend(r.sent);
    expect(outcome(copy)).toEqual(['invalid', ['replay']]);
    expect(await rowOf(w, copy)).toMatchObject({ agentId: null, operatorId: null, keyRef: null });
  });
  it('without a claim of the nonce a checkout names nobody', async () => {
    await fresh();
    atClaim = () => { throw new Error('down'); };
    const r = await checkout();
    expect(outcome(r)).toEqual(['unverified', ['dependency_unavailable']]);
    expect(await rowOf(w, r)).toMatchObject({ agentId: null, operatorId: null, keyRef: null });
  });
  it('a checkout of a caller in bad standing is refused for that, whatever its body or mandate', async () => {
    await fresh();
    const send = (body) => w.send('POST', CHECKOUT, { key: a.agentKey, opId: a.opId, body });
    const bodies = () => [{ nonsense: 1 }, purchase('KMD-AAAAAAAAAAAAAAAA'), { ...purchase(m.mandateId), amountCents: 99999999 }];
    expect(outcome(await send(bodies()[0]))[1]).toEqual(['body_invalid']);
    expect(outcome(await send(bodies()[1]))[1]).toEqual(['mandate_not_found']);
    await suspend();
    for (const body of bodies()) expect(outcome(await send(body))).toEqual(['unverified', ['operator_suspended']]);
    expect(await spent()).toBe(0);
  });
  it('a checkout reads key, agent and operator once after the claim, beside the mandate', async () => {
    await fresh();
    const real = w.db.getById; const reads = [];
    w.db.getById = (t, ...rest) => { reads.push(t); return real(t, ...rest); };
    try { expect(outcome(await checkout())[1]).toEqual(['reservation_ok']); } finally { w.db.getById = real; }
    expect(reads.filter(t => t !== 'kya_principal_credentials').sort()).toEqual(['kya_agents', 'kya_keys', 'kya_keys', 'kya_mandates', 'kya_operators']);
    expect(reads.at(-1)).toBe('kya_principal_credentials');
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
  it('an agent that belongs to another operator than its key is refused', async () => {
    await fresh();
    await w.stores.agents.update({ ...(await w.stores.agents.get(a.agentId)), operatorId: 'KOP-AAAAAAAAAAAAAAAA' });
    expect(outcome(await whoami())).toEqual(['invalid', ['agent_mismatch']]);
    expect(outcome(await checkout())).toEqual(['invalid', ['agent_mismatch']]);
    expect(await spent()).toBe(0);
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

describe('a checkout reads standing and mandate in one statement, or in parallel', () => {
  const NONE = 'KMD-AAAAAAAAAAAAAAAA';
  const change = (store, id, over) => (w) => async (a, m) => { const s = w.stores[store]; await s.update({ ...(await s.get(id(a, m))), ...over }); };
  const remove = (store, id) => (w) => (a, m) => w.stores[store].delete(id(a, m));
  const keyId = (a) => a.agentKey.keyid; const agentId = (a) => a.agentId; const opId = (a) => a.opId; const mandateId = (_a, m) => m.mandateId; const credentialId = (_a, m) => m.credentialId;
  const past = '2020-01-01T00:00:00.000Z';
  const CASES = [
    ['active', null, 'verified', ['reservation_ok']],
    ['key revoked', change('keys', keyId, { status: 'revoked', revokedAt: past }), 'invalid', ['key_revoked']],
    ['key expired', change('keys', keyId, { validTo: past }), 'invalid', ['key_expired']],
    ['key missing', remove('keys', keyId), 'unverified', ['unknown_key']],
    ['key of another role', change('keys', keyId, { role: 'operator_root' }), 'invalid', ['key_role_mismatch']],
    ['agent retired', change('agents', agentId, { status: 'retired' }), 'unverified', ['agent_not_active']],
    ['agent missing', remove('agents', agentId), 'unverified', ['agent_not_active']],
    ['agent of another operator', change('agents', agentId, { operatorId: 'KOP-AAAAAAAAAAAAAAAA' }), 'invalid', ['agent_mismatch']],
    ['operator suspended', change('operators', opId, { status: 'suspended' }), 'unverified', ['operator_suspended']],
    ['operator restricted', change('operators', opId, { status: 'restricted' }), 'verified', ['operator_restricted', 'reservation_ok']],
    ['operator missing', remove('operators', opId), 'unverified', ['operator_not_active']],
    ['mandate revoked', change('mandates', mandateId, { status: 'revoked' }), 'invalid', ['mandate_revoked']],
    ['mandate expired', change('mandates', mandateId, { expiresAt: past }), 'invalid', ['mandate_expired']],
    ['mandate missing', remove('mandates', mandateId), 'invalid', ['mandate_not_found']],
    ['mandate of another agent', change('mandates', mandateId, { agentId: 'KAG-AAAAAAAAAAAAAAAA' }), 'invalid', ['mandate_agent_mismatch']],
    ['mandate of another operator', change('mandates', mandateId, { operatorId: 'KOP-AAAAAAAAAAAAAAAA' }), 'invalid', ['mandate_agent_mismatch']],
    ['credential revoked', change('credentials', credentialId, { status: 'revoked' }), 'invalid', ['credential_revoked']]
  ];
  /** A world whose next checkout runs `hook` once it holds the mandate lock, before its reads. */
  const lockWorld = async (options = {}) => {
    const inner = createKeyedLock(); const at = { hook: null };
    const w = await startKyaWorld({ ...options, lock: (key, fn) => inner(key, async () => { const f = at.hook; at.hook = null; await f?.(); return fn(); }) });
    return { w, at, inner };
  };
  const buy = (w, a, id, ref) => w.send('POST', CHECKOUT, { key: a.agentKey, opId: a.opId, body: purchase(id, ref) });

  for (const statements of [[], null]) {
    it(`${statements ? 'one statement' : 'parallel reads'}: each state has its verdict, and only an accepted checkout reserves`, async () => {
      const { w, at } = await lockWorld({ statements });
      try {
        for (const [i, [name, mutate, verdict, codes]] of CASES.entries()) {
          const a = await w.onboard({ rootLabel: `root-one-${i}`, agentLabel: `agent-key-one-${i}` });
          const m = await w.mandateFor({ ...a, principalLabel: `principal-one-${i}` });
          at.hook = mutate ? () => mutate(w)(a, m) : null;
          if (statements) statements.length = 0;
          const r = await buy(w, a, m.mandateId);
          expect(outcome(r), name).toEqual([verdict, codes]);
          expect(await rowOf(w, r), name).toMatchObject({ agentId: a.agentId, operatorId: a.opId });
          expect((await w.stores.mandates.get(m.mandateId))?.spentCents ?? 0, name).toBe(verdict === 'verified' ? 100 : 0);
          if (statements) expect(statements.length, name).toBe(1);
        }
      } finally { await w.close(); }
    });
  }
  it('a caller in bad standing is told that, never whether the mandate exists', async () => {
    const w = await startKyaWorld({ statements: [] });
    try {
      const a = await w.onboard(); const m = await w.mandateFor(a);
      await w.registry.suspendOperator({ operatorId: a.opId, reasonCode: 'abuse_reports', reviewer: REVIEWER });
      for (const id of [m.mandateId, NONE]) expect(outcome(await buy(w, a, id))).toEqual(['unverified', ['operator_suspended']]);
    } finally { await w.close(); }
  });
  it('the statement names four tables, holds no value, runs once in the lock, and only the credential is read after it', async () => {
    const statements = [];
    const { w, at, inner } = await lockWorld({ statements });
    try {
      const a = await w.onboard(); const m = await w.mandateFor(a);
      const order = [];
      const { raw, getById, update } = w.db;
      w.db.raw = (...args) => { order.push(`statement:${inner.size()}`); return raw(...args); };
      w.db.update = (t, ...rest) => { order.push(`update:${t}`); return update(t, ...rest); };
      at.hook = () => { w.db.getById = (t, ...rest) => { order.push(t); return getById(t, ...rest); }; };
      expect((await buy(w, a, m.mandateId)).codes).toEqual(['reservation_ok']);
      expect(order).toEqual(['statement:1', 'kya_principal_credentials', 'update:kya_mandates']);
      expect(statements).toHaveLength(1);
      expect([...statements[0].sql.matchAll(/FROM (\w+) WHERE (\w+) = \?/g)].map(x => [x[1], x[2]])).toEqual(['kya_keys', 'kya_agents', 'kya_operators', 'kya_mandates'].map(t => [t, KYA_TABLES[t]]));
      expect(statements[0].params).toEqual([a.agentKey.keyid, a.agentId, a.opId, m.mandateId]);
      for (const value of statements[0].params) expect(statements[0].sql).not.toContain(value);
    } finally { await w.close(); }
  });
  it('a statement that fails is an error, not a reason to read another way', async () => {
    const { w, at } = await lockWorld({ statements: [] });
    try {
      const a = await w.onboard(); const m = await w.mandateFor(a);
      const { raw, getById } = w.db; const reads = [];
      at.hook = () => { w.db.getById = (t, ...rest) => { reads.push(t); return getById(t, ...rest); }; };
      w.db.raw = async () => { throw Object.assign(new Error('BYR-SECRETSECRET'), { code: '42P01' }); };
      const r = await buy(w, a, m.mandateId);
      Object.assign(w.db, { raw, getById });
      expect(outcome(r)).toEqual(['unverified', ['dependency_unavailable']]);
      expect(reads).toEqual([]);
      expect(w.runtime.verifier.status().lastFailureCode).toBe('42P01');
      expect(await rowOf(w, r)).toMatchObject({ agentId: a.agentId, operatorId: a.opId });
      expect((await w.stores.mandates.get(m.mandateId)).spentCents).toBe(0);
    } finally { await w.close(); }
  });
  it('a hanging statement frees the lock after the timeout', async () => {
    const { w, inner } = await lockWorld({ statements: [], readTimeoutMs: 40 });
    try {
      const a = await w.onboard(); const m = await w.mandateFor(a);
      const { raw } = w.db;
      w.db.raw = () => new Promise(() => {});
      expect(outcome(await buy(w, a, m.mandateId))).toEqual(['unverified', ['dependency_unavailable']]);
      expect(w.runtime.verifier.status().lastFailureCode).toBe('kya_store_timeout');
      expect(inner.size()).toBe(0);
      w.db.raw = raw;
      expect((await buy(w, a, m.mandateId, 'chk_ref_0002')).codes).toEqual(['reservation_ok']);
      expect((await w.revokeMandate(m)).codes).toEqual(['mandate_revoked_now']);
      expect((await buy(w, a, m.mandateId, 'chk_ref_0003')).codes).toEqual(['mandate_revoked']);
    } finally { await w.close(); }
  });
  it('parallel checkouts with the statement never pass the cap', async () => {
    const w = await startKyaWorld({ statements: [] });
    try {
      const a = await w.onboard(); const m = await w.mandateFor(a);
      const res = await Promise.all(Array.from({ length: 15 }, (_, i) => buy(w, a, m.mandateId, `chk_race_${String(i).padStart(4, '0')}`)));
      expect(res.filter(r => r.verdict === 'verified')).toHaveLength(10);
      expect((await w.stores.mandates.get(m.mandateId)).spentCents).toBe(1000);
    } finally { await w.close(); }
  });
});

describe('a store that never answers', () => {
  const hang = () => new Promise(() => {});
  /** db member `op` hangs from now on for `table`; returns the undo. */
  const hangOn = (w, op, table) => { const real = w.db[op]; w.db[op] = (t, ...rest) => (t === table ? hang() : real(t, ...rest)); return () => { w.db[op] = real; }; };

  it('a hanging read inside recheck frees the mandate lock: the next checkout and the revocation succeed', async () => {
    let atLock = null;
    const inner = createKeyedLock();
    const w = await startKyaWorld({ readTimeoutMs: 40, lock: (key, fn) => inner(key, () => { atLock?.(); atLock = null; return fn(); }) });
    try {
      const a = await w.onboard();
      const m = await w.mandateFor(a);
      const checkout = (ref) => w.send('POST', CHECKOUT, { key: a.agentKey, opId: a.opId, body: purchase(m.mandateId, ref) });
      let undo;
      atLock = () => { undo = hangOn(w, 'getById', 'kya_operators'); };
      const stuck = checkout('chk_ref_0001');
      expect(outcome(await stuck)).toEqual(['unverified', ['dependency_unavailable']]);
      undo();
      expect(w.runtime.verifier.status().lastFailureCode).toBe('kya_store_timeout');
      expect(inner.size()).toBe(0);
      expect((await checkout('chk_ref_0002')).codes).toEqual(['reservation_ok']);
      expect((await w.stores.mandates.get(m.mandateId)).spentCents).toBe(100);
      expect((await w.revokeMandate(m)).codes).toEqual(['mandate_revoked_now']);
    } finally { await w.close(); }
  });
  it('a request log that never answers, or fails late, does not withhold the answer', async () => {
    const w = await startKyaWorld({ logTimeoutMs: 30 });
    const unhandled = [];
    const seen = (e) => unhandled.push(e);
    process.on('unhandledRejection', seen);
    try {
      const a = await w.onboard();
      const whoami = () => w.send('GET', WHOAMI, { key: a.agentKey, opId: a.opId });
      const undo = hangOn(w, 'insert', 'kya_requests');
      expect((await whoami()).verdict).toBe('verified');
      undo();
      const real = w.db.insert;
      w.db.insert = (t, ...rest) => (t === 'kya_requests' ? new Promise((_, rej) => { setTimeout(() => rej(new Error('late')), 60); }) : real(t, ...rest));
      expect((await whoami()).verdict).toBe('verified');
      await new Promise(r => setTimeout(r, 80));
      expect(w.runtime.verifier.status()).toMatchObject({ logFailed: 2, lastFailureCode: 'kya_log_timeout' });
      expect(unhandled).toEqual([]);
    } finally { process.off('unhandledRejection', seen); await w.close(); }
  });
});

describe('the IP limit', () => {
  it('counts one IPv6 /64 as one caller, whatever the spelling, and an IPv4-mapped address as its IPv4', async () => {
    const w = await startKyaWorld();
    const hits = [];
    w.runtime.verifier.rateLimiter = { hit: async (kind, hash) => { hits.push(hash); return { allowed: false }; } };
    try {
      const bucketOf = async (remoteAddress) => { await w.runtime.verifier.handle({ route: 'whoami', request: { remoteAddress } }); return hits.pop(); };
      const net = await bucketOf('2001:db8:0:1::1');
      for (const same of ['2001:db8:0:1:ffff:ffff:ffff:ffff', '2001:0db8:0000:0001:0000:0000:0000:0001', '2001:DB8:0:1::2', '2001:db8:0:1::1%en0', '2001:db8:0:1::1.2.3.4']) expect(await bucketOf(same), same).toBe(net);
      for (const other of ['2001:db8:0:2::1', '2001:db8::1', '::1', '1.2.3.4']) expect(await bucketOf(other), other).not.toBe(net);
      const v4 = await bucketOf('1.2.3.4');
      for (const same of ['::ffff:1.2.3.4', '::FFFF:102:304', '0:0:0:0:0:ffff:0102:0304']) expect(await bucketOf(same), same).toBe(v4);
      expect(await bucketOf('::ffff:1.2.3.5')).not.toBe(v4);
      expect(await bucketOf('::1.2.3.4')).not.toBe(v4);
      const none = await bucketOf(undefined);
      for (const same of [null, '', 'not-an-ip', 7]) expect(await bucketOf(same), String(same)).toBe(none);
    } finally { await w.close(); }
  });
  it('a body the parser refuses never reaches the verifier: it is counted as bodyRefused', async () => {
    const w = await startKyaWorld();
    try {
      const a = await w.onboard();
      const before = ingressStatus().bodyRefused;
      const handled = w.runtime.verifier.status().handled;
      const big = w.sign('POST', CHECKOUT, { key: a.agentKey, opId: a.opId, body: 'x'.repeat(20000) });
      expect((await w.resend(big)).status).toBe(413);
      const s = w.sign('POST', CHECKOUT, { key: a.agentKey, opId: a.opId, body: '{}' });
      expect((await w.resend({ ...s, headers: { ...s.headers, 'content-encoding': 'gzip' }, bytes: gzipSync('{}') })).status).toBe(400);
      expect(ingressStatus()).toEqual({ bodyRefused: before + 2 });
      expect(w.runtime.verifier.status().handled).toBe(handled);
    } finally { await w.close(); }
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
    // without an answer nobody knows whether this is a copy: the key stays a claim
    const unknown = await swapped({ nonceStore: { claim: async () => 'unavailable' } }, whoami);
    expect(await rowOf(w, unknown)).toMatchObject({ keyId: a.agentKey.keyid, keyRef: null });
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
