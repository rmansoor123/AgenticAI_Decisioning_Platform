// plan K1 Task 6 (R5, R6): deterministic KYB with reason codes; analyst-only transitions with a per-reviewer identity, the
// two-person rule, one audit entry per call (codes only); operator-signed registry operations validate strictly.
import { describe, it, expect, beforeEach } from 'vitest';
import { fakeQueryDb } from '../../../evaluation/shared/memory-query-db.js';
import { createKeyedHasher } from '../../../agents/core/agent-identity/hashing.js';
import { sanitizeAuditEvent, AUDIT_EVENT_TYPES } from '../../../agents/core/safety/governance/audit-log.js';
import { testKey } from '../../../agents/core/agent-identity/__tests__/helpers.js';
import { createKyaStores } from '../stores.js';
import { RegistryService, KyaError, KEY_LIMITS } from '../registry.js';
import { KyaPublisher } from '../events.js';
import { runKyb, loadKybData, normalizeLegalName } from '../kyb.js';
import { KYA_AUDIT_TYPES } from '../constants.js';
import { operatorIdFor, keyRefFor } from '../ids.js';

const NOW = Date.parse('2026-12-21T12:00:00.000Z');
const data = loadKybData();
const kyb = (o) => runKyb({ legalName: 'Northwind Agent Works Ltd', country: 'GB', registryNumber: 'SR-100101', contactDomain: 'northwind-agents.test', ...o }, { data, nowMs: NOW });

describe('KYB (synthetic, deterministic, $0)', () => {
  it('a clean application is approve with no codes', () => expect(kyb({})).toMatchObject({ version: 'kyb-v1', recommendation: 'approve', codes: [] }));
  it('review codes', () => {
    expect(kyb({ legalName: 'Northwind Agentworks' })).toMatchObject({ recommendation: 'review', codes: ['registry_name_mismatch'] });
    expect(kyb({ country: 'US' }).codes).toEqual(['registry_country_mismatch']);
    expect(kyb({ legalName: 'Orchard Gift Agents Ltd', registryNumber: 'SR-100109', contactDomain: 'orchard-gifts.test' })).toMatchObject({ recommendation: 'review', codes: ['domain_too_young'] });
    expect(kyb({ contactDomain: 'unknown.test' }).codes).toEqual(['domain_age_unknown']);
    expect(kyb({ registryNumber: 'SR-999999' }).codes).toEqual(['registry_not_found']);
  });
  it('decline codes beat review codes', () => {
    expect(kyb({ legalName: 'Darkpool Procurement Ltd', registryNumber: 'SR-900001', contactDomain: 'darkpool-proc.test' })).toMatchObject({ recommendation: 'decline' });
    expect(kyb({ legalName: 'Darkpool Procurement Ltd', registryNumber: 'SR-900001', contactDomain: 'darkpool-proc.test' }).codes).toEqual(['registry_not_found', 'sanctions_hit']);
    expect(kyb({ legalName: 'Quill Commerce Agents Ltd', registryNumber: 'SR-100113', contactDomain: 'quill-commerce.test' }).codes).toEqual(['registry_dissolved']);
    expect(kyb({ country: 'RU' }).codes).toEqual(['country_not_allowed', 'registry_country_mismatch']);
  });
  it('every data file is marked synthetic and the name rule is the one normalisation', () => {
    expect(Object.values(data.versions).every(Boolean)).toBe(true);
    expect(normalizeLegalName('  Northwind   AGENT Works Ltd ')).toBe('northwind agent works ltd');
  });
});

