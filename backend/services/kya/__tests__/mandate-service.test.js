// plan K1 Task 7 (R7, R8): principal enrolment (hashed + masked, never the raw id), mandate submission, principal revocation
// and reservation at the service level; the cumulative cap under a guaranteed interleaving, with a lock-free control.
import { describe, it, expect, beforeEach } from 'vitest';
import { randomBytes } from 'crypto';
import { fakeQueryDb } from '../../../evaluation/shared/memory-query-db.js';
import { createKeyedHasher } from '../../../agents/core/agent-identity/hashing.js';
import { signBytes } from '../../../agents/core/agent-identity/signing.js';
import { canonicalMandateBytes, canonicalRevocationBytes } from '../../../agents/core/agent-identity/mandate.js';
import { testKey } from '../../../agents/core/agent-identity/__tests__/helpers.js';
import { NONCE_TTL_MS } from '../../../agents/core/agent-identity/signature-base.js';
import { createKyaStores } from '../stores.js';
import { PrincipalService, PRINCIPAL_ID_RE, maskPrincipal } from '../principals.js';
import { MandateService } from '../mandates.js';

const NOW = Date.parse('2026-12-21T12:00:00.000Z');
const hasher = createKeyedHasher('ab'.repeat(32));
const AGENT = { agentId: 'KAG-AAAAAAAAAAAAAAAA', operatorId: 'KOP-AAAAAAAAAAAAAAAA', runId: 'KSIM-1_20261221T1200', simulated: true };
const RUN = AGENT.runId;
const REQ = 'KRQ-AAAAAAAAAAAAAAAA';
const newNonce = () => randomBytes(16).toString('base64url');
const isoAt = (ms) => new Date(ms).toISOString();
function nonceStore() { const seen = new Set(); return { claim: async (h) => (seen.has(h) ? 'seen' : (seen.add(h), 'claimed')) }; }

describe('principal credentials', () => {
  it('stores a keyed hash and a mask, never the raw principal id; idempotent; one credential per key', async () => {
    const db = fakeQueryDb(); const stores = createKyaStores({ getDb: () => db });
    const p = new PrincipalService({ stores, hasher, clock: () => NOW });
    const k = testKey('principal-1');
    const { credentialId, created } = await p.enroll({ principalId: 'BYR-ABCDEFGHIJ', publicJwk: k.publicJwk, runId: 'KSIM-1_20261221T1200', simulated: true });
    expect(created).toBe(true);
    const row = await stores.credentials.get(credentialId);
    expect(row).toMatchObject({ principalMask: 'BYR-…GHIJ', status: 'active' });
    expect(row.principalHash).toMatch(/^kpr_[a-p]{32}$/);
    expect(JSON.stringify(row)).not.toContain('BYR-ABCDEFGHIJ');
    expect((await p.enroll({ principalId: 'BYR-ABCDEFGHIJ', publicJwk: k.publicJwk })).created).toBe(false);
    await expect(p.enroll({ principalId: 'BYR-OTHERONEXX', publicJwk: k.publicJwk })).rejects.toMatchObject({ code: 'credential_in_use' });
    await expect(p.enroll({ principalId: 'x', publicJwk: k.publicJwk })).rejects.toMatchObject({ code: 'principal_invalid' });
    await expect(p.enroll({ principalId: 'BYR-ABCDEFGHIJ', publicJwk: { ...k.publicJwk, d: 'x' } })).rejects.toMatchObject({ code: 'jwk_private_material' });
    expect(maskPrincipal('BYR-ABCDEFGHIJ')).toBe('BYR-…GHIJ');
  });
});

