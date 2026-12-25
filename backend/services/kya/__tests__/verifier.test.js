// plan K1 Task 8 (R2-R5): the ingress verifier end to end over loopback HTTP — every K1 attack is refused, every benign
// lookalike verifies, replay needs the nonce store (unavailable -> unverified, never verified), the request log and the
// kya.requests events carry ids and codes only.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { testKey } from '../../../agents/core/agent-identity/__tests__/helpers.js';
import { REQUEST_EVENT_KEYS, REGISTRY_EVENT_KEYS } from '../events.js';
import { STORE_FIELDS } from '../stores.js';
import { CLAIM_AND_COUNT, RedisNonceStore } from '../nonce-store.js';
import { keyRefFor, operatorIdFor } from '../ids.js';
import { startKyaWorld, RUN } from './helpers/kya-world.js';

let w; let a;
beforeAll(async () => { w = await startKyaWorld(); a = await w.onboard(); });
afterAll(() => w.close());
const whoami = (o = {}) => w.send('GET', '/api/kya/agent/whoami', { key: a.agentKey, opId: a.opId, ...o });

describe('onboarding through the ingress', () => {
  it('apply is proof of possession and leaves the operator pending until an analyst activates it', async () => {
    expect(a.applied.verdict).toBe('verified');
    expect(a.applied.codes).toEqual(['operator_pending']);
    expect(a.agentRes.codes).toEqual(['agent_registered']);
    expect(a.keyRes.codes).toEqual(['key_registered']);
    const root2 = testKey('root-2');
    const op2 = operatorIdFor(root2.keyid);
    await w.send('POST', '/api/kya/agent/operators/apply', { key: root2, opId: op2, body: { legalName: 'Bluefin Shopping Assistants Inc', country: 'US', registryNumber: 'SR-100102', contactDomain: 'bluefin-assist.test', rootKey: root2.publicJwk } });
    const r = await w.send('POST', `/api/kya/agent/operators/${op2}/agents`, { key: root2, opId: op2, body: { agentRef: 'ref_pending01', purpose: 'shopping', categories: ['home'] } });
    expect(r.verdict).toBe('unverified');
    expect(r.codes).toEqual(['key_not_active']);
  });
  it('apply signed by a different key than the body names is refused', async () => {
    const root3 = testKey('root-3');
    const r = await w.send('POST', '/api/kya/agent/operators/apply', { key: testKey('root-4'), opId: operatorIdFor(root3.keyid), body: { legalName: 'x ltd', country: 'GB', registryNumber: 'SR-100101', contactDomain: 'northwind-agents.test', rootKey: root3.publicJwk } });
    expect(r.codes).toEqual(['keyid_mismatch']);
  });
});

describe('the cryptographic floor (K1 attacks)', () => {
  it('a valid request verifies; its exact bytes sent again are a replay', async () => {
    const r = await whoami();
    expect(r.verdict).toBe('verified');
    const again = await w.resend(r.sent);
    expect(again.verdict).toBe('invalid');
    expect(again.codes).toEqual(['replay']);
  });
  it('forged, wrong key, impersonation of a known key id, unregistered agent', async () => {
    const forged = await whoami({ mutate: (h) => ({ ...h, signature: `sig1=:${Buffer.alloc(64, 7).toString('base64')}:` }) });
    expect([forged.verdict, forged.codes]).toEqual(['invalid', ['signature_invalid']]);
    const impostor = testKey('attacker-1');
    const imp = await w.send('GET', '/api/kya/agent/whoami', { key: { ...impostor, keyid: a.agentKey.keyid }, opId: a.opId });
    expect([imp.verdict, imp.codes]).toEqual(['invalid', ['signature_invalid']]);
    const stranger = await w.send('GET', '/api/kya/agent/whoami', { key: impostor, opId: a.opId });
    expect([stranger.verdict, stranger.codes]).toEqual(['unverified', ['unknown_key']]);
  });
  it('clock skew outside the window is invalid; inside the window (-50 s, +4 s) verifies', async () => {
    const now = Math.floor(Date.now() / 1000);
    expect((await whoami({ createdSec: now - 120 })).codes).toEqual(['created_too_old', 'signature_expired']);
    expect((await whoami({ createdSec: now + 30 })).codes).toEqual(['created_in_future']);
    const key = await w.stores.keys.get(a.agentKey.keyid);
    await w.stores.keys.update({ ...key, validFrom: new Date(Date.parse(key.validFrom) - 120e3).toISOString() });
    expect((await whoami({ createdSec: now - 50 })).verdict).toBe('verified');
    expect((await whoami({ createdSec: now + 4 })).verdict).toBe('verified');
  });
  it('header smuggling, algorithm confusion and a component set without the digest', async () => {
    const dup = await whoami({ mutate: (h) => ({ ...h, 'signature-input': [h['signature-input'], h['signature-input']] }) });
    expect(dup.codes).toEqual(['header_duplicated']);
    const alg = await whoami({ mutate: (h) => ({ ...h, 'signature-input': h['signature-input'].replace('alg="ed25519"', 'alg="hmac-sha512"') }) });
    expect(alg.codes).toEqual(['alg_unsupported']);
    const r = await w.send('POST', '/api/kya/agent/checkout', { key: a.agentKey, opId: a.opId, body: { x: 1 }, mutate: (h) => ({ ...h, 'signature-input': h['signature-input'].replace(' "content-digest"', '') }) });
    expect(r.codes).toEqual(['components_invalid']);
  });
  it('an oversize body is refused before the verifier (413, codes only, not logged)', async () => {
    const before = (await w.stores.requests.listByRun(RUN)).length;
    const r = await w.send('POST', '/api/kya/agent/checkout', { key: a.agentKey, opId: a.opId, body: 'x'.repeat(20000) });
    expect([r.status, r.codes]).toEqual([413, ['body_too_large']]);
    expect((await w.stores.requests.listByRun(RUN)).length).toBe(before);
  });
  it('Signature-Agent must name the key owner\'s directory', async () => {
    const r = await whoami({ mutate: (h) => ({ ...h, 'signature-agent': '"http://evil.test/dir"' }) });
    expect(r.codes).toEqual(['signature_invalid']);   // covered: any change breaks the signature first
    const other = await w.send('GET', '/api/kya/agent/whoami', { key: a.agentKey, opId: operatorIdFor(testKey('root-elsewhere').keyid) });
    expect([other.verdict, other.codes]).toEqual(['invalid', ['signature_agent_mismatch']]);   // validly signed, wrong directory
  });
});