describe('analyst transitions', () => {
  let stores; let reg; let audits; let opId; const at = { now: NOW };
  const hasher = createKeyedHasher('ab'.repeat(32));
  const apply = async (application) => {
    const root = testKey(`root-${Math.random()}`);
    const r = await reg.applyOperator({ body: { ...application, rootKey: root.publicJwk }, runId: 'KSIM-1_20261221T1200', simulated: true });
    return { opId: r.ref, root, r };
  };
  beforeEach(async () => {
    const db = fakeQueryDb();
    stores = createKyaStores({ getDb: () => db });
    audits = [];
    reg = new RegistryService({ stores, hasher, publisher: null, getAudit: () => ({ record: async (e) => { audits.push(e); } }), kybData: data, clock: () => at.now });
    ({ opId } = await apply({ legalName: 'Northwind Agent Works Ltd', country: 'GB', registryNumber: 'SR-100101', contactDomain: 'northwind-agents.test' }));
  });
  const A = { reviewerId: 'kya1-a' }; const B = { reviewerId: 'kya1-b' };

  it('apply stores hashes and the KYB result, never the legal name, registry number or domain', async () => {
    const op = await stores.operators.get(opId);
    expect(op).toMatchObject({ status: 'pending', country: 'GB', kyb: { recommendation: 'approve' } });
    expect(op.legalNameHash).toMatch(/^kln_[a-p]{32}$/);
    expect(JSON.stringify(op)).not.toMatch(/northwind|SR-100101/i);
    const root = (await stores.keys.listWhere('operatorId', opId))[0];
    expect(root).toMatchObject({ role: 'operator_root', status: 'pending' });
    expect(Object.keys(root.publicJwk).sort()).toEqual(['crv', 'kty', 'x']);
  });
  it('KYB approve: one reviewer activates; the root key becomes active; exactly one audit entry, codes only', async () => {
    expect(await reg.activateOperator({ operatorId: opId, reasonCode: 'kyb_verified', reviewer: A })).toEqual({ status: 'active', pendingSecondReview: false });
    expect((await stores.operators.get(opId)).status).toBe('active');
    expect((await stores.keys.listWhere('operatorId', opId))[0].status).toBe('active');
    expect(audits.map(e => e.type)).toEqual([KYA_AUDIT_TYPES.activated]);
    expect(audits[0]).toMatchObject({ actor: 'kya1-a', subject: { kind: 'kya_operator', id: opId }, summary: { reasonCode: 'kyb_verified', from: 'pending', to: 'active', secondReviewer: false } });
    for (const e of audits) expect(() => sanitizeAuditEvent(e)).not.toThrow();
  });
  it('KYB review: two different reviewers; the same reviewer twice is refused; each call writes one entry', async () => {
    const { opId: op2 } = await apply({ legalName: 'Northwind Agentworks', country: 'GB', registryNumber: 'SR-100101', contactDomain: 'northwind-agents.test' });
    audits.length = 0;
    expect(await reg.activateOperator({ operatorId: op2, reasonCode: 'kyb_override_documented', reviewer: A })).toEqual({ status: 'pending', pendingSecondReview: true });
    await expect(reg.activateOperator({ operatorId: op2, reasonCode: 'kyb_override_documented', reviewer: A })).rejects.toMatchObject({ code: 'second_reviewer_required', status: 409 });
    expect(await reg.activateOperator({ operatorId: op2, reasonCode: 'kyb_override_documented', reviewer: B })).toEqual({ status: 'active', pendingSecondReview: false });
    expect(audits.map(e => e.type)).toEqual([KYA_AUDIT_TYPES.approvalRecorded, KYA_AUDIT_TYPES.activated]);
    expect(audits[1].summary.secondReviewer).toBe(true);
  });
  it('a first approval expires after 24 h', async () => {
    const { opId: op2 } = await apply({ legalName: 'Northwind Agentworks', country: 'GB', registryNumber: 'SR-100101', contactDomain: 'northwind-agents.test' });
    await reg.activateOperator({ operatorId: op2, reasonCode: 'kyb_override_documented', reviewer: A });
    at.now = NOW + 25 * 3600e3;
    try { expect((await reg.activateOperator({ operatorId: op2, reasonCode: 'kyb_override_documented', reviewer: B })).pendingSecondReview).toBe(true); } finally { at.now = NOW; }
  });
  it('restrict, suspend, reinstate (two reviewers from suspended), and refused transitions', async () => {
    await reg.activateOperator({ operatorId: opId, reasonCode: 'kyb_verified', reviewer: A });
    expect((await reg.restrictOperator({ operatorId: opId, reasonCode: 'verification_failures', reviewer: A })).status).toBe('restricted');
    expect((await reg.reinstateOperator({ operatorId: opId, reasonCode: 'appeal_upheld', reviewer: A })).status).toBe('active');
    expect((await reg.suspendOperator({ operatorId: opId, reasonCode: 'abuse_reports', reviewer: A })).status).toBe('suspended');
    await expect(reg.restrictOperator({ operatorId: opId, reasonCode: 'abuse_reports', reviewer: A })).rejects.toMatchObject({ code: 'transition_not_allowed' });
    expect((await reg.reinstateOperator({ operatorId: opId, reasonCode: 'appeal_upheld', reviewer: A })).pendingSecondReview).toBe(true);
    expect((await reg.reinstateOperator({ operatorId: opId, reasonCode: 'appeal_upheld', reviewer: B })).status).toBe('active');
  });
  it('identity and reason are required; unknown operators are 404; nothing happens on a refusal', async () => {
    await expect(reg.activateOperator({ operatorId: opId, reasonCode: 'kyb_verified', reviewer: null })).rejects.toMatchObject({ code: 'reviewer_required', status: 401 });
    await expect(reg.activateOperator({ operatorId: opId, reasonCode: 'because', reviewer: A })).rejects.toMatchObject({ code: 'reason_invalid', status: 400 });
    await expect(reg.activateOperator({ operatorId: operatorIdFor(testKey('none').keyid), reasonCode: 'kyb_verified', reviewer: A })).rejects.toMatchObject({ code: 'operator_not_found', status: 404 });
    expect(audits).toEqual([]);
    expect((await stores.operators.get(opId)).status).toBe('pending');
  });
  it('the six kya.* audit types are registered with the audit log', () => {
    for (const t of Object.values(KYA_AUDIT_TYPES)) expect(AUDIT_EVENT_TYPES).toContain(t);
  });
  it('KyaError carries a code and a status only', () => {
    const e = new KyaError('x_y', 409);
    expect([e.name, e.code, e.status]).toEqual(['KyaError', 'x_y', 409]);
  });
});

