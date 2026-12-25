// backend/services/kya/__tests__/agent-evidence.test.js — plan K4 Task 2, ruling 4 and U1-U5.
import { describe, it, expect, beforeEach } from 'vitest';
import { readFileSync } from 'fs';
import { fakeQueryDb } from '../../../evaluation/shared/memory-query-db.js';
import { createKeyedHasher } from '../../../agents/core/agent-identity/hashing.js';
import { signBytes } from '../../../agents/core/agent-identity/signing.js';
import { canonicalMandateBytes } from '../../../agents/core/agent-identity/mandate.js';
import { proposeLiability, LIABILITY_RULES } from '../../../agents/core/agent-identity/liability.js';
import { testKey } from '../../../agents/core/agent-identity/__tests__/helpers.js';
import { createKyaStores } from '../stores.js';
import { PrincipalService } from '../principals.js';
import { MandateService } from '../mandates.js';
import { HIJACK_CONFIG } from '../hijack.js';
import { checkoutIdFor } from '../ids.js';
import { AgentEvidence } from '../liability/agent-evidence.js';

const NOW = Date.parse('2026-12-24T12:00:00.000Z');
const iso = (d) => new Date(NOW + d).toISOString();
const hasher = createKeyedHasher('ab'.repeat(32));
const AGENT = { agentId: 'KAG-AAAAAAAAAAAAAAAA', operatorId: 'KOP-AAAAAAAAAAAAAAAA' };
const REQ = 'KRQ-AAAAAAAAAAAAAAAA';
const REQ2 = 'KRQ-BBBBBBBBBBBBBBBB';
const KEY_REF = 'KKY-AAAAAAAAAAAAAAAA';
const purchase = { amountCents: 4999, currency: 'USD', counterparty: 'SLR-A1' };
const VERIFIED = { requestId: REQ, checkoutId: checkoutIdFor(REQ), result: 'verified', codes: [], amountCents: 4999, currency: 'USD', hijack: { version: HIJACK_CONFIG.version, level: 0, signals: [], pagesRead: 3, degraded: false } };
let stores, mandates, evidence, mandateId, reservationId, credentialId, verification;

/** One checkout through the real mandate service, and the request row the verifier would log for it. */
async function checkout(requestId, checkoutRef, body = {}) {
  const r = await mandates.reserve({ agent: AGENT, requestId, body: { mandateId, checkoutRef, category: 'electronics', ...purchase, ...body } });
  await stores.requests.put({ requestId, ts: iso(0), codes: r.codes, keyId: 'k1', keyRef: KEY_REF, ...AGENT, mandateId, reservationId: r.reservationId ?? null });
  return r;
}
beforeEach(async () => {
  const db = fakeQueryDb(); stores = createKyaStores({ getDb: () => db }); verification = structuredClone(VERIFIED);
  const principal = testKey('principal-1');
  ({ credentialId } = await new PrincipalService({ stores, hasher, clock: () => NOW }).enroll({ principalId: 'BYR-ABCDEFGHIJ', publicJwk: principal.publicJwk }));
  mandates = new MandateService({ stores, hasher, clock: () => NOW });
  const doc = { v: 1, credentialId, agentId: AGENT.agentId, currency: 'USD', perPurchaseCapCents: 10000, cumulativeCapCents: 20000, categories: ['electronics'], issuedAt: iso(-1000), expiresAt: iso(7 * 86400e3), nonce: 'A'.repeat(22) };
  mandateId = (await mandates.submit({ agent: AGENT, body: { mandate: doc, principalSignature: signBytes(principal.privateKey, canonicalMandateBytes(doc)) } })).ref;
  await stores.keys.put({ keyId: 'k1', keyRef: KEY_REF, status: 'active' });
  ({ reservationId } = await checkout(REQ, 'chk_ref_0001'));
  evidence = new AgentEvidence({ stores, verificationOf: async () => verification });
});
const input = (p = {}, requestId = REQ) => ({ requestRef: requestId, checkoutId: checkoutIdFor(requestId), purchase: { ...purchase, ...p } });
const facts = (i = input()) => evidence.forRepresentment(i);
const finding = async (i = input()) => proposeLiability((await evidence.forLiability(i)).facts);
const rule = async (p) => (await finding(input(p))).rule;
const codesOf = (list) => list.map(x => x.code);
const key = async (o) => stores.keys.update({ ...(await stores.keys.get('k1')), ...o });
const mandate = async (o) => stores.mandates.update({ ...(await stores.mandates.get(mandateId)), ...o });
const request = async (o) => stores.requests.update({ ...(await stores.requests.get(REQ)), ...o });

