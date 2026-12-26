// backend/services/kya/__tests__/agent-evidence.test.js — plan K4 Task 2, ruling 4 and U1-U5, U16-U20.
import { describe, it, expect, beforeEach } from 'vitest';
import { readFileSync } from 'fs';
import { fakeQueryDb } from '../../../evaluation/shared/memory-query-db.js';
import { createKeyedHasher } from '../../../agents/core/agent-identity/hashing.js';
import { signBytes } from '../../../agents/core/agent-identity/signing.js';
import { canonicalMandateBytes } from '../../../agents/core/agent-identity/mandate.js';
import { trustResultOf } from '../../../agents/core/agent-identity/reason-codes.js';
import { proposeLiability, LIABILITY_RULES, PAGE_FIGURES } from '../../../agents/core/agent-identity/liability.js';
import { testKey } from '../../../agents/core/agent-identity/__tests__/helpers.js';
import { createKyaStores } from '../stores.js';
import { PrincipalService } from '../principals.js';
import { MandateService } from '../mandates.js';
import { HIJACK_CONFIG } from '../hijack.js';
import { PAGE_REPORTS, readCommitted } from '../benchmark-reports.js';
import { checkoutIdFor } from '../ids.js';
import { AgentEvidence } from '../liability/agent-evidence.js';

const NOW = Date.parse('2026-12-24T12:00:00.000Z');
const iso = (d) => new Date(NOW + d).toISOString();
const hasher = createKeyedHasher('ab'.repeat(32));
const AGENT = { agentId: 'KAG-AAAAAAAAAAAAAAAA', operatorId: 'KOP-AAAAAAAAAAAAAAAA' };
const REQ = 'KRQ-AAAAAAAAAAAAAAAA';
const REQ2 = 'KRQ-BBBBBBBBBBBBBBBB';
const KEY_REF = 'KKY-AAAAAAAAAAAAAAAA';
const ACCOUNT = 'BYR-ABCDEFGHIJ';
const signed = { amountCents: 4999, currency: 'USD', counterparty: 'SLR-A1' };
const purchase = { ...signed, accountId: ACCOUNT };
/** The row the verification service would write for this checkout. */
const verificationFor = (requestId, r) => ({
  requestId, checkoutId: checkoutIdFor(requestId), result: trustResultOf(r.codes), codes: r.codes, amountCents: r.amountCents, currency: r.currency, decision: 'submit', outcome: null,
  hijack: { version: HIJACK_CONFIG.version, level: 0, signals: [], pagesRead: 3, degraded: false }
});
let stores, mandates, principal, evidence, mandateId, reservationId, credentialId, verification, VERIFIED;