describe('KYB fails safe', () => {
  it('a wrongly typed domain is never looked up by its string form', () => {
    expect(kyb({ contactDomain: ['northwind-agents.test'] }).codes).toEqual(['domain_age_unknown']);
  });
  it('an unreadable registration date is an unknown age, not an old one', () => {
    const broken = { ...data, registeredOn: { 'northwind-agents.test': 'soon' } };
    expect(runKyb({ legalName: 'Northwind Agent Works Ltd', country: 'GB', registryNumber: 'SR-100101', contactDomain: 'northwind-agents.test' }, { data: broken, nowMs: NOW })).toMatchObject({ recommendation: 'review', codes: ['domain_age_unknown'] });
  });
  it('a code missing from both config lists still needs a review', () => {
    const gap = { ...data, config: { ...data.config, reviewCodes: [] } };
    expect(runKyb({ legalName: 'Northwind Agent Works Ltd', country: 'GB', registryNumber: 'SR-999999', contactDomain: 'northwind-agents.test' }, { data: gap, nowMs: NOW }).recommendation).toBe('review');
  });
});

const RUN = 'KSIM-1_20261221T1200';
const NORTHWIND = { legalName: 'Northwind Agent Works Ltd', country: 'GB', registryNumber: 'SR-100101', contactDomain: 'northwind-agents.test' };
const BLUEFIN = { legalName: 'Bluefin Shopping Assistants Inc', country: 'US', registryNumber: 'SR-100102', contactDomain: 'bluefin-assist.test' };
const VALID_TO = '2027-03-01T00:00:00.000Z';
const ALICE = { reviewerId: 'kya1-a' };
const ticks = async (n) => { for (let i = 0; i < n; i++) await new Promise(r => setImmediate(r)); };

/** The service on the slow memory db (every call yields), with the real publisher and everything it wrote observable. */
function world() {
  const db = fakeQueryDb({ slow: true });
  const stores = createKyaStores({ getDb: () => db });
  const audits = []; const events = []; const at = { now: NOW };
  const publisher = new KyaPublisher({ getStreaming: () => ({ produce: async (_t, _k, v) => { events.push(v); } }), log: () => {} });
  const reg = new RegistryService({ stores, hasher: createKeyedHasher('ab'.repeat(32)), publisher, getAudit: () => ({ record: async (e) => { audits.push(e); } }), kybData: data, clock: () => at.now });
  const rows = () => JSON.stringify([...db.tables].map(([n, t]) => [n, [...t]]));
  const written = async () => { await ticks(1); return JSON.stringify([rows(), audits, events]); };
  /** The next `op` on `table` fails once, before anything is written. */
  const failOnce = (op, table) => {
    const real = db[op];
    db[op] = async (n, ...a) => {
      if (n !== table) return real(n, ...a);
      db[op] = real;
      throw Object.assign(new Error('db_down'), { code: 'db_down' });
    };
  };
  const applyBody = (label, application) => ({ ...application, rootKey: testKey(label).publicJwk });
  /** An active operator with one agent and one key. */
  const operator = async (label, application) => {
    const { ref } = await reg.applyOperator({ body: applyBody(`${label}-root`, application), runId: RUN, simulated: true });
    await reg.activateOperator({ operatorId: ref, reasonCode: 'kyb_verified', reviewer: ALICE });
    const op = await stores.operators.get(ref);
    const agentId = (await reg.registerAgent({ operator: op, body: { agentRef: `${label}-agent-1`, purpose: 'shopping', categories: ['toys', 'books', 'toys'] } })).ref;
    const keyRef = (await register(op, agentId, `${label}-key-1`)).ref;
    return { op, agentId, keyRef };
  };
  const register = (op, agentId, label) => reg.registerKey({ operator: op, agentId, body: { publicKey: testKey(label).publicJwk, validTo: VALID_TO } });
  const rotate = (op, keyRef, label, o = {}) => reg.rotateKey({ operator: op, keyRef, body: { newPublicKey: testKey(label).publicJwk, overlapSec: 60, validTo: VALID_TO, ...o } });
  return { db, stores, reg, audits, events, publisher, at, written, failOnce, applyBody, operator, register, rotate };
}