describe('mandate service', () => {
  let stores; let svc; let cred; let pk; let t;
  beforeEach(async () => {
    const db = fakeQueryDb(); stores = createKyaStores({ getDb: () => db }); t = { now: NOW };
    pk = testKey('principal-1');
    ({ credentialId: cred } = await new PrincipalService({ stores, hasher, clock: () => t.now }).enroll({ principalId: 'BYR-ABCDEFGHIJ', publicJwk: pk.publicJwk }));
    svc = new MandateService({ stores, hasher, nonceStore: nonceStore(), clock: () => t.now });
  });
  const doc = (over = {}) => ({ v: 1, credentialId: cred, agentId: AGENT.agentId, currency: 'USD', perPurchaseCapCents: 500, cumulativeCapCents: 1000, categories: ['electronics'], issuedAt: new Date(NOW - 1000).toISOString(), expiresAt: new Date(NOW + 7 * 86400e3).toISOString(), nonce: randomBytes(16).toString('base64url'), ...over });
  const submit = (d, key = pk) => svc.submit({ agent: AGENT, body: { mandate: d, principalSignature: signBytes(key.privateKey, canonicalMandateBytes(d)) } });
  const co = (mandateId, i, amountCents = 100, over = {}) => svc.reserve({ agent: AGENT, body: { mandateId, checkoutRef: `chk_ref_${String(i).padStart(4, '0')}`, amountCents, currency: 'USD', counterparty: 'SLR-A1', category: 'electronics', ...over }, requestId: 'KRQ-AAAAAAAAAAAAAAAA' });

  it('submit: stores the scope, the canonical document and the signature with the principal masked; idempotent', async () => {
    const r = await submit(doc());
    expect(r.codes).toEqual(['mandate_created']);
    const m = await stores.mandates.get(r.ref);
    expect(m).toMatchObject({ status: 'active', spentCents: 0, principalMask: 'BYR-…GHIJ', agentId: AGENT.agentId, runId: AGENT.runId });
    expect(m.canonical.startsWith('{"agentId":')).toBe(true);
    expect((await submit(JSON.parse(m.canonical))).codes).toEqual(['mandate_exists']);
  });
  it('submit refusals: wrong signer, wrong agent, revoked credential, expired, malformed', async () => {
    expect((await submit(doc(), testKey('principal-9'))).codes).toEqual(['principal_signature_invalid']);
    expect((await submit(doc({ agentId: 'KAG-BBBBBBBBBBBBBBBB' }))).codes).toEqual(['mandate_agent_mismatch']);
    expect((await submit(doc({ expiresAt: new Date(NOW - 1).toISOString(), issuedAt: new Date(NOW - 86400e3).toISOString() }))).codes).toEqual(['mandate_expired']);
    expect((await submit(doc({ perPurchaseCapCents: 10.5 }))).codes).toEqual(['mandate_invalid']);
    expect((await svc.submit({ agent: AGENT, body: { mandate: doc(), principalSignature: 'x' } })).codes).toEqual(['body_invalid']);
    await new PrincipalService({ stores, hasher }).revoke({ credentialId: cred });
    expect((await submit(doc())).codes).toEqual(['credential_revoked']);
  });
  it('reserve: scope, idempotency, per-purchase cap, not found', async () => {
    const { ref } = await submit(doc());
    expect((await co(ref, 1)).codes).toEqual(['reservation_ok']);
    expect((await co(ref, 1)).codes).toEqual(['reservation_existing']);
    expect((await co(ref, 1, 101)).codes).toEqual(['idempotency_conflict']);
    expect((await co(ref, 2, 501)).codes).toEqual(['over_per_purchase_cap']);
    expect((await co(ref, 3, 100, { category: 'toys' })).codes).toEqual(['category_out_of_scope']);
    expect((await co('KMD-AAAAAAAAAAAAAAAA', 4)).codes).toEqual(['mandate_not_found']);
    expect((await co(ref, 5, 100, { amountCents: 1.5 })).codes).toEqual(['body_invalid']);
    t.now = NOW + 8 * 86400e3;
    expect((await co(ref, 6)).codes).toEqual(['mandate_expired']);
  });
  it('principal revocation: window, replay, ownership; immediate for queued reservations', async () => {
    const { ref } = await submit(doc());
    const st = (over = {}) => ({ v: 1, mandateId: ref, credentialId: cred, revokedAt: new Date(t.now).toISOString(), nonce: randomBytes(16).toString('base64url'), ...over });
    const body = (s, key = pk) => ({ revocation: s, principalSignature: signBytes(key.privateKey, canonicalRevocationBytes(s)) });
    expect((await svc.revokeByPrincipal({ mandateId: ref, body: body(st({ revokedAt: new Date(NOW - 61e3).toISOString() })) })).codes).toEqual(['statement_window']);
    expect((await svc.revokeByPrincipal({ mandateId: ref, body: body(st(), testKey('principal-9')) })).codes).toEqual(['principal_signature_invalid']);
    expect((await co(ref, 10)).codes).toEqual(['reservation_ok']);
    const s1 = st();
    // reservations racing a revocation lose no update; once the revocation returned, every reservation is refused
    const racing = Array.from({ length: 10 }, (_, i) => co(ref, 20 + i));
    const rev = await svc.revokeByPrincipal({ mandateId: ref, body: body(s1) });
    expect(rev.codes).toEqual(['mandate_revoked_now']);
    const settled = await Promise.all(racing);
    const m = await stores.mandates.get(ref);
    expect(m.spentCents).toBe(100 * (1 + settled.filter(r => r.codes[0] === 'reservation_ok').length));
    expect((await co(ref, 11)).codes).toEqual(['mandate_revoked']);
    expect((await svc.revokeByPrincipal({ mandateId: ref, body: body(s1) })).codes).toEqual(['statement_replay']);
    expect((await svc.revokeByPrincipal({ mandateId: ref, body: body(st()) })).codes).toEqual(['mandate_already_revoked']);
    const noStore = new MandateService({ stores, hasher, nonceStore: { claim: async () => 'unavailable' }, clock: () => t.now });
    expect((await noStore.revokeByPrincipal({ mandateId: ref, body: body(st()) })).codes).toEqual(['replay_check_unavailable']);
  });
});

