// plan K1 Task 5 (R8, rulings 15-16): topics derive from the privacy guard and are private; the one KYA_HASH_KEY rule (no
// fallback, secret non-enumerable); ids are hash-derived letter ids; the keyed lock serialises one key only; events carry
// whitelisted fields only.
import { describe, it, expect } from 'vitest';
import { PRIVATE_TOPICS, isPrivateTopic } from '../../../streaming/private-topics.js';
import { KYA_REQUESTS_TOPIC, KYA_REGISTRY_TOPIC, OPERATOR_ID_RE, AGENT_ID_RE, KEY_REF_RE, MANDATE_ID_RE, REQUEST_ID_RE, SIM_RUN_ID_RE, CATEGORIES, CURRENCIES } from '../constants.js';
import { resolveKyaHashKey } from '../hash-key.js';
import { operatorIdFor, agentIdFor, keyRefFor, credentialIdFor, mandateIdFor, reservationIdFor, newRequestId, signatureAgentFor } from '../ids.js';
import { createKeyedLock } from '../keyed-lock.js';
import { registryEvent, requestEvent, REGISTRY_EVENT_KEYS, REQUEST_EVENT_KEYS, KyaPublisher } from '../events.js';

describe('KYA wiring', () => {
  it('kya.requests and kya.registry are private topics, derived from the streaming module', () => {
    expect([KYA_REQUESTS_TOPIC, KYA_REGISTRY_TOPIC]).toEqual(['kya.requests', 'kya.registry']);
    for (const t of [KYA_REQUESTS_TOPIC, KYA_REGISTRY_TOPIC]) { expect(isPrivateTopic(t)).toBe(true); expect(PRIVATE_TOPICS).toContain(t); }
  });
  it('KYA_HASH_KEY: required, 64 hex, no fallback to any other secret, never enumerable', () => {
    expect(resolveKyaHashKey({})).toEqual({ ok: false, reason: 'hash_key_missing' });
    expect(resolveKyaHashKey({ PAYMENTS_HASH_KEY: 'ab'.repeat(32) })).toEqual({ ok: false, reason: 'hash_key_missing' });
    expect(resolveKyaHashKey({ KYA_HASH_KEY: 'xyz' })).toEqual({ ok: false, reason: 'hash_key_invalid' });
    const r = resolveKyaHashKey({ KYA_HASH_KEY: ` ${'ab'.repeat(32)} ` });
    expect(r.ok).toBe(true);
    expect(r.secret).toBe('ab'.repeat(32));
    expect(JSON.stringify(r)).not.toContain('abab');
    expect(Object.keys(r)).toEqual(['ok', 'keyId']);
  });
  it('ids are pure functions of what they name, in the letter grammar', () => {
    const kid = 'H3kMH6EYvuvcQEMc6EjqWoWSjP87GzGLT4HkK2nF-1Q';
    const op = operatorIdFor(kid);
    expect(OPERATOR_ID_RE.test(op)).toBe(true);
    expect(AGENT_ID_RE.test(agentIdFor(op, 'agent_ref_1'))).toBe(true);
    expect(agentIdFor(op, 'agent_ref_1')).toBe(agentIdFor(op, 'agent_ref_1'));
    expect(KEY_REF_RE.test(keyRefFor(kid))).toBe(true);
    expect(keyRefFor(kid)).not.toContain(kid.slice(0, 8));
    expect(credentialIdFor(kid)).toMatch(/^KPC-[A-P]{16}$/);
    expect(MANDATE_ID_RE.test(mandateIdFor('ab'.repeat(32)))).toBe(true);
    expect(reservationIdFor('KMD-A', 'r1')).not.toBe(reservationIdFor('KMD-A', 'r2'));
    expect(REQUEST_ID_RE.test(newRequestId())).toBe(true);
    expect(signatureAgentFor('http://localhost:3001', op)).toBe(`"http://localhost:3001/api/kya/operators/${op}/key-directory"`);
    expect(SIM_RUN_ID_RE.test('KSIM-3030_20261221T1200')).toBe(true);
    expect(SIM_RUN_ID_RE.test('PSIM-3030_20261221T1200')).toBe(false);
    expect(CATEGORIES).toEqual([...CATEGORIES].sort());
    expect(CURRENCIES).toEqual([...CURRENCIES].sort());
  });
  it('the keyed lock is FIFO per key and leaves other keys free', async () => {
    const lock = createKeyedLock();
    const order = [];
    const slow = (tag, ms) => () => new Promise(r => setTimeout(() => { order.push(tag); r(tag); }, ms));
    await Promise.all([lock('a', slow('a1', 20)), lock('a', slow('a2', 1)), lock('b', slow('b1', 5))]);
    expect(order).toEqual(['b1', 'a1', 'a2']);
    expect(lock.size()).toBe(0);
    await expect(lock('c', async () => { throw new Error('x'); })).rejects.toThrow('x');
    expect(lock.size()).toBe(0);
    expect(await lock('c', async () => 'next')).toBe('next');   // a failure releases the key
  });
  it('events: whitelisted keys only; publishing never throws and is counted', async () => {
    const e = registryEvent({ type: 'mandate.created', ts: '2026-12-21T12:00:00.000Z', mandateId: 'KMD-AAAAAAAAAAAAAAAA', status: 'active', codes: [], principalHash: 'kpr_x', scope: { a: 1 } });
    expect(Object.keys(e).every(k => REGISTRY_EVENT_KEYS.includes(k))).toBe(true);
    expect(e).not.toHaveProperty('principalHash');
    expect(() => registryEvent({ type: 'mandate.renamed' })).toThrow(/registry_event_type_unknown/);
    const r = requestEvent({ requestId: 'KRQ-AAAAAAAAAAAAAAAA', keyId: 'k', nonceHash: 'knc_x', verdict: 'verified', codes: [] });
    expect(Object.keys(r).every(k => REQUEST_EVENT_KEYS.includes(k))).toBe(true);
    expect(r).not.toHaveProperty('keyId');
    const sent = [];
    const ok = new KyaPublisher({ getStreaming: () => ({ produce: async (t, k, v) => { sent.push([t, k, v.type]); } }) });
    ok.publishRegistry(e);
    const bad = new KyaPublisher({ getStreaming: () => ({ produce: async () => { throw Object.assign(new Error('down'), { code: 'KAFKA_DOWN' }); } }) });
    bad.publishRequest(r);
    const none = new KyaPublisher({ getStreaming: () => null });
    none.publishRequest(r);
    await new Promise(res => setTimeout(res, 5));
    expect(sent).toEqual([['kya.registry', 'kya', 'mandate.created']]);
    expect(bad.status()).toMatchObject({ failed: 1, lastFailureCode: 'KAFKA_DOWN' });
    expect(none.status()).toMatchObject({ skipped: 1 });
  });
  it('KYA_HASH_KEY: a non-string value is invalid, not stringified', () => {
    expect(resolveKyaHashKey({ KYA_HASH_KEY: ['ab'.repeat(32)] })).toEqual({ ok: false, reason: 'hash_key_invalid' });
  });
  it('id builders refuse a missing or non-string part', () => {
    const calls = [
      () => operatorIdFor(undefined), () => operatorIdFor(null), () => agentIdFor('KOP-AAAAAAAAAAAAAAAA', ''), () => agentIdFor(undefined, 'agent_ref_1'),
      () => keyRefFor(7), () => credentialIdFor({}), () => mandateIdFor(), () => reservationIdFor('KMD-A', undefined),
      () => signatureAgentFor(undefined, 'KOP-AAAAAAAAAAAAAAAA'), () => signatureAgentFor('http://localhost:3001', '')
    ];
    for (const call of calls) expect(call).toThrow(/id_seed_invalid/);
  });
  it('events: a whitelisted key still only carries an id or a code', () => {
    const leak = 'BYR-ABCDEFGHIJ 1.2.3.4';
    const bad = {
      ts: leak, operatorId: leak, agentId: { principalId: leak }, keyRef: 'kid', credentialId: leak, mandateId: leak, reservationId: leak,
      status: leak, route: leak, verdict: leak, codes: [leak, 'replay', { x: leak }, undefined], runId: leak, simulated: 'yes',
      amountCents: NaN, currency: leak
    };
    const e = registryEvent({ ...bad, type: 'key.revoked', v: leak, eventId: leak });
    expect(e).toEqual({ v: 1, eventId: expect.stringMatching(/^KEV-[A-P]{16}$/), type: 'key.revoked', codes: ['replay'] });
    expect(requestEvent({ ...bad, requestId: leak, v: leak })).toEqual({ v: 1, codes: ['replay'] });
    expect(requestEvent({ codes: leak })).toEqual({ v: 1 });
  });
  it('events: real values and explicit nulls survive; an absent runId / simulated keeps its default', () => {
    const row = {
      requestId: 'KRQ-AAAAAAAAAAAAAAAA', ts: '2026-12-21T12:00:00.000Z', route: 'checkout', verdict: 'invalid', codes: ['replay'],
      operatorId: operatorIdFor('t'), agentId: null, mandateId: mandateIdFor('ab'), reservationId: reservationIdFor('KMD-A', 'r1'), runId: 'KSIM-3047_20261221T1200', simulated: true
    };
    expect(requestEvent(row, { amountCents: 1299, currency: 'EUR' })).toEqual({ v: 1, ...row, amountCents: 1299, currency: 'EUR' });
    expect(registryEvent({ type: 'operator.applied', runId: undefined, simulated: undefined })).toMatchObject({ runId: null, simulated: false });
    const reg = { type: 'key.registered', keyRef: keyRefFor('t'), credentialId: credentialIdFor('t'), agentId: agentIdFor('KOP-A', 'ref'), status: 'active' };
    expect(registryEvent(reg)).toMatchObject(reg);
  });
  it('publishing does not throw when the streaming lookup itself throws', () => {
    const p = new KyaPublisher({ getStreaming: () => { throw Object.assign(new Error('no backend'), { code: 'NO_BACKEND' }); } });
    expect(() => p.publishRegistry(registryEvent({ type: 'operator.applied' }))).not.toThrow();
    expect(p.status()).toMatchObject({ failed: 1, lastFailureCode: 'NO_BACKEND' });
  });
  it('the publisher enforces the whitelist itself: a raw row never reaches produce, on either topic', async () => {
    const sent = []; const logs = [];
    const p = new KyaPublisher({ getStreaming: () => ({ produce: async (t, k, v) => { sent.push([t, k, v]); } }), log: (m) => logs.push(m) });
    const type = 'operator.applied', requestId = 'KRQ-AAAAAAAAAAAAAAAA';
    p.publishRegistry({ principalId: 'BYR-X', operatorId: 'KOP-raw' });
    p.publishRegistry({ type, principalId: 'BYR-X' });                               // valid type, unlisted key
    p.publishRegistry({ type: 'operator.renamed' });
    p.publishRegistry(undefined);
    p.publishRequest({ requestId, verdict: 'verified', keyId: 'kid', nonceHash: 'knc_x' });   // a raw kya_requests row
    p.publishRequest({ requestId: 'raw', verdict: 'verified' });
    p.publishRequest({ requestId, verdict: 'BYR-X' });
    p.publishRequest({ requestId });
    await new Promise(res => setTimeout(res, 5));
    expect(sent).toEqual([]);
    expect(p.status()).toMatchObject({ published: 0, failed: 8, lastFailureCode: 'event_identity_invalid' });
    expect(logs.join(' ')).not.toMatch(/BYR|KOP|kid|knc_|raw/);
  });
  it('the publisher re-applies the value rules to listed keys and keeps the eventId', async () => {
    const sent = [];
    const p = new KyaPublisher({ getStreaming: () => ({ produce: async (t, k, v) => { sent.push([t, k, v]); } }) });
    p.publishRegistry({ v: 9, eventId: 'KEV-AAAAAAAAAAAAAAAA', type: 'operator.applied', operatorId: 'KOP-raw', status: 'pending' });
    p.publishRequest({ requestId: 'KRQ-AAAAAAAAAAAAAAAA', verdict: 'verified', agentId: 'BYR-X', codes: ['replay', 'BYR-X'] });
    await new Promise(res => setTimeout(res, 5));
    expect(sent).toEqual([
      ['kya.registry', 'kya', { v: 1, eventId: 'KEV-AAAAAAAAAAAAAAAA', type: 'operator.applied', status: 'pending' }],
      ['kya.requests', 'kya', { v: 1, requestId: 'KRQ-AAAAAAAAAAAAAAAA', verdict: 'verified', codes: ['replay'] }]
    ]);
    expect(p.status()).toMatchObject({ published: 2, dropped: 3 });
  });
  it('values the builders drop are counted by the publisher, as a count only', async () => {
    const p = new KyaPublisher({ getStreaming: () => ({ produce: async () => {} }) });
    p.publishRegistry(registryEvent({ type: 'operator.applied', operatorId: 'KOP-raw', codes: ['BYR-X', 'replay'], principalHash: 'kpr_x' }));
    p.publishRequest(requestEvent({ requestId: 'KRQ-AAAAAAAAAAAAAAAA', verdict: 'verified', codes: 'replay' }, { amountCents: undefined, currency: 'CHF' }));
    p.publishRegistry(registryEvent({ type: 'operator.applied', operatorId: null, codes: [] }));
    await new Promise(res => setTimeout(res, 5));
    expect(p.status()).toEqual({ published: 3, failed: 0, skipped: 0, dropped: 4, lastFailureCode: null });
  });
  it('logs the first failure per topic and code only', async () => {
    const logs = [];
    let code = 'KAFKA_DOWN';
    const p = new KyaPublisher({ getStreaming: () => ({ produce: async () => { throw Object.assign(new Error('secret detail'), { code }); } }), log: (m) => logs.push(m) });
    const registry = registryEvent({ type: 'operator.applied' }), request = requestEvent({ requestId: 'KRQ-AAAAAAAAAAAAAAAA', verdict: 'verified' });
    const send = async (fn) => { fn(); await new Promise(res => setTimeout(res, 2)); };
    await send(() => p.publishRegistry(registry)); await send(() => p.publishRegistry(registry));
    await send(() => p.publishRequest(request));
    code = 'KAFKA_TIMEOUT';
    await send(() => p.publishRequest(request));
    expect(logs).toEqual([
      '[kya] publish failed: topic=kya.registry code=KAFKA_DOWN',
      '[kya] publish failed: topic=kya.requests code=KAFKA_DOWN',
      '[kya] publish failed: topic=kya.requests code=KAFKA_TIMEOUT'
    ]);
    code = 'refused for BYR-ABCDEFGHIJ';   // not shaped like a code: it may hold a value
    await send(() => p.publishRequest(request));
    expect(logs[3]).toBe('[kya] publish failed: topic=kya.requests code=error');
    expect(p.status()).toMatchObject({ failed: 5, lastFailureCode: 'error' });
  });
});