describe('operator-signed registry operations', () => {
  it('register, rotate with an overlap, revoke: rows, run tags and events', async () => {
    const w = world();
    const { op, agentId, keyRef } = await w.operator('a', NORTHWIND);
    expect(await w.stores.agents.get(agentId)).toMatchObject({ operatorId: op.operatorId, categories: ['books', 'toys'], status: 'active', runId: RUN, simulated: true });
    expect(await w.register(op, agentId, 'a-key-1')).toEqual({ codes: ['key_exists'], ref: keyRef });
    const r = await w.rotate(op, keyRef, 'a-key-2');
    expect(r).toEqual({ codes: ['key_rotated'], ref: keyRefFor(testKey('a-key-2').keyid) });
    expect(await w.stores.keys.get(testKey('a-key-1').keyid)).toMatchObject({ status: 'rotated', replacedBy: r.ref, overlapUntil: '2026-12-21T12:01:00.000Z', runId: RUN, simulated: true });
    expect(await w.stores.keys.get(testKey('a-key-2').keyid)).toMatchObject({ status: 'active', agentId, role: 'agent', validTo: VALID_TO, runId: RUN, simulated: true });
    expect(await w.rotate(op, keyRef, 'a-key-3')).toEqual({ codes: ['key_rotated_out'] });
    expect(await w.reg.revokeKeyByOperator({ operator: op, keyRef: r.ref, body: { reasonCode: 'key_retired' } })).toEqual({ codes: ['key_revoked_now'], ref: r.ref });
    expect(await w.rotate(op, r.ref, 'a-key-3')).toEqual({ codes: ['key_revoked'] });
    await ticks(1);
    expect(w.events.map(e => e.type)).toEqual(['operator.applied', 'operator.activated', 'agent.registered', 'key.registered', 'key.rotated', 'key.revoked']);
    expect(w.events.every(e => e.runId === RUN && e.simulated === true)).toBe(true);
    expect(w.publisher.status()).toMatchObject({ failed: 0, dropped: 0 });
    expect(w.reg.withLock.size()).toBe(0);
  });

  it('every refusal has its exact code and writes nothing', async () => {
    const w = world();
    const a = await w.operator('a', NORTHWIND);
    const b = await w.operator('b', BLUEFIN);
    const jwk = testKey('unused').publicJwk;
    const keyBody = { publicKey: jwk, validTo: VALID_TO };
    const rotBody = { newPublicKey: jwk, overlapSec: 60, validTo: VALID_TO };
    const agentBody = { agentRef: 'b-agent-2', purpose: 'shopping', categories: ['toys'] };
    const rk = (o, agentId = b.agentId) => () => w.reg.registerKey({ operator: b.op, agentId, body: { ...keyBody, ...o } });
    const rot = (o, keyRef = b.keyRef) => () => w.reg.rotateKey({ operator: b.op, keyRef, body: { ...rotBody, ...o } });
    const rev = (o, keyRef = b.keyRef) => () => w.reg.revokeKeyByOperator({ operator: b.op, keyRef, body: { reasonCode: 'other', ...o } });
    const ra = (o) => () => w.reg.registerAgent({ operator: b.op, body: { ...agentBody, ...o } });
    const app = (o) => () => w.reg.applyOperator({ body: { ...w.applyBody('c-root', NORTHWIND), ...o }, runId: RUN, simulated: true });
    const past = '2026-12-21T11:59:59.999Z';
    const beyond = new Date(NOW + KEY_LIMITS.maxValidityMs + 1).toISOString();
    const TABLE = [
      ['register a key on another operator\'s agent', rk({}, a.agentId), 'agent_mismatch'],
      ['register a key on no agent', () => w.reg.registerKey({ operator: b.op, agentId: undefined, body: keyBody }), 'agent_mismatch'],
      ['rotate another operator\'s key', rot({}, a.keyRef), 'operator_mismatch'],
      ['revoke another operator\'s key', rev({}, a.keyRef), 'operator_mismatch'],
      ['register a key that another operator holds', rk({ publicKey: testKey('a-key-1').publicJwk }), 'key_in_use'],
      ['register a root key', rk({ publicKey: testKey('b-root').publicJwk }), 'key_in_use'],
      ['register an own existing key', rk({ publicKey: testKey('b-key-1').publicJwk }), 'key_exists'],
      ['rotate to an existing key', rot({ newPublicKey: testKey('a-key-1').publicJwk }), 'key_in_use'],
      ['rotate a key to itself', rot({ newPublicKey: testKey('b-key-1').publicJwk }), 'key_in_use'],
      ['rotate the root key', rot({}, b.op.rootKeyRef), 'key_role_mismatch'],
      ['revoke the root key', rev({}, b.op.rootKeyRef), 'key_role_mismatch'],
      ['rotate an unknown key', rot({}, keyRefFor('none')), 'key_not_found'],
      ['revoke an unknown key', rev({}, keyRefFor('none')), 'key_not_found'],
      ['rotate a malformed key ref', rot({}, ''), 'key_not_found'],
      ['revoke a malformed key ref', rev({}, null), 'key_not_found'],
      ['register: validTo in the past', rk({ validTo: past }), 'body_invalid'],
      ['register: validTo beyond 365 days', rk({ validTo: beyond }), 'body_invalid'],
      ['register: validTo not a string', rk({ validTo: NOW }), 'body_invalid'],
      ['register: an extra field', rk({ note: 'x' }), 'body_invalid'],
      ['register: a private key', rk({ publicKey: { ...jwk, d: 'x' } }), 'body_invalid'],
      ['rotate: validTo in the past', rot({ validTo: past }), 'body_invalid'],
      ['rotate: validTo beyond 365 days', rot({ validTo: beyond }), 'body_invalid'],
      ['rotate: overlapSec over a day', rot({ overlapSec: 86401 }), 'body_invalid'],
      ['rotate: overlapSec negative', rot({ overlapSec: -1 }), 'body_invalid'],
      ['rotate: overlapSec a string', rot({ overlapSec: '60' }), 'body_invalid'],
      ['rotate: an extra field', rot({ note: 'x' }), 'body_invalid'],
      ['revoke: an extra field', rev({ note: 'x' }), 'body_invalid'],
      ['revoke: an unlisted reason', rev({ reasonCode: 'because' }), 'body_invalid'],
      ['revoke: a reason in an array', rev({ reasonCode: ['other'] }), 'body_invalid'],
      ['agent: an extra field', ra({ note: 'x' }), 'body_invalid'],
      ['agent: agentRef missing its value', ra({ agentRef: undefined }), 'body_invalid'],
      ['agent: agentRef in an array', ra({ agentRef: ['b-agent-2'] }), 'body_invalid'],
      ['agent: no category', ra({ categories: [] }), 'body_invalid'],
      ['agent: unlisted purpose', ra({ purpose: 'spying' }), 'body_invalid'],
      ['agent: already registered', ra({ agentRef: 'b-agent-1' }), 'agent_exists'],
      ['apply: an extra field', app({ note: 'x' }), 'body_invalid'],
      ['apply: contactDomain in an array', app({ contactDomain: ['darkpool-proc.test'] }), 'body_invalid'],
      ['apply: a numeric registryNumber', app({ registryNumber: 100101 }), 'body_invalid'],
      ['apply: country in an array', app({ country: ['GB'] }), 'body_invalid'],
      ['apply: legalName in an array', app({ legalName: ['Northwind Agent Works Ltd'] }), 'body_invalid'],
      ['apply: a private root key', app({ rootKey: { ...jwk, d: 'x' } }), 'body_invalid'],
      ['apply: the root key is an agent key', app({ rootKey: testKey('a-key-1').publicJwk }), 'key_in_use'],
      ['apply: the operator exists', app({ rootKey: testKey('a-root').publicJwk }), 'operator_exists']
    ];
    const before = await w.written();
    for (const [name, call, code] of TABLE) {
      const r = await call();
      expect([name, r.codes]).toEqual([name, [code]]);
      expect([name, await w.written() === before]).toEqual([name, true]);
    }
  });
  it('the limits themselves are allowed', async () => {
    const w = world();
    const { op, keyRef } = await w.operator('a', NORTHWIND);
    expect((await w.rotate(op, keyRef, 'a-key-2', { overlapSec: 86400, validTo: new Date(NOW + KEY_LIMITS.maxValidityMs).toISOString() })).codes).toEqual(['key_rotated']);
  });
  it('nothing from the application is stored, published or audited', async () => {
    const w = world();
    const raw = /northwind|agent works|SR-100101|sr-100101|agentworks/i;
    const { ref } = await w.reg.applyOperator({ body: w.applyBody('n-root', { ...NORTHWIND, legalName: 'Northwind Agentworks' }), runId: RUN, simulated: true });
    await w.reg.activateOperator({ operatorId: ref, reasonCode: 'kyb_override_documented', reviewer: ALICE });
    const waiting = await w.stores.operators.get(ref);
    expect(waiting.pendingApproval).toEqual({ action: 'activate', reviewerId: 'kya1-a', reasonCode: 'kyb_override_documented', at: '2026-12-21T12:00:00.000Z' });
    expect(Object.keys(waiting.kyb).sort()).toEqual(['checkedAt', 'codes', 'recommendation', 'version']);
    expect(await w.written()).not.toMatch(raw);
    await w.reg.activateOperator({ operatorId: ref, reasonCode: 'kyb_override_documented', reviewer: { reviewerId: 'kya1-b' } });
    await w.reg.suspendOperator({ operatorId: ref, reasonCode: 'abuse_reports', reviewer: ALICE });
    const op = await w.stores.operators.get(ref);
    expect(op.history).toEqual([
      { action: 'activate_approval', reviewerId: 'kya1-a', reasonCode: 'kyb_override_documented', at: '2026-12-21T12:00:00.000Z' },
      { action: 'activate', reviewerId: 'kya1-b', reasonCode: 'kyb_override_documented', at: '2026-12-21T12:00:00.000Z', firstReviewerId: 'kya1-a' },
      { action: 'suspend', reviewerId: 'kya1-a', reasonCode: 'abuse_reports', at: '2026-12-21T12:00:00.000Z' }
    ]);
    expect(await w.written()).not.toMatch(raw);
    expect(w.events.length).toBe(3);
    expect(w.audits.length).toBe(3);
  });
});