describe('the cumulative cap under a guaranteed interleaving', () => {
  async function serviceRace(lock) {
    const db = fakeQueryDb({ slow: true });
    const stores = createKyaStores({ getDb: () => db });
    const m = { mandateId: 'KMD-AAAAAAAAAAAAAAAA', credentialId: 'KPC-AAAAAAAAAAAAAAAA', agentId: AGENT.agentId, operatorId: AGENT.operatorId, scope: { currency: 'USD', perPurchaseCapCents: 100, cumulativeCapCents: 1000, categories: ['electronics'] }, issuedAt: '2026-12-01T00:00:00.000Z', expiresAt: '2027-01-01T00:00:00.000Z', status: 'active', spentCents: 0, reservations: {} };
    await stores.mandates.put(m);
    await stores.credentials.put({ credentialId: m.credentialId, status: 'active' });   // reserve() checks it (amendment N10)
    const svc = new MandateService({ stores, hasher, clock: () => NOW, ...(lock ? { lock } : {}) });
    const res = await Promise.all(Array.from({ length: 50 }, (_, i) => svc.reserve({ agent: AGENT, body: { mandateId: m.mandateId, checkoutRef: `chk_ref_${String(i).padStart(4, '0')}`, amountCents: 30, currency: 'USD', counterparty: 'SLR-A1', category: 'electronics' }, requestId: 'KRQ-AAAAAAAAAAAAAAAA' })));
    return { approvedCents: res.filter(r => r.codes[0] === 'reservation_ok').length * 30, spent: (await stores.mandates.get(m.mandateId)).spentCents };
  }
  it('locked: 50 concurrent reservations of 30 cents against 1000 approve exactly 990', async () => {
    expect(await serviceRace(null)).toEqual({ approvedCents: 990, spent: 990 });
  });
  it('control: the same race without the lock approves more than the cap (lost updates) — the test can fail', async () => {
    const r = await serviceRace((_key, fn) => fn());
    expect(r.approvedCents).toBeGreaterThan(1000);
    expect(r.spent).toBeLessThan(r.approvedCents);
  });
});

// ---- amendments and failure cases -----------------------------------------------------------------------------------------

/** A world on a slow (interleaving) db. `fail.next = '<op> <table>'` makes that db call throw once; `events` holds what was published. */
async function world({ nonces = nonceStore(), clock = null } = {}) {
  const raw = fakeQueryDb({ slow: true });
  const fail = { next: null };
  const guarded = (op) => async (table, ...args) => {
    if (fail.next === `${op} ${table}`) { fail.next = null; throw Object.assign(new Error('db down'), { code: 'ECONNRESET' }); }
    return raw[op](table, ...args);
  };
  const db = { ...raw, insert: guarded('insert'), update: guarded('update'), getById: guarded('getById') };
  const stores = createKyaStores({ getDb: () => db });
  const events = [];
  const publisher = { publishRegistry: (e) => { events.push(e); } };
  const t = { now: NOW };
  const now = clock ?? (() => t.now);
  const principals = new PrincipalService({ stores, hasher, publisher, clock: now });
  const svc = new MandateService({ stores, hasher, publisher, nonceStore: nonces, clock: now });
  const pk = testKey('principal-1');
  const { credentialId } = await principals.enroll({ principalId: 'BYR-ABCDEFGHIJ', publicJwk: pk.publicJwk, runId: RUN, simulated: true });
  const doc = (over = {}) => ({ v: 1, credentialId, agentId: AGENT.agentId, currency: 'USD', perPurchaseCapCents: 500, cumulativeCapCents: 1000, categories: ['books', 'electronics'], issuedAt: isoAt(NOW - 1000), expiresAt: isoAt(NOW + 7 * 86400e3), nonce: newNonce(), ...over });
  const signed = (d, key = pk) => ({ mandate: d, principalSignature: signBytes(key.privateKey, canonicalMandateBytes(d)) });
  const submit = (d) => svc.submit({ agent: AGENT, body: signed(d) });
  const purchase = (mandateId, over = {}) => ({ mandateId, checkoutRef: 'chk_ref_0001', amountCents: 100, currency: 'USD', counterparty: 'SLR-A1', category: 'electronics', ...over });
  const reserve = (mandateId, over = {}, extra = {}) => svc.reserve({ agent: AGENT, body: purchase(mandateId, over), requestId: REQ, ...extra });
  const revocation = (mandateId, over = {}, key = pk) => {
    const s = { v: 1, mandateId, credentialId, revokedAt: isoAt(t.now), nonce: newNonce(), ...over };
    return { mandateId, body: { revocation: s, principalSignature: signBytes(key.privateKey, canonicalRevocationBytes(s)) } };
  };
  const { ref } = await submit(doc());
  const row = () => stores.mandates.get(ref);
  return { raw, fail, stores, events, t, principals, svc, pk, credentialId, doc, signed, submit, purchase, reserve, revocation, ref, row };
}
const UNSPENT = { spentCents: 0, reservations: {}, status: 'active' };