describe('agent evidence', () => {
  it('a clean purchase supports; the values carry no identifier', async () => {
    expect(await facts()).toEqual({ agent_signature: 'verified', mandate_signature: 'valid', mandate_scope: 'in_scope', agent_key: 'good', mandate_cap: 100, mandate_expiry: '2026-12-31', agent_requests: 1 });
    expect(await rule()).toBe('authorised_purchase');
    const { facts: f, refs } = await evidence.forLiability(input());
    expect(JSON.stringify(f)).not.toMatch(/K[A-Z]{2}-|CHK-|SLR-/);
    expect(refs).toEqual({ requestId: REQ, ...AGENT, mandateId, keyRef: KEY_REF });
  });
  it('a mandate row edited after signing is not evidence: signature invalid or scope unchanged', async () => {
    const m = await stores.mandates.get(mandateId);
    await mandate({ scope: { ...m.scope, perPurchaseCapCents: 1 } });   // the row's scope is not trusted, the signed document is
    expect((await facts()).mandate_scope).toBe('in_scope');
    await mandate({ canonical: m.canonical.replace('10000', '99999') });
    expect(await facts()).toMatchObject({ mandate_signature: 'invalid', mandate_scope: null, mandate_cap: null });
    expect(await rule()).toBe('evidence_inconsistent');
  });
  it('more reserved than the signed document allows in all: inconsistent, whatever cap the row names', async () => {
    const m = await stores.mandates.get(mandateId);
    await mandate({ reservations: { 'KRS-BBBBBBBBBBBBBBBB': { ...m.reservations[reservationId], amountCents: 15002, requestId: REQ2 }, ...m.reservations } });
    expect(await rule()).toBe('evidence_inconsistent');
  });
  it('charged differently from what was reserved: inconsistent', async () => {
    expect(await rule({ amountCents: 5000 })).toBe('evidence_inconsistent'); expect(await rule({ counterparty: 'SLR-B2' })).toBe('evidence_inconsistent'); expect(await rule({ currency: 'EUR' })).toBe('evidence_inconsistent');
  });
  it('a purchase the caller cannot describe is not in scope', async () => {
    const f = await finding({ ...input(), purchase: null });
    expect(f).toMatchObject({ party: null, rule: 'evidence_inconsistent' });
    expect(codesOf(f.unknown)).toContain('amount_not_compared');
  });
  it.each([['key_compromised', 1000, 'compromised', 'key_compromised'], ['key_compromise_suspected', 1000, 'suspected', 'key_compromise_suspected'], ['key_retired', 1000, 'good', 'authorised_purchase']])('key revoked later as %s', async (revocationReason, d, value, expected) => {
    await key({ status: 'revoked', revokedAt: iso(d), revocationReason });
    expect((await facts()).agent_key).toBe(value); expect(await rule()).toBe(expected);
  });
  it.each([[1000], [0]])('mandate revoked %i ms after the purchase does not undo it', async (d) => { await mandate({ status: 'revoked', revokedAt: iso(d) }); expect(await rule()).toBe('authorised_purchase'); });
  it('mandate revoked before a purchase that was accepted: the records contradict each other', async () => { await mandate({ status: 'revoked', revokedAt: iso(-1) }); expect(await rule()).toBe('evidence_inconsistent'); });
});