describe('one key row, one owner', () => {
  const owners = async (w, label) => {
    const { keyid } = testKey(label);
    return [...(w.db.tables.get('kya_keys') ?? [])].filter(([id]) => id === keyid).map(([, r]) => r.data);
  };
  it('two parallel rotations to one new key: exactly one wins', async () => {
    const w = world();
    const { op, agentId, keyRef } = await w.operator('a', NORTHWIND);
    const other = (await w.register(op, agentId, 'a-key-2')).ref;
    const rs = await Promise.all([w.rotate(op, keyRef, 'a-new'), w.rotate(op, other, 'a-new')]);
    expect(rs.map(r => r.codes[0]).sort()).toEqual(['key_in_use', 'key_rotated']);
    const statuses = (await w.stores.keys.listWhere('agentId', agentId)).map(k => k.status).sort();
    expect(statuses).toEqual(['active', 'active', 'rotated']);
  });
  it('one operator registers a key while another rotates to it: one owner, whoever starts first', async () => {
    for (const rotationFirst of [true, false]) {
      const w = world();
      const a = await w.operator('a', NORTHWIND);
      const b = await w.operator('b', BLUEFIN);
      const calls = [() => w.rotate(a.op, a.keyRef, 'shared'), () => w.register(b.op, b.agentId, 'shared')];
      const rs = await Promise.all((rotationFirst ? calls : [...calls].reverse()).map(f => f()));
      const [rotated, registered] = rotationFirst ? rs : [...rs].reverse();
      expect([rotated.codes[0], registered.codes[0]].filter(c => c === 'key_in_use').length).toBe(1);
      const winner = rotated.codes[0] === 'key_rotated' ? a : b;
      expect(await owners(w, 'shared')).toMatchObject([{ operatorId: winner.op.operatorId, agentId: winner.agentId }]);
      expect((await w.stores.keys.get(testKey('a-key-1').keyid)).status).toBe(winner === a ? 'rotated' : 'active');
    }
  });
  it('an application and a registration with one key: one owner', async () => {
    for (const lead of [0, 1, 2, 3]) {
      const w = world();
      const a = await w.operator('a', NORTHWIND);
      const applying = w.reg.applyOperator({ body: w.applyBody('shared', BLUEFIN), runId: RUN, simulated: true });
      await ticks(lead);
      const [applied, registered] = await Promise.all([applying, w.register(a.op, a.agentId, 'shared')]);
      expect([applied.codes[0], registered.codes[0]].filter(c => c === 'key_in_use').length).toBe(1);
      const [row] = await owners(w, 'shared');
      expect(row.role).toBe(applied.codes[0] === 'operator_pending' ? 'operator_root' : 'agent');
    }
  });
  it('an activation racing a platform revocation: the key ends revoked, whatever the timing', async () => {
    for (const lead of [0, 1, 2, 3, 4, 5, 6]) {
      for (const activationFirst of [true, false]) {
        const w = world();
        const { ref } = await w.reg.applyOperator({ body: w.applyBody('a-root', NORTHWIND), runId: RUN, simulated: true });
        const { rootKeyRef } = await w.stores.operators.get(ref);
        const activate = () => w.reg.activateOperator({ operatorId: ref, reasonCode: 'kyb_verified', reviewer: ALICE });
        const revoke = () => w.reg.revokeKeyByPlatform({ keyRef: rootKeyRef, reasonCode: 'key_compromise_suspected', reviewer: ALICE });
        const first = (activationFirst ? activate : revoke)();
        await ticks(lead);
        await Promise.all([first, (activationFirst ? revoke : activate)()]);
        expect([lead, activationFirst, (await w.stores.keys.get(testKey('a-root').keyid)).status]).toEqual([lead, activationFirst, 'revoked']);
      }
    }
  });
});