describe('principal credentials: races, short ids, failures', () => {
  it('an id so short that its mask would show (nearly) all of it is refused', async () => {
    const w = await world();
    for (const principalId of ['ABCDEFGH', 'ABCDEFGHIJK', '', null, undefined, 42, ['BYR-ABCDEFGHIJ']]) {
      await expect(w.principals.enroll({ principalId, publicJwk: testKey('short').publicJwk })).rejects.toMatchObject({ code: 'principal_invalid', status: 400 });
    }
    expect(PRINCIPAL_ID_RE.test('ABCDEFGHIJKL')).toBe(true);
  });
  it('two principals enrolling one key in parallel: one owner; the same principal twice: created once', async () => {
    const w = await world();
    const k = testKey('contested');
    const res = await Promise.allSettled(['BYR-FIRSTFIRST', 'BYR-OTHEROTHER'].map(principalId => w.principals.enroll({ principalId, publicJwk: k.publicJwk })));
    expect(res.map(r => r.status)).toEqual(['fulfilled', 'rejected']);
    expect(res[1].reason).toMatchObject({ code: 'credential_in_use', status: 409 });
    expect((await w.stores.credentials.get(res[0].value.credentialId)).principalMask).toBe('BYR-…IRST');
    const again = testKey('twice');
    const twice = await Promise.all([1, 2].map(() => w.principals.enroll({ principalId: 'BYR-FIRSTFIRST', publicJwk: again.publicJwk })));
    expect(twice.map(r => r.created)).toEqual([true, false]);
  });
  it('a failed write is an error without the raw id, and nothing is published', async () => {
    const w = await world();
    const before = w.events.length;
    w.fail.next = 'insert kya_principal_credentials';
    const err = await w.principals.enroll({ principalId: 'BYR-ZZZZYYYYXX', publicJwk: testKey('f').publicJwk }).catch(e => e);
    expect(err).toBeInstanceOf(Error);
    expect(`${err.message} ${err.stack}`).not.toContain('BYR-ZZZZYYYYXX');
    expect(w.events).toHaveLength(before);
    expect(await w.principals.enroll({ principalId: 'BYR-ZZZZYYYYXX', publicJwk: testKey('f').publicJwk })).toMatchObject({ created: true });
  });
  it('revoke: idempotent; an unknown or malformed id is credential_not_found; enrolling again does not reactivate', async () => {
    const w = await world();
    for (const credentialId of [undefined, null, 7, 'x', 'KPC-AAAAAAAAAAAAAAAA']) await expect(w.principals.revoke({ credentialId })).rejects.toMatchObject({ code: 'credential_not_found', status: 404 });
    expect(await w.principals.revoke({ credentialId: w.credentialId })).toEqual({ status: 'revoked' });
    const row = await w.stores.credentials.get(w.credentialId);
    expect(row).toMatchObject({ status: 'revoked', runId: RUN, simulated: true, principalMask: 'BYR-…GHIJ' });
    w.t.now += 1000;
    await w.principals.revoke({ credentialId: w.credentialId });
    expect(await w.principals.enroll({ principalId: 'BYR-ABCDEFGHIJ', publicJwk: w.pk.publicJwk })).toMatchObject({ created: false });
    expect(await w.stores.credentials.get(w.credentialId)).toEqual(row);
  });
});

describe('credential revocation under its lock', () => {
  it('two revocations in parallel write once, so the first revocation time stands', async () => {
    let ms = NOW;
    const w = await world({ clock: () => ms++ });
    const updates = () => w.raw.calls.filter(c => c.op === 'update' && c.table === 'kya_principal_credentials').length;
    const revoke = () => w.principals.revoke({ credentialId: w.credentialId });
    const first = revoke().then(async (res) => [res, (await w.stores.credentials.get(w.credentialId)).revokedAt]);
    const [[res, revokedAt], second] = await Promise.all([first, revoke()]);
    expect([res, second]).toEqual([{ status: 'revoked' }, { status: 'revoked' }]);
    expect(updates()).toBe(1);
    expect((await w.stores.credentials.get(w.credentialId)).revokedAt).toBe(revokedAt);
  });
});