describe('key lifecycle through the ingress', () => {
  it('rotation keeps the old key during the overlap; operator revocation is immediate', async () => {
    const b = await w.onboard({ rootLabel: 'root-r', agentLabel: 'agent-key-r1', application: { legalName: 'Kestrel Commerce Automation GmbH', country: 'DE', registryNumber: 'SR-100103', contactDomain: 'kestrel-auto.test' } });
    const next = testKey('agent-key-r2');
    const rot = await w.send('POST', `/api/kya/agent/operators/${b.opId}/keys/${b.keyRef}/rotate`, { key: b.root, opId: b.opId, body: { newPublicKey: next.publicJwk, validTo: new Date(Date.now() + 86400e3).toISOString(), overlapSec: 600 } });
    expect(rot.codes).toEqual(['key_rotated']);
    expect((await w.send('GET', '/api/kya/agent/whoami', { key: b.agentKey, opId: b.opId })).verdict).toBe('verified');
    expect((await w.send('GET', '/api/kya/agent/whoami', { key: next, opId: b.opId })).verdict).toBe('verified');
    const rev = await w.send('POST', `/api/kya/agent/operators/${b.opId}/keys/${keyRefFor(next.keyid)}/revoke`, { key: b.root, opId: b.opId, body: { reasonCode: 'key_compromised' } });
    expect(rev.codes).toEqual(['key_revoked_now']);
    expect((await w.send('GET', '/api/kya/agent/whoami', { key: next, opId: b.opId })).codes).toEqual(['key_revoked']);
    // an agent key cannot sign registry calls, a root key cannot sign agent requests
    expect((await w.send('POST', `/api/kya/agent/operators/${b.opId}/agents`, { key: b.agentKey, opId: b.opId, body: { agentRef: 'ref_wrongrole', purpose: 'shopping', categories: ['home'] } })).codes).toEqual(['key_role_mismatch']);
    expect((await w.send('GET', '/api/kya/agent/whoami', { key: b.root, opId: b.opId })).codes).toEqual(['key_role_mismatch']);
  });
  it('a platform revocation (analyst) and a suspended operator stop the agent', async () => {
    const c = await w.onboard({ rootLabel: 'root-s', agentLabel: 'agent-key-s1', application: { legalName: 'Maple Cart Robotics Corp', country: 'CA', registryNumber: 'SR-100104', contactDomain: 'maplecart.test' } });
    await w.registry.suspendOperator({ operatorId: c.opId, reasonCode: 'abuse_reports', reviewer: { reviewerId: 'kya1-a' } });
    expect((await w.send('GET', '/api/kya/agent/whoami', { key: c.agentKey, opId: c.opId })).codes).toEqual(['operator_suspended']);
    await w.registry.revokeKeyByPlatform({ keyRef: c.keyRef, reasonCode: 'key_compromise_suspected', reviewer: { reviewerId: 'kya1-a' } });
    expect((await w.send('GET', '/api/kya/agent/whoami', { key: c.agentKey, opId: c.opId })).codes).toEqual(['key_revoked']);
  });
});

describe('replay protection needs the nonce store', () => {
  it('nonce store unavailable -> unverified replay_check_unavailable, never verified', async () => {
    w.nonces.available = false;
    try {
      const r = await whoami();
      expect([r.verdict, r.codes]).toEqual(['unverified', ['replay_check_unavailable']]);
    } finally { w.nonces.available = true; }
  });
});

