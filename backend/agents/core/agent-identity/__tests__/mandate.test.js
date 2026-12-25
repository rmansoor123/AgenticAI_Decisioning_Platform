// plan K1 Task 4 (R7): canonical mandates and revocations, principal signatures, scope, the cumulative-cap reservation.
import { describe, it, expect } from 'vitest';
import { verify } from 'crypto';
import {
  validateMandateDocument, canonicalMandateBytes, mandateDigest, mandateCanonical, validateRevocation, canonicalRevocationBytes,
  scopeCodes, reserveSpend, MANDATE_LIMITS
} from '../mandate.js';
import { signBytes } from '../signing.js';
import { publicKeyObjectOf } from '../jwk.js';
import { testKey } from './helpers.js';

const CUR = ['EUR', 'GBP', 'USD'];
const CAT = ['books', 'electronics', 'home', 'toys'];
const doc = (over = {}) => ({ v: 1, credentialId: 'KPC-AAAAAAAAAAAAAAAA', agentId: 'KAG-AAAAAAAAAAAAAAAA', currency: 'USD', perPurchaseCapCents: 15000, cumulativeCapCents: 50000, categories: ['electronics', 'home'], issuedAt: '2026-12-21T12:00:00.000Z', expiresAt: '2027-01-20T12:00:00.000Z', nonce: 'bWFuZGF0ZS0wMDAwMDAwMDAx', ...over });
const NOW = Date.parse('2026-12-22T00:00:00.000Z');