describe('submission: races and failures', () => {
  it('one document submitted twice in parallel is one mandate and one event', async () => {
    const w = await world();
    const d = w.doc();
    const before = w.events.length;
    expect((await Promise.all([w.submit(d), w.submit(d)])).map(r => r.codes)).toEqual([['mandate_created'], ['mandate_exists']]);
    expect(w.events.slice(before).map(e => e.type)).toEqual(['mandate.created']);
  });
  it('submitting a mandate again neither resets its spend nor undoes its revocation', async () => {
    const w = await world();
    await w.reserve(w.ref);
    expect((await w.svc.revokeByPrincipal(w.revocation(w.ref))).codes).toEqual(['mandate_revoked_now']);
    const before = await w.row();
    expect((await w.submit(JSON.parse(before.canonical))).codes).toEqual(['mandate_exists']);
    expect(await w.row()).toEqual(before);
  });
  it('a failed read or write is an error: no mandate, no event', async () => {
    const w = await world();
    const before = w.events.length;
    for (const call of ['getById kya_principal_credentials', 'getById kya_mandates', 'insert kya_mandates']) {
      w.fail.next = call;
      await expect(w.submit(w.doc()), call).rejects.toMatchObject({ code: 'ECONNRESET' });
    }
    expect(w.raw.tables.get('kya_mandates').size).toBe(1);
    expect(w.events).toHaveLength(before);
  });
  it('malformed bodies are refused, and an unreadable clock never passes the time checks', async () => {
    const w = await world();
    const good = w.signed(w.doc());
    for (const body of [null, undefined, [], 'x', {}, { ...good, extra: 1 }, { mandate: good.mandate }, { 'mandate,principalSignature': 1 }, { ...good, principalSignature: [good.principalSignature] }]) {
      expect((await w.svc.submit({ agent: AGENT, body })).codes).toEqual(['body_invalid']);
    }
    for (const mandate of [null, [], 'x', 5]) expect((await w.svc.submit({ agent: AGENT, body: { ...good, mandate } })).codes).toEqual(['mandate_invalid']);
    for (const bad of [NaN, undefined]) {
      const svc = new MandateService({ stores: w.stores, hasher, nonceStore: nonceStore(), clock: () => bad });
      expect((await svc.submit({ agent: AGENT, body: good })).codes).toEqual(['mandate_invalid']);
    }
  });
});