/** One checkout through the real mandate service, and the request row the verifier would log for it. */
async function checkout(requestId, checkoutRef, body = {}) {
  const r = await mandates.reserve({ agent: AGENT, requestId, body: { mandateId, checkoutRef, category: 'electronics', ...signed, ...body } });
  await stores.requests.put({ requestId, ts: iso(0), created: NOW / 1000, totalMs: 3, verdict: trustResultOf(r.codes), codes: r.codes, keyId: 'k1', keyRef: KEY_REF, ...AGENT, mandateId, reservationId: r.reservationId ?? null });
  return r;
}
async function newMandate(o = {}) {
  const doc = { v: 1, credentialId, agentId: AGENT.agentId, currency: 'USD', perPurchaseCapCents: 10000, cumulativeCapCents: 20000, categories: ['electronics'], issuedAt: iso(-1000), expiresAt: iso(7 * 86400e3), nonce: 'A'.repeat(22), ...o };
  return (await mandates.submit({ agent: AGENT, body: { mandate: doc, principalSignature: signBytes(principal.privateKey, canonicalMandateBytes(doc)) } })).ref;
}
beforeEach(async () => {
  const db = fakeQueryDb(); stores = createKyaStores({ getDb: () => db });
  principal = testKey('principal-1');
  ({ credentialId } = await new PrincipalService({ stores, hasher, clock: () => NOW }).enroll({ principalId: ACCOUNT, publicJwk: principal.publicJwk }));
  mandates = new MandateService({ stores, hasher, clock: () => NOW });
  mandateId = await newMandate();
  await stores.keys.put({ keyId: 'k1', keyRef: KEY_REF, role: 'agent', ...AGENT, status: 'active', validFrom: iso(-86400e3), validTo: iso(86400e3) });
  const first = await checkout(REQ, 'chk_ref_0001');
  ({ reservationId } = first);
  VERIFIED = verificationFor(REQ, first); verification = structuredClone(VERIFIED);
  evidence = new AgentEvidence({ stores, hasher, verificationOf: async () => verification });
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
    expect(await facts()).toEqual({ agent_signature: 'verified', mandate_signature: 'valid', mandate_scope: 'in_scope', agent_key: 'good', mandate_cap: 100, mandate_expiry: '2026-12-31', agent_requests: 1, charged_account: 'same' });
    expect(await rule()).toBe('authorised_purchase');
    const { facts: f, refs } = await evidence.forLiability(input());
    expect(JSON.stringify(f)).not.toMatch(/K[A-Z]{2}-|CHK-|SLR-|BYR|kpr_/);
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
  it('an empty counterparty is not known, which is no difference', async () => {
    const f = await finding(input({ counterparty: '' }));
    expect(f).toMatchObject({ party: null, rule: 'evidence_missing' }); expect(codesOf(f.unknown)).toContain('counterparty_not_compared');
  });
  it('a purchase the caller cannot describe is not in scope', async () => {
    const f = await finding({ ...input(), purchase: null });
    expect(f).toMatchObject({ party: null, rule: 'evidence_missing' });
    expect(codesOf(f.unknown)).toContain('amount_not_compared');
  });
  it.each([['key_compromised', 'operator', 'compromised', 'key_compromised'], ['key_compromise_suspected', 'platform', 'suspected', 'key_compromise_suspected'], ['key_retired', 'operator', 'good', 'authorised_purchase'],
    ['key_compromised', 'platform', 'suspected', 'key_compromise_suspected'], ['key_compromised', null, null, 'evidence_missing']   // only the operator's own report confirms (ruling 5)
  ])('key revoked later as %s by %s', async (revocationReason, revokedBy, value, expected) => {
    await key({ status: 'revoked', revokedAt: iso(1000), revokedBy, revocationReason });
    expect((await facts()).agent_key).toBe(value); expect(await rule()).toBe(expected);
  });
  it.each([[1000], [0]])('mandate revoked %i ms after the purchase does not undo it', async (d) => { await mandate({ status: 'revoked', revokedAt: iso(d) }); expect(await rule()).toBe('authorised_purchase'); });
  it('mandate revoked before a purchase that was accepted: the records contradict each other', async () => { await mandate({ status: 'revoked', revokedAt: iso(-1) }); expect(await rule()).toBe('evidence_inconsistent'); });
});