describe('a failed write can be retried', () => {
  const applied = async (w, application = NORTHWIND) => (await w.reg.applyOperator({ body: w.applyBody('a-root', application), runId: RUN, simulated: true })).ref;
  it.each(['kya_keys', 'kya_operators'])('activation: an update of %s failing once, then exactly one audit entry', async (table) => {
    const w = world();
    const operatorId = await applied(w);
    w.failOnce('update', table);
    const call = () => w.reg.activateOperator({ operatorId, reasonCode: 'kyb_verified', reviewer: ALICE });
    await expect(call()).rejects.toMatchObject({ code: 'db_down' });
    expect((await w.stores.operators.get(operatorId)).status).toBe('pending');
    expect(w.audits).toEqual([]);
    expect(await call()).toEqual({ status: 'active', pendingSecondReview: false });
    expect((await w.stores.keys.get(testKey('a-root').keyid)).status).toBe('active');
    expect(w.audits.map(e => e.type)).toEqual([KYA_AUDIT_TYPES.activated]);
  });
  it('application: the operator row failing once, then the retry completes on its own pending root key', async () => {
    const w = world();
    w.failOnce('insert', 'kya_operators');
    await expect(applied(w)).rejects.toMatchObject({ code: 'db_down' });
    const key = await w.stores.keys.get(testKey('a-root').keyid);
    expect(key.status).toBe('pending');
    w.at.now = NOW + 5000;
    const operatorId = await applied(w);
    expect(await w.stores.operators.get(operatorId)).toMatchObject({ status: 'pending', rootKeyRef: key.keyRef, runId: RUN, simulated: true });
    expect(await w.stores.keys.listWhere('operatorId', operatorId)).toEqual([key]);
    expect((await w.reg.activateOperator({ operatorId, reasonCode: 'kyb_verified', reviewer: ALICE })).status).toBe('active');
  });
  it('application: a root key revoked after a half-finished attempt stays revoked', async () => {
    const w = world();
    w.failOnce('insert', 'kya_operators');
    await expect(applied(w)).rejects.toMatchObject({ code: 'db_down' });
    await w.reg.revokeKeyByPlatform({ keyRef: keyRefFor(testKey('a-root').keyid), reasonCode: 'key_compromise_suspected', reviewer: ALICE });
    expect(await w.reg.applyOperator({ body: w.applyBody('a-root', NORTHWIND), runId: RUN, simulated: true })).toEqual({ codes: ['key_in_use'] });
    expect((await w.stores.keys.get(testKey('a-root').keyid)).status).toBe('revoked');
  });
  it('rotation: whichever write fails, the same request completes on a retry', async () => {
    for (const [op, nth] of [['insert', 1], ['update', 1], ['update', 2]]) {
      const w = world();
      const { op: operator, agentId, keyRef } = await w.operator('a', NORTHWIND);
      const real = w.db[op];
      let seen = 0;
      w.db[op] = async (...a) => { if (a[0] === 'kya_keys' && ++seen === nth) throw Object.assign(new Error('db_down'), { code: 'db_down' }); return real(...a); };
      await expect(w.rotate(operator, keyRef, 'a-new')).rejects.toMatchObject({ code: 'db_down' });
      expect((await w.stores.keys.get(testKey('a-key-1').keyid)).status).toBe('active');
      expect(await w.rotate(operator, keyRef, 'a-new')).toEqual({ codes: ['key_rotated'], ref: keyRefFor(testKey('a-new').keyid) });
      expect((await w.stores.keys.listWhere('agentId', agentId)).map(k => k.status).sort()).toEqual(['active', 'rotated']);
      await ticks(1);
      expect(w.events.filter(e => e.type === 'key.rotated').length).toBe(1);
    }
  });
  it('rotation: a retry never takes a key that was registered on its own, or that was revoked meanwhile', async () => {
    const w = world();
    const { op, agentId, keyRef } = await w.operator('a', NORTHWIND);
    await w.register(op, agentId, 'a-own');
    expect(await w.rotate(op, keyRef, 'a-own')).toEqual({ codes: ['key_in_use'] });
    const real = w.db.update;
    let seen = 0;
    w.db.update = async (...a) => { if (a[0] === 'kya_keys' && ++seen === 2) throw Object.assign(new Error('db_down'), { code: 'db_down' }); return real(...a); };
    await expect(w.rotate(op, keyRef, 'a-new')).rejects.toMatchObject({ code: 'db_down' });
    const newRef = keyRefFor(testKey('a-new').keyid);
    await w.reg.revokeKeyByPlatform({ keyRef: newRef, reasonCode: 'key_compromise_suspected', reviewer: ALICE });
    expect(await w.rotate(op, keyRef, 'a-new')).toEqual({ codes: ['key_in_use'] });
    expect((await w.stores.keys.get(testKey('a-new').keyid)).status).toBe('revoked');
  });
});