describe('reservation: amendments', () => {
  it('N10: after the credential is revoked every checkout is refused, also a repeated one; a missing credential too', async () => {
    const w = await world();
    expect((await w.reserve(w.ref)).codes).toEqual(['reservation_ok']);
    await w.principals.revoke({ credentialId: w.credentialId });
    const before = await w.row();
    for (const checkoutRef of ['chk_ref_0001', 'chk_ref_0002']) {
      const r = await w.reserve(w.ref, { checkoutRef });
      expect(r.codes).toEqual(['credential_revoked']);
      expect(r).not.toHaveProperty('reservationId');
    }
    await w.stores.credentials.delete(w.credentialId);
    expect((await w.reserve(w.ref)).codes).toEqual(['credential_revoked']);
    expect(await w.row()).toEqual(before);
  });
  it('N10: a credential revoked while the checkout waits for the mandate lock refuses it', async () => {
    const w = await world();
    let release;
    const holder = w.svc.withLock(w.ref, () => new Promise(r => { release = r; }));
    const queued = w.reserve(w.ref);
    await w.principals.revoke({ credentialId: w.credentialId });
    release();
    await holder;
    expect((await queued).codes).toEqual(['credential_revoked']);
    expect(await w.row()).toMatchObject(UNSPENT);
  });
  it('an agent that does not hold the mandate learns only that, whatever the credential says; its own standing comes first', async () => {
    const w = await world();
    await w.principals.revoke({ credentialId: w.credentialId });
    const r = await w.reserve(w.ref, { amountCents: 501 }, { agent: { ...AGENT, agentId: 'KAG-BBBBBBBBBBBBBBBB' }, recheck: async () => [] });
    expect(r.codes).toEqual(['mandate_agent_mismatch']);
    const revoked = await w.reserve(w.ref, { amountCents: 501 }, { agent: { ...AGENT, agentId: 'KAG-BBBBBBBBBBBBBBBB' }, recheck: async () => ['key_revoked'] });
    expect(revoked.codes).toEqual(['key_revoked']);
  });
  it('N10 + N13: a credential revoked while recheck runs refuses the checkout', async () => {
    const w = await world();
    const recheck = async () => { await w.principals.revoke({ credentialId: w.credentialId }); return []; };
    const r = await w.reserve(w.ref, {}, { recheck });
    expect(r).toEqual({ codes: ['credential_revoked'], mandateId: w.ref, amountCents: 100, currency: 'USD' });
    expect(await w.row()).toMatchObject(UNSPENT);
  });
  it('the mandate is bound to its operator: the same agent id under another (or no) operator is a mismatch', async () => {
    const w = await world();
    for (const operatorId of ['KOP-BBBBBBBBBBBBBBBB', undefined, null]) expect((await w.reserve(w.ref, {}, { agent: { ...AGENT, operatorId } })).codes).toEqual(['mandate_agent_mismatch']);
    const { operatorId: _gone, ...unowned } = await w.row();
    await w.stores.mandates.update(unowned);
    expect((await w.reserve(w.ref, {}, { agent: { ...AGENT, operatorId: undefined } })).codes).toEqual(['mandate_agent_mismatch']);
    expect(await w.row()).toMatchObject(UNSPENT);
  });
  it('N13: recheck runs inside the mandate lock, before the reservation; any code refuses and nothing is reserved', async () => {
    const w = await world();
    const seen = [];
    const recheck = (codes) => async () => { seen.push([w.svc.withLock.size(), (await w.row()).spentCents]); return codes; };
    const refused = await w.reserve(w.ref, {}, { recheck: recheck(['key_revoked', 'operator_suspended']) });
    expect(refused).toEqual({ codes: ['key_revoked', 'operator_suspended'], mandateId: w.ref, amountCents: 100, currency: 'USD' });
    expect(await w.row()).toMatchObject(UNSPENT);
    expect((await w.reserve(w.ref, {}, { recheck: recheck([]) })).codes).toEqual(['reservation_ok']);
    expect((await w.reserve(w.ref, {}, { recheck: recheck(['key_revoked']) })).codes).toEqual(['key_revoked']);   // a repeated one too
    expect(seen).toEqual([[1, 0], [1, 0], [1, 100]]);
  });
  it('N13: a recheck that fails, answers something unreadable, or only info codes is an error, never a reservation', async () => {
    const w = await world();
    await expect(w.reserve(w.ref, {}, { recheck: async () => { throw Object.assign(new Error('x'), { code: 'ECONNRESET' }); } })).rejects.toMatchObject({ code: 'ECONNRESET' });
    for (const answer of [undefined, null, true, 'key_revoked', {}]) await expect(w.reserve(w.ref, {}, { recheck: async () => answer })).rejects.toMatchObject({ code: 'recheck_invalid' });
    for (const answer of [['operator_restricted'], ['reservation_ok']]) await expect(w.reserve(w.ref, {}, { recheck: async () => answer })).rejects.toMatchObject({ code: 'recheck_invalid' });
    await expect(w.reserve(w.ref, {}, { recheck: async () => ['no_such_code'] })).rejects.toMatchObject({ code: 'reason_code_unknown' });
    await expect(w.reserve(w.ref, {}, { recheck: ['key_revoked'] })).rejects.toThrow();
    expect(await w.row()).toMatchObject(UNSPENT);
    expect(w.svc.withLock.size()).toBe(0);
  });
  it('scope: a mandate with both lists needs both to match', async () => {
    const w = await world();
    const { ref } = await w.submit(w.doc({ counterparties: ['SLR-A1', 'SLR-B2'], categories: ['electronics'] }));
    expect((await w.reserve(ref, { counterparty: 'SLR-C3' })).codes).toEqual(['counterparty_out_of_scope']);
    expect((await w.reserve(ref, { category: 'toys' })).codes).toEqual(['category_out_of_scope']);
    expect((await w.reserve(ref, { counterparty: 'SLR-C3', category: 'toys' })).codes).toEqual(['counterparty_out_of_scope', 'category_out_of_scope']);
    expect(await w.stores.mandates.get(ref)).toMatchObject({ ...UNSPENT, scope: { counterparties: ['SLR-A1', 'SLR-B2'], categories: ['electronics'] } });
    expect((await w.reserve(ref, { counterparty: 'SLR-B2' })).codes).toEqual(['reservation_ok']);
  });
  it('N3: the same checkoutRef with another amount, counterparty or category conflicts and spends nothing', async () => {
    const w = await world();
    const first = await w.reserve(w.ref);
    expect(first).toMatchObject({ codes: ['reservation_ok'], ref: w.ref, mandateId: w.ref, amountCents: 100, currency: 'USD' });
    const before = await w.row();
    for (const over of [{ amountCents: 99 }, { counterparty: 'SLR-B2' }, { category: 'books' }]) {
      const r = await w.reserve(w.ref, over);
      expect(r.codes, JSON.stringify(over)).toEqual(['idempotency_conflict']);
      expect(r).not.toHaveProperty('reservationId');
      expect(await w.row()).toEqual(before);
    }
    expect(await w.reserve(w.ref)).toEqual({ ...first, codes: ['reservation_existing'] });
    expect(before).toMatchObject({ spentCents: 100, reservations: { [first.reservationId]: { amountCents: 100, requestId: REQ } } });
  });
  it('N11: reservations queued right after a revocation started are all refused', async () => {
    const w = await world();
    const revoking = w.svc.revokeByPrincipal(w.revocation(w.ref));
    const queued = Array.from({ length: 5 }, (_, i) => w.reserve(w.ref, { checkoutRef: `chk_queue_${i}` }));
    expect((await Promise.all(queued)).map(r => r.codes)).toEqual(Array(5).fill(['mandate_revoked']));
    expect((await revoking).codes).toEqual(['mandate_revoked_now']);
    expect(await w.row()).toMatchObject({ status: 'revoked', revokedBy: 'principal', spentCents: 0, reservations: {} });
  });
  it('wrongly typed or malformed fields are body_invalid', async () => {
    const w = await world();
    const bad = [
      ...['mandateId', 'checkoutRef', 'counterparty', 'currency', 'category'].flatMap(k => [[w.purchase(w.ref)[k]], 12345678, null, undefined, '', {}, true].map(v => ({ [k]: v }))),
      ...[NaN, Infinity, 0, -1, 1.5, '100', null, undefined, [100], 10000001].map(amountCents => ({ amountCents })),
      { extra: 1 }, { checkoutRef: 'short' }, { counterparty: 'a b' }, { category: 'weapons' }
    ];
    for (const over of bad) expect(await w.reserve(w.ref, over), JSON.stringify(over)).toEqual({ codes: ['body_invalid'] });
    for (const body of [null, undefined, [], 'x']) expect((await w.svc.reserve({ agent: AGENT, body, requestId: REQ })).codes).toEqual(['body_invalid']);
    expect(await w.row()).toMatchObject(UNSPENT);
  });
  it('a reservation always names the request that made it', async () => {
    const w = await world();
    for (const requestId of [undefined, null, 'x', [REQ], { principalId: 'x' }]) await expect(w.reserve(w.ref, {}, { requestId })).rejects.toMatchObject({ code: 'request_id_invalid' });
    expect(await w.row()).toMatchObject(UNSPENT);
  });
  it('a failed read or write is an error and reserves nothing; the same checkout then succeeds once', async () => {
    const w = await world();
    for (const call of ['getById kya_mandates', 'getById kya_principal_credentials', 'update kya_mandates']) {
      w.fail.next = call;
      await expect(w.reserve(w.ref), call).rejects.toMatchObject({ code: 'ECONNRESET' });
      expect(await w.row()).toMatchObject(UNSPENT);
    }
    expect((await w.reserve(w.ref)).codes).toEqual(['reservation_ok']);
    expect((await w.row()).spentCents).toBe(100);
  });
  it('an update that matched no row (the mandate was deleted meanwhile) is an error, not a reservation', async () => {
    const w = await world();
    const db = { ...w.raw, update: async () => ({ changes: 0 }) };
    const svc = new MandateService({ stores: createKyaStores({ getDb: () => db }), hasher, nonceStore: nonceStore(), clock: () => NOW });
    await expect(svc.reserve({ agent: AGENT, body: w.purchase(w.ref), requestId: REQ })).rejects.toMatchObject({ code: 'kya_row_missing' });
    await expect(svc.revokeByPrincipal(w.revocation(w.ref))).rejects.toMatchObject({ code: 'kya_row_missing' });
  });
  it('an unreadable clock or a corrupt total refuses', async () => {
    const w = await world();
    const svc = new MandateService({ stores: w.stores, hasher, clock: () => NaN });
    expect((await svc.reserve({ agent: AGENT, body: w.purchase(w.ref), requestId: REQ })).codes).toEqual(['mandate_invalid']);
    await w.stores.mandates.update({ ...(await w.row()), spentCents: -500 });
    expect((await w.reserve(w.ref)).codes).toEqual(['mandate_invalid']);
  });
});