describe('the reservation (U3)', () => {
  it('held: in scope, with a note', async () => {
    expect((await facts()).mandate_scope).toBe('in_scope');
    const f = await finding();
    expect(f.party).toBe('principal'); expect(codesOf(f.unknown)).toEqual(['payment_outcome_not_seen']);
  });
  it('settled: in scope, nothing open', async () => {
    expect(await mandates.settle({ mandateId, reservationId, requestId: REQ, outcome: 'settled' })).toBe('settled');
    const f = await finding();
    expect(f.party).toBe('principal'); expect(f.unknown).toEqual([]);
  });
  it('released: KYA believes the purchase failed, so nobody is proposed and nothing supports it', async () => {
    expect(await mandates.settle({ mandateId, reservationId, requestId: REQ, outcome: 'released' })).toBe('released');
    expect(await finding()).toMatchObject({ party: null, rule: 'evidence_inconsistent' });
    expect((await facts()).mandate_scope).toBeNull();
  });
  it('made by another request: not this purchase', async () => {
    await checkout(REQ2, 'chk_ref_0001');   // the same checkout sent again: reservation_existing
    verification = { ...verification, requestId: REQ2, checkoutId: checkoutIdFor(REQ2) };
    expect(await finding(input({}, REQ2))).toMatchObject({ party: null, rule: 'evidence_inconsistent' });
    expect((await facts()).agent_requests).toBe(null);   // the row at hand is another request's: no evidence for REQ
    verification = structuredClone(VERIFIED);
    expect((await facts()).agent_requests).toBe(2);
  });
});

describe('refused checkouts that were accepted', () => {
  const refusedAs = async (codes, body) => {
    const r = await checkout(REQ2, 'chk_ref_0002', body);
    expect(r.codes).toEqual(codes);
    verification = { ...verification, requestId: REQ2, checkoutId: checkoutIdFor(REQ2), result: 'invalid', codes, amountCents: r.amountCents, currency: r.currency };
    return input(body, REQ2);
  };
  it('outside the mandate: the operator, and the counterparty was never compared (A5)', async () => {
    const i = await refusedAs(['over_per_purchase_cap'], { amountCents: 10001 });
    const { facts: f } = await evidence.forLiability(i);
    expect(f).toMatchObject({ signatureVerified: true, scope: 'out_of_scope', reservation: 'none', compared: { amount: 'same', currency: 'same', counterparty: 'not_compared' }, hijackSignal: null, hijackGap: 'not_checked' });
    expect(proposeLiability(f)).toMatchObject({ party: 'operator', rule: 'outside_mandate' });
    expect(await facts(i)).toMatchObject({ agent_signature: 'verified', mandate_scope: 'out_of_scope', agent_requests: null });
  });
  it('a revoked credential: the agent\'s signature is still good, the platform carries it (U2)', async () => {
    await stores.credentials.update({ ...(await stores.credentials.get(credentialId)), status: 'revoked' });
    const i = await refusedAs(['credential_revoked'], {});
    const { facts: f } = await evidence.forLiability(i);
    expect(f).toMatchObject({ signatureVerified: true, scope: 'unavailable' });
    expect(proposeLiability(f)).toMatchObject({ party: 'platform', rule: 'accepted_invalid' });
    expect((await facts(i)).agent_signature).toBe('verified');
  });
  it('another amount than the agent signed: the records contradict each other', async () => {
    const i = await refusedAs(['over_per_purchase_cap'], { amountCents: 10001 });
    expect(await finding({ ...i, purchase: { ...i.purchase, amountCents: 10002 } })).toMatchObject({ party: null, rule: 'evidence_inconsistent' });
  });
});