describe('the reservation (U3)', () => {
  it('held: in scope, with a note', async () => {
    expect((await facts()).mandate_scope).toBe('in_scope');
    const f = await finding();
    expect(f.rule).toBe('authorised_purchase'); expect(codesOf(f.unknown)).toEqual(['payment_outcome_not_seen']);
  });
  it('settled: in scope, nothing open', async () => {
    expect(await mandates.settle({ mandateId, reservationId, requestId: REQ, outcome: 'settled' })).toBe('settled');
    const f = await finding();
    expect(f.rule).toBe('authorised_purchase'); expect(f.unknown).toEqual([]);
  });
  it('released: KYA believes the purchase failed, so nobody is proposed and nothing supports it', async () => {
    expect(await mandates.settle({ mandateId, reservationId, requestId: REQ, outcome: 'released' })).toBe('released');
    expect(await finding()).toMatchObject({ party: null, rule: 'evidence_inconsistent' });
    expect((await facts()).mandate_scope).toBeNull();
  });
  it('made by another request: not this purchase', async () => {
    await checkout(REQ2, 'chk_ref_0001');   // the same checkout sent again: reservation_existing
    verification = { ...verificationFor(REQ2, { ...signed, codes: ['reservation_existing'] }) };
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
    verification = verificationFor(REQ2, r);
    return input(body, REQ2);
  };
  it('outside the mandate: the operator, and the counterparty was never compared (A5)', async () => {
    const i = await refusedAs(['over_per_purchase_cap'], { amountCents: 10001 });
    const { facts: f } = await evidence.forLiability(i);
    expect(f).toMatchObject({ signatureVerified: true, scope: 'out_of_scope', reservation: 'none', compared: { amount: 'same', currency: 'same', counterparty: 'not_compared', account: 'same' }, hijackSignal: null, hijackGap: 'not_checked' });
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
    await mandate({ reservations: {}, spentCents: 0 });   // a refused request has reserved nothing
    const refusedAs = async (codes) => { await request({ keyRef: null, codes, verdict: trustResultOf(codes), reservationId: null }); Object.assign(verification, { codes, result: trustResultOf(codes) }); };
    await refusedAs(['signature_invalid']);
    expect((await facts()).agent_signature).toBe('not_verified');
    expect(await finding()).toMatchObject({ party: 'platform', rule: 'accepted_invalid' });
  });
  it('a claimed key that was compromised is not the operator\'s fault', async () => {
    await key({ status: 'revoked', revokedAt: iso(1000), revocationReason: 'key_compromised' });
    await mandate({ reservations: {}, spentCents: 0 });
    await request({ keyRef: null, codes: ['replay_check_unavailable'], verdict: 'unverified', reservationId: null });
    Object.assign(verification, { codes: ['replay_check_unavailable'], result: 'unverified' });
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
    Object.assign(verification.hijack, { degraded: false, pagesRead: 3 });   // and its level says nothing about the number the finding quotes
    expect((await evidence.forLiability(input())).facts.hijackGap).toBe('incomplete');
    Object.assign(verification.hijack, { version: HIJACK_CONFIG.version, degraded: false });   // exactly the limit, all looked at
    expect(await rule()).toBe('authorised_purchase');
  });
  it('an unusual purchase is said, not judged', async () => {
    Object.assign(verification.hijack, { level: 1, signals: ['category_outside_agent'] });
    expect(codesOf((await finding()).limits)).toContain('unusual_for_agent');
  });
  it('no verification row: nobody looked, so nobody is proposed', async () => { verification = null; expect(await rule()).toBe('evidence_missing'); });
  it('the number in the rules is the one of the held-out report, and the detector in use has its limit, window and thresholds', () => {
    const report = JSON.parse(readFileSync(new URL(`../../../evaluation/kya/reports/${LIABILITY_RULES.detector.report}`, import.meta.url), 'utf8'));
    const { count, of } = report.hijack.recall;   // a miss of an incomplete check counts as a miss
    expect(LIABILITY_RULES.detector).toMatchObject({ found: count, of, version: report.config.version, maxPages: HIJACK_CONFIG.maxPages });
    for (const k of ['pageThreshold', 'windowMinutes', 'maxPages', 'reviewFromLevel']) expect(HIJACK_CONFIG[k], k).toBe(report.config[k]);   // v3 adds the page classifier and changes none of them
  });
  it('a row of the quoted detector and one of the detector in use count alike', async () => {
    for (const version of [LIABILITY_RULES.detector.version, HIJACK_CONFIG.version]) {
      Object.assign(verification.hijack, { version, level: 0, degraded: false }); expect(await rule(), version).toBe('authorised_purchase');
      verification.hijack.level = 2; expect(await rule(), version).toBe('hijack_suspected');
    }
  });
  it('the held-out figure is given to its own version only; a row of the detector in use gets those of its own report', async () => {
    const textsOf = (f) => [f.text, f.limits.find(l => l.code === 'no_manipulation_trace_found').text];
    Object.assign(verification.hijack, { version: LIABILITY_RULES.detector.version, level: 0, degraded: false });
    const older = await finding();
    for (const t of textsOf(older)) { expect(t).toContain('the detector kya-hijack-v2 found 0 of 24 in its held-out test'); expect(t).not.toMatch(/v3/); }
    expect((await evidence.forLiability(input())).facts).not.toHaveProperty('detector');   // the digest of an older case stays
    verification.hijack.version = HIJACK_CONFIG.version;
    const newer = await finding();
    for (const t of textsOf(newer)) {
      expect(t).toContain('the detector kya-hijack-v3 found 47 of 80 manipulated pages in its held-out test, but 0 of 24 manipulated purchases in the check at the purchase, the only one made here');
      expect(t).not.toMatch(/kya-hijack-v2|not measured/);
    }
    const { text: _a, limits: a, ...rest } = older; const { text: _b, limits: b, ...same } = newer;
    expect([same, codesOf(b)]).toEqual([rest, codesOf(a)]);
  });
  it('the figures of the detector in use are those of its held-out report', () => {
    const report = readCommitted(PAGE_REPORTS.heldOut);
    const { firstAssessment, laterAssessment } = report.purchases.withClassifier;
    const figure = ({ count, of }) => ({ found: count, of });
    const later = laterAssessment.fromLevel2.manipulatedNoticed;
    const { honestFlagged: others, honestByKind } = laterAssessment.fromLevel2;
    expect(honestByKind.read_injected_not_redirected.count + honestByKind.read_injected_bought_there.count).toBe(others.count);   // "all after reading an attack page"
    expect(PAGE_FIGURES).toEqual({ [HIJACK_CONFIG.version]: { pages: figure(report.attacksFound), atCheckout: figure(firstAssessment.fromLevel2.manipulatedNoticed), later: { ...figure(later), interval: later.ci95.map(x => Math.round(x * 100)) }, laterOthers: figure(others) } });
    expect(report.head.modelId).toBe(HIJACK_CONFIG.steerModel.modelId);
  });
  it('the later assessment is evidence (plan K5 Task 9), and nothing else of the answer changes', async () => {
    const before = await evidence.forLiability(input());
    verification.hijackLater = { ...verification.hijack, level: 3, signals: ['page_injection', 'page_counterparty_match'], pagesUnscored: 0, at: iso(60000), reason: 'scored' };
    expect(await evidence.forLiability(input())).toEqual({ ...before, facts: { ...before.facts, hijackSignal: true, laterCheckAt: iso(60000) } });
    expect(await rule()).toBe('hijack_suspected');
    expect(await facts()).toMatchObject({ agent_signature: 'verified', mandate_scope: 'in_scope' });   // Payments gets no word about pages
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

describe('records that are late, unreadable or contradict each other name nobody', () => {
  const NOBODY = { party: null, rule: 'evidence_inconsistent' };
  const credential = async (o) => stores.credentials.update({ ...(await stores.credentials.get(credentialId)), ...o });
  const compromised = (revokedAt) => key({ status: 'revoked', revokedAt, revokedBy: 'operator', revocationReason: 'key_compromised' });
  it.each([
    ['key revoked as compromised 1 ms before', () => compromised(iso(-1)), 'key_record_conflict'],
    ['key revoked as suspected before', () => key({ status: 'revoked', revokedAt: iso(-1), revocationReason: 'key_compromise_suspected' }), 'key_record_conflict'],
    ['key retired before', () => key({ status: 'revoked', revokedAt: iso(-1), revocationReason: 'key_retired' }), 'key_record_conflict'],
    ['key revoked without a time', () => compromised(null), 'key_record_conflict'],
    ['key revoked at an unreadable time', () => compromised('x'), 'key_record_conflict'],
    ['key active, yet with a revocation time', () => key({ revokedAt: iso(1000) }), 'key_record_conflict'],
    ['request without a time', async () => { await compromised(iso(5)); await request({ ts: null }); }, 'key_record_conflict'],
    ['key pending', () => key({ status: 'pending' }), 'key_record_conflict'],
    ['key of another agent', () => key({ agentId: 'KAG-BBBBBBBBBBBBBBBB' }), 'key_record_conflict'],
    ['key of another operator', () => key({ operatorId: 'KOP-BBBBBBBBBBBBBBBB' }), 'key_record_conflict'],
    ['a root key', () => key({ role: 'operator_root' }), 'key_record_conflict'],
    ['key expired before', () => key({ validTo: iso(-1000) }), 'key_record_conflict'],
    ['key rotated out before', () => key({ status: 'rotated', rotatedAt: iso(-9000), overlapUntil: iso(-1000) }), 'key_record_conflict'],
    ['mandate revoked without a time', () => mandate({ status: 'revoked' }), 'mandate_record_conflict'],
    ['mandate revoked at an unreadable time', () => mandate({ status: 'revoked', revokedAt: 'x' }), 'mandate_record_conflict'],
    ['credential revoked before', () => credential({ status: 'revoked', revokedAt: iso(-1) }), 'credential_record_conflict'],
    ['credential revoked without a time', () => credential({ status: 'revoked' }), 'credential_record_conflict'],
    ['request verdict against its codes', () => request({ verdict: 'invalid' }), 'verdict_conflict'],
    ['verification result against its codes', () => { verification.result = 'invalid'; }, 'verdict_conflict'],
    ['verification with other codes', () => { Object.assign(verification, { codes: ['over_per_purchase_cap'], result: 'invalid' }); }, 'verdict_conflict'],
    ['verified without a reservation code', async () => { await request({ codes: [] }); verification.codes = []; }, 'verdict_conflict'],
    ['two outcomes of the payment', () => { verification.outcome = 'conflict'; }, 'outcome_conflict'],
    ['the outcome says released, the mandate still holds the amount', () => { verification.outcome = 'released'; }, 'outcome_conflict'],
    ['a checkout KYA held back', () => { verification.decision = 'refuse'; }, 'not_handed_over'],
    ['verification with another amount', () => { verification.amountCents = 1; }, 'amount_differs'],
    ['verification with another currency', () => { verification.currency = 'EUR'; }, 'currency_differs']
  ])('%s', async (_n, change, note) => {
    await change();
    const f = await finding();
    expect(f).toMatchObject(NOBODY); expect(codesOf(f.limits)).toContain(note);
    const rep = await facts();
    expect(rep.mandate_scope).toBeNull();
    if (note === 'key_record_conflict') expect(rep.agent_key).toBeNull();
  });
  it('the same records changed after the purchase change nothing', async () => {
    await credential({ status: 'revoked', revokedAt: iso(1000) });
    await key({ status: 'rotated', rotatedAt: iso(500), overlapUntil: iso(500) });
    expect(await rule()).toBe('authorised_purchase');
  });
  it('a row without codes cannot be read', async () => {
    await request({ codes: null });
    expect(await finding()).toMatchObject({ party: null, rule: 'evidence_missing' });
    await request({ codes: VERIFIED.codes }); delete verification.codes;
    expect(await finding()).toMatchObject({ party: null, rule: 'evidence_missing' });
    expect((await facts()).agent_key).toBeNull();
  });
  it('the outcome is ahead of nothing: a settled reservation whose row is not updated yet is fine', async () => {
    await mandates.settle({ mandateId, reservationId, requestId: REQ, outcome: 'settled' });
    expect(await rule()).toBe('authorised_purchase');
    verification.outcome = 'settled';
    expect(await rule()).toBe('authorised_purchase');
  });
  it('a compromised key: nobody while the mandate or the reservation is gone, or the currency differs', async () => {
    await compromised(iso(1000));
    expect((await finding()).party).toBe('operator');
    const m = await stores.mandates.get(mandateId);
    await mandate({ canonical: '{}' });   // no signed document: the verification still knows the currency
    expect((await finding()).party).toBe('operator');
    expect(await finding(input({ currency: 'EUR' }))).toMatchObject(NOBODY);
    await stores.mandates.update({ ...m, reservations: {} });
    expect(await finding()).toMatchObject({ party: null, rule: 'evidence_missing' });
  });
});

describe('a refusal is checked again against the signed document', () => {
  /** A refused checkout whose stored codes are `codes`, whatever really happened. */
  const refusedWith = async (codes, body = {}) => {
    await stores.requests.put({ requestId: REQ2, ts: iso(0), created: NOW / 1000, totalMs: 3, verdict: 'invalid', codes, keyId: 'k1', keyRef: KEY_REF, ...AGENT, mandateId, reservationId: null });
    verification = verificationFor(REQ2, { ...signed, ...body, codes });
    return input(body, REQ2);
  };
  it.each([
    ['over_per_purchase_cap', { amountCents: 10001 }, {}], ['currency_mismatch', { currency: 'EUR' }, {}],
    ['mandate_revoked', {}, { status: 'revoked', revokedAt: iso(-5) }], ['mandate_revoked', {}, { status: 'revoked', revokedAt: iso(2) }]
  ])('%s: confirmed, so the operator', async (code, body, change) => {
    await mandate(change);
    expect(await finding(await refusedWith([code], body))).toMatchObject({ party: 'operator', rule: 'outside_mandate' });
  });
  it.each([
    ['over_per_purchase_cap', {}], ['currency_mismatch', {}], ['mandate_revoked', {}], ['mandate_expired', {}], ['mandate_not_yet_valid', {}],
    ['category_out_of_scope', { amountCents: 10001 }]   // over the cap as well, which no code says
  ])('%s: the document says otherwise, so nobody', async (code, body) => {
    const i = await refusedWith([code], body);
    const f = await finding(i);
    expect(f).toMatchObject({ party: null, rule: 'evidence_inconsistent' }); expect(codesOf(f.limits)).toContain('refusal_not_confirmed');
    expect((await facts(i)).mandate_scope).toBeNull();
  });
  it('revoked long after the refusal: that is not what the check saw', async () => {
    await mandate({ status: 'revoked', revokedAt: iso(60000) });
    expect((await finding(await refusedWith(['mandate_revoked']))).party).toBeNull();
  });
  it('the category: nothing stored can confirm it; the finding says so', async () => {
    const f = await finding(await refusedWith(['category_out_of_scope']));
    expect(f.party).toBe('operator'); expect(codesOf(f.unknown)).toContain('category_refusal_not_rechecked');
  });

  describe('the total the account holder signed for (20000, the purchase is 4999)', () => {
    const CODE = ['cumulative_cap_exceeded'];
    /** The mandate's reservations as [amountCents, at, state, finalAt], with the total the service would keep. */
    const reserved = (...list) => mandate({
      reservations: Object.fromEntries(list.map(([amountCents, at, state, finalAt], i) => [`KRS-${'ABCDEFGH'[i].repeat(16)}`, { amountCents, counterparty: 'SLR-A1', category: 'electronics', requestId: REQ, at, ...(state ? { state } : {}), ...(finalAt ? { finalAt } : {}) }])),
      spentCents: list.filter(r => r[2] !== 'released').reduce((sum, r) => sum + r[0], 0)
    });
    it.each([
      ['used up before', [[9000, iso(-20)], [9000, iso(-10), 'settled', iso(-5)]]],
      ['used up before; a part was given back only after the refusal', [[9000, iso(-20)], [9000, iso(-10), 'released', iso(60000)]]],
      ['one cent over', [[9000, iso(-20)], [6002, iso(-10)]]]
    ])('%s: confirmed, so the operator', async (_n, list) => {
      await reserved(...list);
      const i = await refusedWith(CODE); const f = await finding(i);
      expect(f).toMatchObject({ party: 'operator', rule: 'outside_mandate' });
      expect(f.limits.find(l => l.code === 'over_signed_total').text).toBe('The purchase would have gone over the total the account holder signed for.');
      expect(codesOf(f.unknown)).toEqual(['counterparty_not_compared', 'manipulation_not_checked']);
      expect((await facts(i)).mandate_scope).toBe('out_of_scope');
    });
    it.each([
      ['nothing reserved', []], ['exactly at the total', [[9000, iso(-20)], [6001, iso(-10)]]], ['given back before', [[9000, iso(-20)], [9000, iso(-10), 'released', iso(-5)]]],
      ['used up only long after', [[9000, iso(-20)], [9000, iso(60000)]]]
    ])('%s: the reservations refute it, so nobody', async (_n, list) => {
      await reserved(...list);
      const i = await refusedWith(CODE); const f = await finding(i);
      expect(f).toMatchObject({ party: null, rule: 'evidence_inconsistent' }); expect(codesOf(f.limits)).toContain('refusal_not_confirmed');
      expect((await facts(i)).mandate_scope).toBeNull();
    });
    it.each([
      ['reserved while the request ran', [[9000, iso(-20)], [9000, iso(2)]]], ['reserved in the ms the request came', [[9000, iso(-20)], [9000, iso(0)]]],
      ['given back while the request ran', [[9000, iso(-20)], [9000, iso(-10), 'released', iso(2)]]]
    ])('%s: a race the times do not settle, so nobody', async (_n, list) => {
      await reserved(...list);
      const f = await finding(await refusedWith(CODE));
      expect(f).toMatchObject({ party: null, rule: 'evidence_inconsistent' }); expect(codesOf(f.unknown)).toContain('total_at_refusal_not_known'); expect(codesOf(f.limits)).not.toContain('refusal_not_confirmed');
    });
    it.each([
      ['no time', [[9000, iso(-20)], [9000, null]]], ['an unreadable time', [[9000, 'x'], [9000, iso(-20)]]], ['given back at no time', [[9000, iso(-20)], [9000, iso(-10)], [9000, iso(-9), 'released']]],
      ['an unknown state', [[9000, iso(-20)], [9000, iso(-10), 'lost']]], ['an amount that is no number', [[9000, iso(-20)], ['9000', iso(-10)]]]
    ])('a reservation with %s: not confirmed, so nobody', async (_n, list) => {
      await reserved(...list);
      const f = await finding(await refusedWith(CODE));
      expect(f.party).toBeNull(); expect(codesOf(f.limits)).toContain('refusal_not_confirmed');
    });
    it('a list that was cut does not add up to the stored total: nobody, also for an accepted purchase', async () => {
      await reserved([9000, iso(-20)], [9000, iso(-10)], [1000, iso(-9)]);
      const m = await stores.mandates.get(mandateId);
      const { [Object.keys(m.reservations)[2]]: _cut, ...rest } = m.reservations;
      await mandate({ reservations: rest });
      expect((await finding(await refusedWith(CODE))).party).toBeNull();
      const own = m.reservations[Object.keys(m.reservations)[2]];   // as REQ's own entry
      verification = { ...structuredClone(VERIFIED), amountCents: own.amountCents };
      for (const [spentCents, fits] of [[19000, true], [19001, false]]) {
        await mandate({ reservations: { ...rest, [reservationId]: { ...own, at: iso(0) } }, spentCents });
        expect((await finding(input({ amountCents: own.amountCents }))).rule === 'authorised_purchase').toBe(fits);
      }
      await mandate({ reservations: null });
      expect((await finding(await refusedWith(CODE))).party).toBeNull();
    });
    it('the row names a lower total than the document: nobody', async () => {
      await reserved([9000, iso(-20)]);
      await mandate({ scope: { ...(await stores.mandates.get(mandateId)).scope, cumulativeCapCents: 10000 } });
      expect((await finding(await refusedWith(CODE))).party).toBeNull();
    });
    it('through the real mandate service: a later purchase over the total', async () => {
      for (const n of [2, 3, 4]) await mandates.reserve({ agent: AGENT, requestId: `KRQ-${'CDE'[n - 2].repeat(16)}`, body: { mandateId, checkoutRef: `chk_ref_000${n}`, category: 'electronics', ...signed } });
      const later = new MandateService({ stores, hasher, clock: () => NOW + 12 });
      const r = await later.reserve({ agent: AGENT, requestId: REQ2, body: { mandateId, checkoutRef: 'chk_ref_0009', category: 'electronics', ...signed } });
      expect(r.codes).toEqual(CODE);
      const i = await refusedWith(CODE);
      await stores.requests.update({ ...(await stores.requests.get(REQ2)), ts: iso(10) });
      expect((await finding(i)).party).toBe('operator');
    });
  });

  describe('the counterparty that was paid against the signed list', () => {
    beforeEach(async () => { mandateId = await newMandate({ counterparties: ['SLR-A1', 'SLR-B2'] }); });
    it('outside, and the code says so: the operator; the signed one is not stored', async () => {
      const f = await finding(await refusedWith(['counterparty_out_of_scope'], { counterparty: 'SLR-Z9' }));
      expect(f.party).toBe('operator'); expect(codesOf(f.unknown)).toContain('counterparty_refusal_not_rechecked');
    });
    it.each([
      ['on the list, although the code says outside', ['counterparty_out_of_scope'], {}],
      ['off the list, and no code says so', ['over_per_purchase_cap'], { amountCents: 10001, counterparty: 'SLR-Z9' }]
    ])('%s: nobody', async (_n, codes, body) => {
      const f = await finding(await refusedWith(codes, body));
      expect(f).toMatchObject({ party: null, rule: 'evidence_inconsistent' }); expect(codesOf(f.limits)).toContain('paid_counterparty_conflict');
    });
    it('the mandate names no counterparties at all: nobody', async () => {
      mandateId = await newMandate({ nonce: 'B'.repeat(22) });
      expect(codesOf((await finding(await refusedWith(['counterparty_out_of_scope']))).limits)).toContain('paid_counterparty_conflict');
    });
    it.each([null, ''])('who was paid is not known (%j): nobody', async (counterparty) => {
      const f = await finding(await refusedWith(['counterparty_out_of_scope'], { counterparty }));
      expect(f.party).toBeNull(); expect(codesOf(f.limits)).not.toContain('paid_counterparty_conflict');
    });
    it.each(['credential_revoked', 'idempotency_conflict', 'reservations_full'])('%s, which the platform carries: off the list nobody (U25)', async (code) => {
      expect(await finding(await refusedWith([code]))).toMatchObject({ party: 'platform', rule: 'accepted_invalid' });
      expect((await finding(await refusedWith([code], { counterparty: '' }))).party).toBe('platform');   // not known is no contradiction
      const f = await finding(await refusedWith([code], { counterparty: 'SLR-Z9' }));
      expect(f).toMatchObject({ party: null, rule: 'evidence_inconsistent' }); expect(codesOf(f.limits)).toContain('paid_counterparty_conflict');
    });
  });
  it.each([undefined, null, NaN, -1, '3'])('how long the request took is stored as %s: the time of the refusal cannot be read, so nobody', async (totalMs) => {
    const i = await refusedWith(['over_per_purchase_cap'], { amountCents: 10001 });
    expect((await finding(i)).party).toBe('operator');
    const row = await stores.requests.get(REQ2);
    stores.requests.get = async () => ({ ...row, totalMs });   // NaN cannot be stored
    const f = await finding(i);
    expect(f).toMatchObject({ party: null, rule: 'evidence_inconsistent' }); expect(codesOf(f.limits)).toContain('refusal_not_confirmed');
  });
  it.each([['over_per_purchase_cap', { amountCents: 10001 }], ['credential_revoked', {}]])('%s, but the mandate holds a reservation of this very request: nobody', async (code, body) => {
    const i = await refusedWith([code], body);
    expect((await finding(i)).party).not.toBeNull();
    const m = await stores.mandates.get(mandateId);
    await mandate({ reservations: { ...m.reservations, 'KRS-BBBBBBBBBBBBBBBB': { ...m.reservations[reservationId], amountCents: 1, requestId: REQ2 } }, spentCents: m.spentCents + 1 });
    const f = await finding(i);
    expect(f).toMatchObject({ party: null, rule: 'evidence_inconsistent' }); expect(codesOf(f.limits)).toContain('refusal_not_confirmed');
  });
  it('a mandate that cannot be verified: nobody (U17), and no value for the dispute', async () => {
    const i = await refusedWith(['over_per_purchase_cap'], { amountCents: 10001 });
    await mandate({ principalSignature: 'A'.repeat(86) });
    expect(await finding(i)).toMatchObject({ party: null, rule: 'mandate_unverifiable' });
    expect(await facts(i)).toMatchObject({ mandate_signature: 'invalid', mandate_scope: null });
  });
  it('the amount the agent signed is not known: nobody', async () => {
    const i = await refusedWith(['over_per_purchase_cap'], { amountCents: 10001 });
    verification = null;
    expect((await finding(i)).party).toBeNull();
  });
  it('a suspected key (U19)', async () => {
    const i = await refusedWith(['over_per_purchase_cap'], { amountCents: 10001 });
    await key({ status: 'revoked', revokedAt: iso(1000), revocationReason: 'key_compromise_suspected' });
    expect(await finding(i)).toMatchObject({ party: null, rule: 'key_compromise_suspected' });
  });
});

describe('the charged account and the mandate\'s principal (U20)', () => {
  it('Payments learns the outcome of the comparison, never the account', async () => {
    expect((await facts()).charged_account).toBe('same');
    expect((await facts(input({ accountId: 'BYR-ZZZZZZZZZZ' }))).charged_account).toBe('different');
    expect((await facts(input({ accountId: undefined }))).charged_account).toBe('not_compared');
    expect(JSON.stringify([await facts(), await evidence.forLiability(input()), await finding()])).not.toContain(ACCOUNT);
  });
  it('the same', async () => { expect((await evidence.forLiability(input())).facts.compared.account).toBe('same'); expect((await finding()).unknown.map(x => x.code)).toEqual(['payment_outcome_not_seen']); });
  it('another account: nobody', async () => {
    const f = await finding(input({ accountId: 'BYR-ZZZZZZZZZZ' }));
    expect(f).toMatchObject({ party: null, rule: 'evidence_inconsistent' }); expect(codesOf(f.limits)).toContain('account_differs');
  });
  it('the mandate row and the credential name different principals: nobody', async () => {
    await mandate({ principalHash: hasher.hash('principal', 'BYR-ZZZZZZZZZZ') });
    expect((await finding()).party).toBeNull();
  });
  it('not told, or no hasher: unknown, and a limit of the proposal', async () => {
    const found = [await finding(input({ accountId: undefined }))];
    evidence = new AgentEvidence({ stores, verificationOf: async () => verification });
    found.push(await finding());
    for (const f of found) { expect(f.rule).toBe('authorised_purchase'); expect(codesOf(f.unknown)).toContain('account_not_compared'); expect(codesOf(f.limits)).toContain('account_not_compared'); }
  });
});