describe('mandate documents', () => {
  it('a well-formed v1 mandate validates; time codes only with nowMs', () => {
    expect(validateMandateDocument(doc(), { currencies: CUR, categories: CAT })).toEqual([]);
    expect(validateMandateDocument(doc(), { currencies: CUR, categories: CAT, nowMs: NOW })).toEqual([]);
    expect(validateMandateDocument(doc(), { currencies: CUR, categories: CAT, nowMs: Date.parse('2027-01-21T00:00:00.000Z') })).toEqual(['mandate_expired']);
    expect(validateMandateDocument(doc(), { currencies: CUR, categories: CAT, nowMs: Date.parse('2026-12-21T11:59:54.000Z') })).toEqual(['mandate_not_yet_valid']);
  });
  it('the fixed number format: integer cents only (no floats, no strings, no zero), per-purchase <= cumulative', () => {
    for (const bad of [{ perPurchaseCapCents: 150.5 }, { perPurchaseCapCents: '15000' }, { perPurchaseCapCents: 0 }, { cumulativeCapCents: MANDATE_LIMITS.maxCapCents + 1 }, { perPurchaseCapCents: 60000 }]) {
      expect(validateMandateDocument(doc(bad), { currencies: CUR, categories: CAT }), JSON.stringify(bad)).toEqual(['mandate_invalid']);
    }
  });
  it('ISO-8601 UTC milliseconds only, bounded lifetime, sorted unique scope lists, a known currency and category', () => {
    for (const bad of [{ issuedAt: '2026-12-21T12:00:00Z' }, { expiresAt: '2026-12-21T11:00:00.000Z' }, { expiresAt: '2027-12-21T12:00:00.000Z' }, { categories: ['home', 'electronics'] }, { categories: ['home', 'home'] }, { categories: ['weapons'] }, { categories: [] }, { currency: 'usd' }, { currency: 'JPY' }, { nonce: 'short' }, { v: 2 }, { extra: 1 }]) {
      expect(validateMandateDocument(doc(bad), { currencies: CUR, categories: CAT }), JSON.stringify(bad)).toEqual(['mandate_invalid']);
    }
    const { categories, ...noScope } = doc();
    expect(validateMandateDocument(noScope, { currencies: CUR, categories: CAT })).toEqual(['mandate_invalid']);
    expect(validateMandateDocument(doc({ categories: undefined, counterparties: ['SLR-A', 'SLR-B'] }), { currencies: CUR, categories: CAT })).toEqual([]);
  });
  it('canonical bytes: key order never matters, the domain tag separates mandates from revocations', () => {
    const reversed = Object.fromEntries(Object.entries(doc()).reverse());
    expect(mandateCanonical(reversed)).toBe(mandateCanonical(doc()));
    expect(mandateDigest(reversed)).toBe(mandateDigest(doc()));
    expect(canonicalMandateBytes(doc()).toString()).toMatch(/^kya-mandate-v1\n\{"agentId":/);
    const k = testKey('principal-1');
    const sig = signBytes(k.privateKey, canonicalMandateBytes(doc()));
    expect(verify(null, canonicalMandateBytes(reversed), publicKeyObjectOf(k.publicJwk), Buffer.from(sig, 'base64url'))).toBe(true);
    expect(verify(null, canonicalMandateBytes(doc({ cumulativeCapCents: 50001 })), publicKeyObjectOf(k.publicJwk), Buffer.from(sig, 'base64url'))).toBe(false);
    const st = { v: 1, mandateId: 'KMD-AAAAAAAAAAAAAAAA', credentialId: 'KPC-AAAAAAAAAAAAAAAA', revokedAt: '2026-12-22T00:00:00.000Z', nonce: 'cmV2b2tlLTAwMDAwMDAwMDAx' };
    expect(validateRevocation(st)).toEqual([]);
    expect(validateRevocation({ ...st, extra: 1 })).toEqual(['statement_invalid']);
    expect(canonicalRevocationBytes(st).toString().startsWith('kya-mandate-revocation-v1\n')).toBe(true);
    expect(verify(null, canonicalRevocationBytes(st), publicKeyObjectOf(k.publicJwk), Buffer.from(sig, 'base64url'))).toBe(false);
  });
});

describe('scope', () => {
  const m = (over = {}) => ({ status: 'active', agentId: 'KAG-AAAAAAAAAAAAAAAA', issuedAt: '2026-12-21T12:00:00.000Z', expiresAt: '2027-01-20T12:00:00.000Z', scope: { currency: 'USD', perPurchaseCapCents: 15000, cumulativeCapCents: 50000, categories: ['electronics'] }, ...over });
  const q = (over = {}) => ({ agentId: 'KAG-AAAAAAAAAAAAAAAA', amountCents: 4599, currency: 'USD', counterparty: 'SLR-A', category: 'electronics', atMs: NOW, ...over });
  it('in scope', () => expect(scopeCodes(m(), q())).toEqual([]));
  it('every out-of-scope dimension has its code', () => {
    expect(scopeCodes(m({ status: 'revoked' }), q())).toEqual(['mandate_revoked']);
    expect(scopeCodes(m(), q({ atMs: Date.parse('2027-01-20T12:00:00.000Z') }))).toEqual(['mandate_expired']);
    expect(scopeCodes(m(), q({ agentId: 'KAG-BBBBBBBBBBBBBBBB' }))).toEqual(['mandate_agent_mismatch']);
    expect(scopeCodes(m(), q({ currency: 'EUR' }))).toEqual(['currency_mismatch']);
    expect(scopeCodes(m(), q({ amountCents: 15001 }))).toEqual(['over_per_purchase_cap']);
    expect(scopeCodes(m(), q({ category: 'toys' }))).toEqual(['category_out_of_scope']);
    const both = m({ scope: { currency: 'USD', perPurchaseCapCents: 15000, cumulativeCapCents: 50000, categories: ['electronics'], counterparties: ['SLR-B'] } });
    // every list the mandate carries must match: a second list never widens it
    expect(scopeCodes(both, q({ counterparty: 'SLR-B' }))).toEqual([]);
    expect(scopeCodes(both, q({ category: 'toys', counterparty: 'SLR-B' }))).toEqual(['category_out_of_scope']);
    expect(scopeCodes(both, q())).toEqual(['counterparty_out_of_scope']);
    expect(scopeCodes(both, q({ category: 'toys' }))).toEqual(['counterparty_out_of_scope', 'category_out_of_scope']);
  });
});

describe('cumulative spend reservation (pure)', () => {
  const base = { spentCents: 0, reservations: {}, cumulativeCapCents: 1000 };
  it('never exceeds the cap; idempotent per reservation id; conflicts and fullness are refused', () => {
    let st = base; let ok = 0;
    for (let i = 0; i < 50; i++) { const r = reserveSpend(st, { reservationId: `KRS-${i}`, amountCents: 30, checkoutRef: `c${i}`, requestId: 'KRQ-X', at: 'T' }); if (r.next) { st = { ...st, ...r.next }; ok++; } else expect(r.codes).toEqual(['cumulative_cap_exceeded']); }
    expect(ok).toBe(33); expect(st.spentCents).toBe(990);
    expect(reserveSpend(st, { reservationId: 'KRS-0', amountCents: 30 }).codes).toEqual(['reservation_existing']);
    expect(reserveSpend(st, { reservationId: 'KRS-0', amountCents: 31 }).codes).toEqual(['idempotency_conflict']);
    const one = { reservationId: 'KRS-S', amountCents: 10, counterparty: 'CP-A', category: 'home' };
    const s1 = { ...base, ...reserveSpend(base, one).next };
    expect(reserveSpend(s1, one).codes).toEqual(['reservation_existing']);
    for (const diff of [{ amountCents: 11 }, { counterparty: 'CP-B' }, { category: 'toys' }]) expect(reserveSpend(s1, { ...one, ...diff }).codes).toEqual(['idempotency_conflict']);
    expect(reserveSpend({ ...base, spentCents: 1, reservations: { a: { amountCents: 1 } } }, { reservationId: 'b', amountCents: 1, maxReservations: 1 }).codes).toEqual(['reservations_full']);
    expect(base.spentCents).toBe(0);   // never mutated
  });
});

// Fail-closed cases: anything missing, mistyped or malformed is refused with a code, never passed and never thrown.
const OPTS = { currencies: CUR, categories: CAT };
const NOT_CENTS = [undefined, null, NaN, Infinity, 0, -1, -0, 1.5, '100', [100], 2 ** 53, 1e300, 10n, {}];
const NOT_MS = [undefined, NaN, Infinity, '1', new Date('2026-12-22T00:00:00.000Z'), {}];
const show = (x) => (typeof x === 'bigint' ? `${x}n` : `${typeof x}:${String(Array.isArray(x) ? `[${x}]` : x)}`);

describe('mandate documents fail closed', () => {
  it('ids, currency, times and nonce must be real strings (a one-item array or a number is refused)', () => {
    for (const k of ['credentialId', 'agentId', 'currency', 'issuedAt', 'expiresAt', 'nonce']) {
      for (const bad of [[doc()[k]], 1234567890123456, null, undefined, {}]) expect(validateMandateDocument(doc({ [k]: bad }), OPTS), `${k} ${show(bad)}`).toEqual(['mandate_invalid']);
    }
    const st = { v: 1, mandateId: 'KMD-AAAAAAAAAAAAAAAA', credentialId: 'KPC-AAAAAAAAAAAAAAAA', revokedAt: '2026-12-22T00:00:00.000Z', nonce: 'cmV2b2tlLTAwMDAwMDAwMDAx' };
    for (const k of ['mandateId', 'credentialId', 'revokedAt', 'nonce']) {
      for (const bad of [[st[k]], 1234567890123456, null, undefined, {}]) expect(validateRevocation({ ...st, [k]: bad }), `${k} ${show(bad)}`).toEqual(['statement_invalid']);
    }
    for (const v of [undefined, '1', [1], 2]) expect(validateRevocation({ ...st, v })).toEqual(['statement_invalid']);
  });
  it('amounts that are not integer cents are refused', () => {
    for (const bad of NOT_CENTS) for (const k of ['perPurchaseCapCents', 'cumulativeCapCents']) expect(validateMandateDocument(doc({ [k]: bad }), OPTS), `${k} ${show(bad)}`).toEqual(['mandate_invalid']);
  });
  it('a verification time that was passed but is not a finite number is refused, not skipped', () => {
    for (const nowMs of NOT_MS) expect(validateMandateDocument(doc(), { ...OPTS, nowMs }), show(nowMs)).toEqual(['mandate_invalid']);
  });
  it('a missing or mistyped vocabulary allows nothing', () => {
    for (const bad of [undefined, null, 'EUR USD electronics home']) {
      expect(validateMandateDocument(doc(), { ...OPTS, currencies: bad }), show(bad)).toEqual(['mandate_invalid']);
      expect(validateMandateDocument(doc(), { ...OPTS, categories: bad }), show(bad)).toEqual(['mandate_invalid']);
    }
    expect(validateMandateDocument(doc())).toEqual(['mandate_invalid']);
    expect(validateMandateDocument(doc(), null)).toEqual(['mandate_invalid']);
  });
  it('documents whose signed bytes could differ from what was checked are refused: inherited, hidden, computed and sparse members', () => {
    const hidden = doc(); Object.defineProperty(hidden, 'cumulativeCapCents', { enumerable: false });
    const computed = doc(); Object.defineProperty(computed, 'cumulativeCapCents', { enumerable: true, get() { throw new Error('getter ran'); } });
    const { nonce, ...rest } = doc();
    const sparse = ['electronics']; sparse[2] = 'home';
    const tagged = Object.assign(['electronics'], { map: () => [] });
    for (const bad of [
      null, undefined, 1, 'x', [], [doc()], Object.create(doc()), Object.assign(Object.create({ nonce }), rest), hidden, computed, { ...doc(), [Symbol('x')]: 1 },
      JSON.parse(`{"__proto__":{"nonce":"${nonce}"},${JSON.stringify(rest).slice(1)}`),
      doc({ categories: sparse }), doc({ categories: new Array(3) }), doc({ categories: tagged }), doc({ categories: null }), doc({ categories: 'electronics' }), doc({ categories: [['electronics']] })
    ]) expect(validateMandateDocument(bad, OPTS)).toEqual(['mandate_invalid']);
    const st = { v: 1, mandateId: 'KMD-AAAAAAAAAAAAAAAA', credentialId: 'KPC-AAAAAAAAAAAAAAAA', revokedAt: '2026-12-22T00:00:00.000Z', nonce: 'cmV2b2tlLTAwMDAwMDAwMDAx' };
    const throwing = { ...st }; Object.defineProperty(throwing, 'nonce', { enumerable: true, get() { throw new Error('getter ran'); } });
    for (const bad of [null, undefined, 1, [], Object.create(st), { ...st, [Symbol('x')]: 1 }, throwing]) expect(validateRevocation(bad)).toEqual(['statement_invalid']);
  });
});

describe('scope fails closed', () => {
  const m = (over = {}, scope = {}) => ({ status: 'active', agentId: 'KAG-AAAAAAAAAAAAAAAA', issuedAt: '2026-12-21T12:00:00.000Z', expiresAt: '2027-01-20T12:00:00.000Z', scope: { currency: 'USD', perPurchaseCapCents: 15000, cumulativeCapCents: 50000, categories: ['electronics'], ...scope }, ...over });
  const q = (over = {}) => ({ agentId: 'KAG-AAAAAAAAAAAAAAAA', amountCents: 4599, currency: 'USD', counterparty: 'SLR-A', category: 'electronics', atMs: NOW, ...over });
  it('two missing agent ids are not a match, and a foreign agent learns only that, whatever else is wrong', () => {
    for (const id of [undefined, null, '', ['KAG-AAAAAAAAAAAAAAAA']]) expect(scopeCodes(m({ agentId: id }), q({ agentId: id })), show(id)).toEqual(['mandate_agent_mismatch']);
    const foreign = { agentId: 'KAG-BBBBBBBBBBBBBBBB' };
    for (const bad of [m({ status: 'revoked' }), m({ expiresAt: 'x' }), m({ scope: null }), null, undefined]) expect(scopeCodes(bad, q({ ...foreign, amountCents: NaN, atMs: NaN }))).toEqual(['mandate_agent_mismatch']);
    for (const none of [undefined, null]) expect(scopeCodes(m(), none)).toEqual(['mandate_agent_mismatch']);
  });
  it('only an active mandate passes', () => {
    for (const status of [undefined, null, 'pending', 'ACTIVE', ['active']]) expect(scopeCodes(m({ status }), q()), show(status)).toEqual(['mandate_invalid']);
  });
  it('a missing or unreadable time is refused', () => {
    for (const atMs of [...NOT_MS, null]) expect(scopeCodes(m(), q({ atMs })), show(atMs)).toEqual(['mandate_invalid']);
    for (const t of [undefined, null, 'x', NOW]) for (const k of ['issuedAt', 'expiresAt']) expect(scopeCodes(m({ [k]: t }), q()), `${k} ${show(t)}`).toEqual(['mandate_invalid']);
    expect(scopeCodes(m(), q({ atMs: Date.parse('2026-12-21T11:59:54.000Z') }))).toEqual(['mandate_not_yet_valid']);
  });
  it('a malformed stored scope is refused', () => {
    for (const scope of [undefined, null, 'x', []]) expect(scopeCodes(m({ scope }), q()), show(scope)).toEqual(['mandate_invalid']);
    for (const bad of NOT_CENTS) for (const k of ['perPurchaseCapCents', 'cumulativeCapCents']) expect(scopeCodes(m({}, { [k]: bad }), q()), `${k} ${show(bad)}`).toEqual(['mandate_invalid']);
    expect(scopeCodes(m({}, { currency: undefined }), q({ currency: undefined }))).toEqual(['mandate_invalid']);
    // no scope list at all must not mean "everything is in scope"
    for (const categories of [undefined, null, [], 'electronics', [undefined]]) expect(scopeCodes(m({}, { categories }), q({ category: undefined })), show(categories)).not.toEqual([]);
    expect(scopeCodes(m({}, { categories: undefined }), q())).toEqual(['mandate_invalid']);
  });
  it('a purchase that is not integer cents, or does not name its counterparty and category, is refused', () => {
    for (const amountCents of NOT_CENTS) expect(scopeCodes(m(), q({ amountCents })), show(amountCents)).toEqual(['body_invalid']);
    for (const bad of [undefined, null, '', ['electronics'], 1]) for (const k of ['counterparty', 'category']) expect(scopeCodes(m(), q({ [k]: bad })), `${k} ${show(bad)}`).toContain('body_invalid');
    expect(scopeCodes(m(), q({ currency: ['USD'] }))).toEqual(['currency_mismatch']);
  });
});

describe('cumulative spend reservation fails closed', () => {
  const freeze = (o) => { if (o && typeof o === 'object') { Object.values(o).forEach(freeze); Object.freeze(o); } return o; };
  const base = freeze({ spentCents: 900, reservations: { 'KRS-A': { amountCents: 900, counterparty: 'CP-A', category: 'home' } }, cumulativeCapCents: 1000 });
  const one = freeze({ reservationId: 'KRS-B', amountCents: 100, counterparty: 'CP-A', category: 'home', checkoutRef: 'c', requestId: 'KRQ-X', at: 'T' });
  const refused = (r, code, label) => expect(r, label).toEqual({ codes: [code], next: null, reservation: null });
  it('the cap itself can be spent, not one cent more; the (deep-frozen) state is untouched', () => {
    expect(reserveSpend(base, one)).toMatchObject({ codes: ['reservation_ok'], next: { spentCents: 1000 }, reservation: { amountCents: 100 } });
    refused(reserveSpend(base, { ...one, amountCents: 101 }), 'cumulative_cap_exceeded');
    expect(Object.keys(base.reservations)).toEqual(['KRS-A']);
  });
  it('an amount that is not integer cents is refused', () => {
    for (const amountCents of NOT_CENTS) refused(reserveSpend(base, { ...one, amountCents }), 'body_invalid', show(amountCents));
    refused(reserveSpend(base, { ...one, amountCents: Number.MAX_SAFE_INTEGER }), 'cumulative_cap_exceeded');
  });
  it('a corrupt spent total or cap is refused, never read as zero or as no cap', () => {
    for (const spentCents of [undefined, null, NaN, Infinity, -1, 1.5, '900', 'x', {}]) refused(reserveSpend({ ...base, spentCents }, one), 'mandate_invalid', show(spentCents));
    for (const cumulativeCapCents of NOT_CENTS) refused(reserveSpend({ ...base, cumulativeCapCents }, one), 'mandate_invalid', show(cumulativeCapCents));
    // a lost reservation list would let the same purchase spend twice
    for (const reservations of [undefined, null, [], 'x', 1]) refused(reserveSpend({ ...base, reservations }, one), 'mandate_invalid', show(reservations));
    for (const none of [undefined, null]) { refused(reserveSpend(none, one), 'mandate_invalid'); refused(reserveSpend(base, none), 'body_invalid'); }
  });
  it('reservation ids: inherited names are not existing reservations, unusable ids are refused', () => {
    for (const reservationId of ['constructor', 'toString']) expect(reserveSpend(base, { ...one, reservationId }).codes, reservationId).toEqual(['reservation_ok']);
    for (const reservationId of [undefined, null, '', '__proto__', 1, ['KRS-A'], {}]) refused(reserveSpend(base, { ...one, reservationId }), 'body_invalid', show(reservationId));
  });
  it('a spent total that differs from the sum of the reservations, or an entry without a readable amount, is refused', () => {
    const entry = base.reservations['KRS-A'];
    for (const spentCents of [0, 899, 901]) refused(reserveSpend({ ...base, spentCents }, one), 'mandate_invalid', show(spentCents));
    refused(reserveSpend({ spentCents: 0, reservations: { 'KRS-A': entry }, cumulativeCapCents: 1000 }, { ...one, amountCents: 1000 }), 'mandate_invalid');
    refused(reserveSpend({ ...base, reservations: {} }, one), 'mandate_invalid');
    for (const id of ['KRS-B', 'KRS-C']) for (const bad of [null, undefined, 0, {}, { amountCents: NaN }, { amountCents: '0' }, { amountCents: 0 }]) refused(reserveSpend({ ...base, reservations: { 'KRS-A': entry, [id]: bad } }, one), 'mandate_invalid', `${id} ${show(bad)}`);
    // amounts that cancel out still do not reconcile
    refused(reserveSpend({ ...base, reservations: { 'KRS-A': { amountCents: 1000 }, 'KRS-C': { amountCents: -100 } } }, one), 'mandate_invalid');
  });
  it('counterparty and category are strings when given', () => {
    for (const bad of [null, 1, ['CP-A'], {}]) for (const k of ['counterparty', 'category']) refused(reserveSpend(base, { ...one, [k]: bad }), 'body_invalid', `${k} ${show(bad)}`);
  });
  it('the reservation limit cannot be switched off', () => {
    const full = { spentCents: 500, cumulativeCapCents: 1000, reservations: Object.fromEntries(Array.from({ length: MANDATE_LIMITS.maxReservations }, (_, i) => [`KRS-F${i}`, { amountCents: 1 }])) };
    for (const maxReservations of [undefined, null, NaN, Infinity, 501, '501']) refused(reserveSpend(full, { ...one, maxReservations }), 'reservations_full', show(maxReservations));
  });
});

describe('limits are binding (literal values, both sides of every boundary)', () => {
  const iso = (ms) => new Date(ms).toISOString();
  const valid = (over, nowMs) => validateMandateDocument(doc(over), nowMs === undefined ? OPTS : { ...OPTS, nowMs });
  const stored = (over = {}, scope = {}) => ({ status: 'active', agentId: 'KAG-AAAAAAAAAAAAAAAA', issuedAt: doc().issuedAt, expiresAt: doc().expiresAt, scope: { currency: 'USD', perPurchaseCapCents: 15000, cumulativeCapCents: 50000, categories: ['electronics'], ...scope }, ...over });
  const buy = (over = {}) => ({ agentId: 'KAG-AAAAAAAAAAAAAAAA', amountCents: 4599, currency: 'USD', counterparty: 'SLR-A', category: 'electronics', atMs: NOW, ...over });
  const issued = Date.parse(doc().issuedAt); const expires = Date.parse(doc().expiresAt);
  it('the limits', () => {
    expect(MANDATE_LIMITS).toEqual({ maxCapCents: 10000000, maxLifetimeMs: 7776000000, maxScopeEntries: 50, maxReservations: 500, futureSkewMs: 5000 });
    expect(Object.isFrozen(MANDATE_LIMITS)).toBe(true);
  });
  it('caps: 1 to 10,000,000 cents, per purchase up to the cumulative cap', () => {
    expect(valid({ perPurchaseCapCents: 10000000, cumulativeCapCents: 10000000 })).toEqual([]);
    expect(valid({ cumulativeCapCents: 10000001 })).toEqual(['mandate_invalid']);
    expect(valid({ perPurchaseCapCents: 1, cumulativeCapCents: 1 })).toEqual([]);
    expect(valid({ perPurchaseCapCents: 0 })).toEqual(['mandate_invalid']);
    expect(valid({ perPurchaseCapCents: 50001 })).toEqual(['mandate_invalid']);
    expect(scopeCodes(stored({}, { cumulativeCapCents: 10000000 }), buy())).toEqual([]);
    expect(scopeCodes(stored({}, { cumulativeCapCents: 10000001 }), buy())).toEqual(['mandate_invalid']);
  });
  it('lifetime: longer than nothing, at most 90 days', () => {
    expect(valid({ expiresAt: iso(issued + 7776000000) })).toEqual([]);
    expect(valid({ expiresAt: iso(issued + 7776000001) })).toEqual(['mandate_invalid']);
    expect(valid({ expiresAt: iso(issued + 1) })).toEqual([]);
    expect(valid({ expiresAt: iso(issued) })).toEqual(['mandate_invalid']);
  });
  it('scope lists: 1 to 50 entries of 1 to 64 allowed characters', () => {
    const entries = (n) => Array.from({ length: n }, (_, i) => `CP-${String(i).padStart(3, '0')}`);
    expect(valid({ counterparties: entries(50) })).toEqual([]);
    expect(valid({ counterparties: entries(51) })).toEqual(['mandate_invalid']);
    expect(valid({ counterparties: ['Az09_:.-', 'a'.repeat(64)] })).toEqual([]);
    for (const bad of ['', 'a'.repeat(65), 'CP A', 'CP/A', 'CP-A\n', 'CP-\u00c4']) {
      expect(valid({ counterparties: [bad] }), JSON.stringify(bad)).toEqual(['mandate_invalid']);
      expect(scopeCodes(stored({}, { counterparties: [bad] }), buy({ counterparty: bad || 'SLR-A' })), JSON.stringify(bad)).toEqual(['mandate_invalid']);
    }
  });
  it('time: 5 s of future skew, expired exactly at expiresAt', () => {
    expect(valid({}, issued - 5000)).toEqual([]);
    expect(valid({}, issued - 5001)).toEqual(['mandate_not_yet_valid']);
    expect(valid({}, expires - 1)).toEqual([]);
    expect(valid({}, expires)).toEqual(['mandate_expired']);
    expect(scopeCodes(stored(), buy({ atMs: issued - 5000 }))).toEqual([]);
    expect(scopeCodes(stored(), buy({ atMs: issued - 5001 }))).toEqual(['mandate_not_yet_valid']);
    expect(scopeCodes(stored(), buy({ atMs: expires - 1 }))).toEqual([]);
    expect(scopeCodes(stored(), buy({ atMs: expires }))).toEqual(['mandate_expired']);
  });
  it('a purchase of 1 cent up to exactly the per-purchase cap', () => {
    expect(scopeCodes(stored(), buy({ amountCents: 1 }))).toEqual([]);
    expect(scopeCodes(stored(), buy({ amountCents: 15000 }))).toEqual([]);
    expect(scopeCodes(stored(), buy({ amountCents: 15001 }))).toEqual(['over_per_purchase_cap']);
  });
  it('the 500th reservation is accepted, the 501st is not', () => {
    const state = (n) => ({ spentCents: n, cumulativeCapCents: 1000, reservations: Object.fromEntries(Array.from({ length: n }, (_, i) => [`KRS-F${i}`, { amountCents: 1 }])) });
    expect(reserveSpend(state(499), { reservationId: 'KRS-N', amountCents: 1 }).codes).toEqual(['reservation_ok']);
    expect(reserveSpend(state(500), { reservationId: 'KRS-N', amountCents: 1 }).codes).toEqual(['reservations_full']);
  });
});