describe('the agent\'s signature comes from the request\'s keyRef', () => {
  it('no keyRef: the key was only claimed, whatever the codes say', async () => {
    await request({ keyRef: null });
    expect(await rule()).toBe('accepted_unverified');
    expect(await facts()).toMatchObject({ agent_signature: null, agent_key: null });
    await request({ keyRef: null, codes: ['signature_invalid'] });
    expect((await facts()).agent_signature).toBe('not_verified');
    expect(await finding()).toMatchObject({ party: 'platform', rule: 'accepted_invalid' });
  });
  it('a claimed key that was compromised is not the operator\'s fault', async () => {
    await key({ status: 'revoked', revokedAt: iso(1000), revocationReason: 'key_compromised' });
    await request({ keyRef: null, codes: ['replay_check_unavailable'] });
    expect(await finding()).toMatchObject({ party: null, rule: 'accepted_unverified' });
  });
  it('a key that was refused for its status is not in good standing', async () => {
    await request({ codes: ['key_revoked'] });
    expect(await facts()).toMatchObject({ agent_signature: 'verified', agent_key: null });
  });
});

describe('signs of manipulation', () => {
  it.each([[2, false, 'hijack_suspected'], [1, false, 'authorised_purchase'], [0, true, 'evidence_missing'], [3, true, 'hijack_suspected']])('hijack level %i, degraded %s', async (level, degraded, expected) => { Object.assign(verification.hijack, { level, degraded }); expect(await rule()).toBe(expected); });
  it('the page limit has a reason of its own (U5)', async () => {
    Object.assign(verification.hijack, { degraded: true, pagesRead: HIJACK_CONFIG.maxPages });
    expect(await finding()).toMatchObject({ party: null, rule: 'page_limit_reached' });
    verification.hijack.version = 'kya-hijack-v0';   // another version had another limit
    expect(await rule()).toBe('evidence_missing');
    Object.assign(verification.hijack, { version: HIJACK_CONFIG.version, degraded: false });   // exactly the limit, all looked at
    expect(await rule()).toBe('authorised_purchase');
  });
  it('an unusual purchase is said, not judged', async () => {
    Object.assign(verification.hijack, { level: 1, signals: ['category_outside_agent'] });
    expect(codesOf((await finding()).limits)).toContain('unusual_for_agent');
  });
  it('no verification row: nobody looked, so nobody is proposed', async () => { verification = null; expect(await rule()).toBe('evidence_missing'); });
  it('the number in the rules is the one of the held-out report, for the detector in use, and the page limit is its limit', () => {
    const report = JSON.parse(readFileSync(new URL(`../../../evaluation/kya/reports/${LIABILITY_RULES.detector.report}`, import.meta.url), 'utf8'));
    const { count, of } = report.hijack.recall;   // a miss of an incomplete check counts as a miss
    expect(LIABILITY_RULES.detector).toMatchObject({ found: count, of, version: report.config.version, maxPages: HIJACK_CONFIG.maxPages });
    expect(HIJACK_CONFIG.version).toBe(report.config.version);
  });
});

describe('a reference is evidence for its own checkout only', () => {
  it('taken from another checkout', async () => {
    const other = { ...input(), checkoutId: checkoutIdFor(REQ2) };
    for (const v of [verification, null]) {
      verification = v;
      const f = await finding(other);
      expect(f.rule).toBe('evidence_missing'); expect(codesOf(f.unknown)).toEqual(['request_of_another_checkout']);
      expect((await facts(other)).agent_signature).toBeNull();
    }
    verification = { ...VERIFIED, checkoutId: checkoutIdFor(REQ2) };
    expect(await rule()).toBe('evidence_missing');
  });
  it('an unknown request or a malformed reference gives nothing', async () => {
    for (const requestRef of [REQ2, 'x', null]) {
      const i = { ...input(), requestRef, checkoutId: requestRef === REQ2 ? checkoutIdFor(REQ2) : input().checkoutId };
      expect(new Set(Object.values(await facts(i)))).toEqual(new Set([null]));
      expect((await finding(i)).rule).toBe('evidence_missing');
    }
  });
  it('a failed read is thrown, never read as missing evidence', async () => {
    stores.mandates.get = async () => { throw Object.assign(new Error('x'), { code: 'kya_store_timeout' }); };
    await expect(evidence.forLiability(input())).rejects.toMatchObject({ code: 'kya_store_timeout' });
  });
});