describe('analyst calls: identities, key revocation, malformed ids', () => {
  it('two parallel first approvals by one reviewer never activate', async () => {
    const w = world();
    const { ref } = await w.reg.applyOperator({ body: w.applyBody('a-root', { ...NORTHWIND, legalName: 'Northwind Agentworks' }), runId: RUN, simulated: true });
    const call = () => w.reg.activateOperator({ operatorId: ref, reasonCode: 'kyb_override_documented', reviewer: ALICE });
    const rs = await Promise.allSettled([call(), call()]);
    expect(rs.map(r => r.value?.pendingSecondReview ?? r.reason.code)).toEqual([true, 'second_reviewer_required']);
    expect((await w.stores.operators.get(ref)).status).toBe('pending');
    expect(w.audits.length).toBe(1);
  });
  it('a stored first approval without a valid reviewer does not count', async () => {
    const w = world();
    const { ref } = await w.reg.applyOperator({ body: w.applyBody('a-root', { ...NORTHWIND, legalName: 'Northwind Agentworks' }), runId: RUN, simulated: true });
    await w.stores.operators.update({ ...(await w.stores.operators.get(ref)), pendingApproval: { action: 'activate', at: '2026-12-21T12:00:00.000Z' } });
    expect((await w.reg.activateOperator({ operatorId: ref, reasonCode: 'kyb_override_documented', reviewer: ALICE })).pendingSecondReview).toBe(true);
  });
  it('a platform revocation is immediate, audited once, and refused the second time', async () => {
    const w = world();
    const { op, agentId, keyRef } = await w.operator('a', NORTHWIND);
    w.audits.length = 0;
    const call = (o = {}) => w.reg.revokeKeyByPlatform({ keyRef, reasonCode: 'key_compromise_suspected', reviewer: ALICE, ...o });
    await expect(call({ reviewer: { reviewerId: ['kya1-a'] } })).rejects.toMatchObject({ code: 'reviewer_required', status: 401 });
    await expect(call({ reasonCode: 'other' })).rejects.toMatchObject({ code: 'reason_invalid', status: 400 });
    for (const bad of [undefined, '', keyRefFor('none')]) await expect(w.reg.revokeKeyByPlatform({ keyRef: bad, reasonCode: 'abuse_reports', reviewer: ALICE })).rejects.toMatchObject({ code: 'key_not_found', status: 404 });
    expect(w.audits).toEqual([]);
    expect(await call()).toEqual({ status: 'revoked' });
    await expect(call()).rejects.toMatchObject({ code: 'key_already_revoked', status: 409 });
    expect(w.audits).toEqual([{ type: KYA_AUDIT_TYPES.keyRevoked, actor: 'kya1-a', subject: { kind: 'kya_key', id: keyRef }, summary: { reasonCode: 'key_compromise_suspected', role: 'agent', from: 'active' }, refs: [keyRef, op.operatorId, agentId] }]);
    expect(sanitizeAuditEvent(w.audits[0])).toEqual(w.audits[0]);
    expect(await w.stores.keys.get(testKey('a-key-1').keyid)).toMatchObject({ status: 'revoked', revokedBy: 'platform', revocationReason: 'key_compromise_suspected' });
  });
  it('a malformed operator id is not found', async () => {
    const w = world();
    for (const bad of [undefined, null, '', 'x', ['KOP-ABCDEFGHIJKLMNOP']]) await expect(w.reg.suspendOperator({ operatorId: bad, reasonCode: 'abuse_reports', reviewer: ALICE })).rejects.toMatchObject({ code: 'operator_not_found', status: 404 });
  });
});