describe('the key limit on the counted path (the real nonce store and rate limiter)', () => {
  const LIMIT = 3;
  const now = Date.parse('2026-12-21T12:00:00.000Z');
  /** A client whose eval does what CLAIM_AND_COUNT says; the other counters are the world's memory Redis. */
  async function countedWorld() {
    const nonces = new Set(); const counts = new Map(); const state = { fail: null };
    let world = null;
    const client = {
      multi: () => world.redis.multi(),
      eval: async (script, keys, nonceKey, rateKey) => {
        expect([script, keys]).toEqual([CLAIM_AND_COUNT, 2]);
        if (state.fail) return state.fail();
        if (nonces.has(nonceKey)) return 0;
        nonces.add(nonceKey);
        counts.set(rateKey, (counts.get(rateKey) ?? 0) + 1);
        return counts.get(rateKey);
      }
    };
    const redis = { getRedis: () => client, isAvailable: () => true };
    world = await startKyaWorld({ clock: () => now, limits: { key: { limit: LIMIT, windowSec: 10 } }, nonceStore: new RedisNonceStore({ ...redis, timeoutMs: 1000, log: () => {} }) });
    Object.assign(world.runtime.verifier.rateLimiter, redis);
    const b = await world.onboard();
    const send = () => world.send('GET', '/api/kya/agent/whoami', { key: b.agentKey, opId: b.opId });
    const rateKey = world.runtime.verifier.rateLimiter.counterFor('key', world.hasher.hash('key', b.agentKey.keyid)).key;
    const logged = async () => (await world.stores.requests.listByRun(RUN)).length;
    return { world, state, send, logged, charged: () => counts.get(rateKey) ?? 0 };
  }

  it('request limit + 1 answers 429 and leaves no row; copies are never charged', async () => {
    const { world, send, logged, charged } = await countedWorld();
    try {
      const before = await logged();
      const first = await send();
      expect(first.verdict).toBe('verified');
      for (let i = 0; i < 2 * LIMIT; i++) expect((await world.resend(first.sent)).codes).toEqual(['replay']);
      expect(charged()).toBe(1);
      for (let i = 1; i < LIMIT; i++) expect((await send()).verdict).toBe('verified');
      expect(await logged()).toBe(before + 3 * LIMIT);
      const over = await send();
      expect(over).toMatchObject({ status: 429, verdict: 'unverified', codes: ['rate_limited'] });
      expect(over).not.toHaveProperty('requestId');
      expect(charged()).toBe(LIMIT + 1);
      expect(await logged()).toBe(before + 3 * LIMIT);
      expect((await world.resend(over.sent)).codes).toEqual(['replay']);
      expect(charged()).toBe(LIMIT + 1);
    } finally { await world.close(); }
  });
  it('a script that fails or answers no count is replay_check_unavailable, never verified', async () => {
    const { world, state, send, charged } = await countedWorld();
    try {
      for (const fail of [() => { throw new Error('NOSCRIPT'); }, () => null, () => 'OK', () => -1]) {
        state.fail = fail;
        const r = await send();
        expect([r.verdict, r.codes]).toEqual(['unverified', ['replay_check_unavailable']]);
        expect(await world.stores.requests.get(r.requestId)).toMatchObject({ keyRef: null, agentId: null, operatorId: null });
      }
      expect(charged()).toBe(0);
    } finally { await world.close(); }
  });
});

describe('identity data on the log and the private topics', () => {
  it('request rows and events hold ids and codes only (no principal, legal name, key material, body or IP)', async () => {
    const m = await w.mandateFor({ agentId: a.agentId, agentKey: a.agentKey, opId: a.opId });
    await w.send('POST', '/api/kya/agent/checkout', { key: a.agentKey, opId: a.opId, body: { mandateId: m.mandateId, checkoutRef: 'chk_ref_0001', amountCents: 100, currency: 'USD', counterparty: 'SLR-A1', category: 'electronics' } });
    const rows = await w.stores.requests.listByRun(RUN);
    expect(rows.length).toBeGreaterThan(10);
    for (const r of rows) expect(Object.keys(r).every(k => STORE_FIELDS.kya_requests.includes(k))).toBe(true);
    for (const e of w.produced) {
      const keys = Object.keys(e.value);
      expect(keys.every(k => (e.topic === 'kya.requests' ? REQUEST_EVENT_KEYS : REGISTRY_EVENT_KEYS).includes(k)), e.topic).toBe(true);
    }
    const blob = JSON.stringify({ rows, events: w.produced });
    for (const s of ['BYR-ABCDEFGHIJ', 'Northwind', 'SR-100101', 'northwind-agents', a.agentKey.publicJwk.x, 'SLR-A1', '127.0.0.1', '"d":']) expect(blob.includes(s), s).toBe(false);
    expect(JSON.stringify(w.produced).includes(a.agentKey.keyid)).toBe(false);   // key ids are admin-only: never on Kafka
  });
});