describe('principal revocation: failures', () => {
  it('without a clear claim of the nonce nothing is revoked', async () => {
    const claims = [async () => 'unavailable', async () => undefined, async () => true, async () => 'OK'];
    for (const claim of claims) {
      const w = await world({ nonces: { claim } });
      expect((await w.svc.revokeByPrincipal(w.revocation(w.ref))).codes).toEqual(['replay_check_unavailable']);
      expect((await w.row()).status).toBe('active');
    }
    const none = await world({ nonces: null });
    expect((await none.svc.revokeByPrincipal(none.revocation(none.ref))).codes).toEqual(['replay_check_unavailable']);
    const broken = await world({ nonces: { claim: async () => { throw new Error('redis'); } } });
    await expect(broken.svc.revokeByPrincipal(broken.revocation(broken.ref))).rejects.toThrow('redis');
    expect((await broken.row()).status).toBe('active');
  });
  it('the nonce store sees a keyed hash and the full remember time only', async () => {
    const calls = [];
    const w = await world({ nonces: { claim: async (...a) => { calls.push(a); return 'claimed'; } } });
    await w.svc.revokeByPrincipal(w.revocation(w.ref));
    expect(calls).toEqual([[expect.stringMatching(/^knc_[a-p]{32}$/), NONCE_TTL_MS]]);
  });
  it('a write that failed after the nonce was claimed: the same statement completes the revocation, then it is a replay', async () => {
    const w = await world();
    const statement = w.revocation(w.ref);
    w.fail.next = 'update kya_mandates';
    await expect(w.svc.revokeByPrincipal(statement)).rejects.toMatchObject({ code: 'ECONNRESET' });
    expect((await w.row()).status).toBe('active');
    expect((await w.svc.revokeByPrincipal(statement)).codes).toEqual(['mandate_revoked_now']);
    expect((await w.row()).status).toBe('revoked');
    expect((await w.svc.revokeByPrincipal(statement)).codes).toEqual(['statement_replay']);
    expect(w.events.filter(e => e.type === 'mandate.revoked')).toHaveLength(1);
  });
  it('a revocation that was stored but reported as failed: no event, and the retry answers from the stored state', async () => {
    const w = await world();
    let lost = true;
    const db = { ...w.raw, update: async (...a) => { await w.raw.update(...a); if (lost) { lost = false; throw Object.assign(new Error('reply lost'), { code: 'ECONNRESET' }); } } };
    const events = [];
    const svc = new MandateService({ stores: createKyaStores({ getDb: () => db }), hasher, nonceStore: nonceStore(), publisher: { publishRegistry: (e) => { events.push(e); } }, clock: () => NOW });
    const statement = w.revocation(w.ref);
    await expect(svc.revokeByPrincipal(statement)).rejects.toMatchObject({ code: 'ECONNRESET' });
    expect((await svc.revokeByPrincipal(statement)).codes).toEqual(['statement_replay']);
    expect((await svc.revokeByPrincipal(w.revocation(w.ref))).codes).toEqual(['mandate_already_revoked']);
    expect([(await w.row()).status, events]).toEqual(['revoked', []]);
  });
  it('one statement sent 5 times in parallel revokes once', async () => {
    const w = await world();
    const s = w.revocation(w.ref);
    const res = await Promise.all(Array.from({ length: 5 }, () => w.svc.revokeByPrincipal(s)));
    expect(res.map(r => r.codes[0])).toEqual(['mandate_revoked_now', ...Array(4).fill('statement_replay')]);
  });
  it('an unreadable clock is outside every window', async () => {
    const w = await world();
    const svc = new MandateService({ stores: w.stores, hasher, nonceStore: nonceStore(), clock: () => NaN });
    expect((await svc.revokeByPrincipal(w.revocation(w.ref))).codes).toEqual(['statement_window']);
    expect((await w.svc.revokeByPrincipal(w.revocation(w.ref, { revokedAt: isoAt(NOW + 5001) }))).codes).toEqual(['statement_window']);
    expect((await w.row()).status).toBe('active');
  });
  it('another principal, another mandate, a malformed statement: refused', async () => {
    const w = await world();
    const other = testKey('principal-2');
    const { credentialId } = await w.principals.enroll({ principalId: 'BYR-OTHERONEXX', publicJwk: other.publicJwk });
    const run = (over, key, mandateId = w.ref) => w.svc.revokeByPrincipal({ ...w.revocation(w.ref, over, key), mandateId });
    // Codes only, exactly: `m` or `ref` would put the request on the mandate's agent, operator and run in the log.
    expect(await run({ credentialId }, other)).toEqual({ codes: ['statement_invalid'] });
    expect(await run({}, other)).toEqual({ codes: ['principal_signature_invalid'] });
    expect(await run({ revokedAt: isoAt(NOW - 61e3) })).toEqual({ codes: ['statement_window'] });
    expect(await run({ credentialId: 'KPC-AAAAAAAAAAAAAAAA' })).toEqual({ codes: ['credential_not_found'] });
    expect(await run({ mandateId: 'KMD-AAAAAAAAAAAAAAAA' }, w.pk, 'KMD-AAAAAAAAAAAAAAAA')).toEqual({ codes: ['mandate_not_found'] });
    expect(await run({}, w.pk, 'KMD-AAAAAAAAAAAAAAAA')).toEqual({ codes: ['statement_invalid'] });
    for (const id of [undefined, 5, [w.ref], 'x']) expect(await w.svc.revokeByPrincipal({ ...w.revocation(w.ref), mandateId: id })).toEqual({ codes: ['statement_invalid'] });
    for (const body of [null, [], {}, { ...w.revocation(w.ref).body, extra: 1 }]) expect(await w.svc.revokeByPrincipal({ mandateId: w.ref, body })).toEqual({ codes: ['body_invalid'] });
    expect((await w.row()).status).toBe('active');
    expect(w.svc.withLock.size()).toBe(0);
  });
  it('a mandate signature is not a revocation, and a revoked credential can still revoke its mandates', async () => {
    const w = await world();
    const s = w.revocation(w.ref);
    const wrongTag = signBytes(w.pk.privateKey, canonicalMandateBytes(s.body.revocation));
    expect((await w.svc.revokeByPrincipal({ ...s, body: { ...s.body, principalSignature: wrongTag } })).codes).toEqual(['principal_signature_invalid']);
    await w.principals.revoke({ credentialId: w.credentialId });
    expect((await w.svc.revokeByPrincipal(s)).codes).toEqual(['mandate_revoked_now']);
  });
  it('events carry ids and codes only; no row holds the raw principal id', async () => {
    const w = await world();
    await w.reserve(w.ref);
    await w.svc.revokeByPrincipal(w.revocation(w.ref));
    expect(w.events.map(e => e.type)).toEqual(['credential.enrolled', 'mandate.created', 'mandate.revoked']);
    expect(JSON.stringify(w.events)).not.toMatch(/BYR-|kpr_|SLR-|electronics|knc_/);
    expect(w.events.every(e => e.runId === RUN && e.simulated === true)).toBe(true);
    expect(JSON.stringify([...w.raw.tables].map(([n, rows]) => [n, [...rows]]))).not.toContain('BYR-ABCDEFGHIJ');
  });
});
