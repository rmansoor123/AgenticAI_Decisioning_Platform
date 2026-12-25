// backend/agents/core/agent-identity/mandate.js
/** Principal-signed mandates and revocation statements (spec §5, plan K1 R7, rulings 13-14). Canonical JSON = the safety
 *  core's canonicalJson (sorted keys, no whitespace) over a validated value domain: integers only (amounts in cents), ISO-8601
 *  UTC milliseconds, sorted de-duplicated scope lists — so two equal mandates always serialise to the same bytes. Signed bytes
 *  carry a domain tag (a mandate signature can never be replayed as a revocation, or the reverse). Scope checks and the
 *  cumulative spend reservation are pure; the service serialises them per mandate under a lock. Everything here fails closed:
 *  a missing, mistyped or unreadable value is a refusal code, never a pass (NaN compares false with every limit). */
import { createHash } from 'crypto';
import { canonicalJson } from '../safety/governance/canonical-json.js';
import { isIsoTs } from '../account-security/fields.js';
import { NONCE_RE } from './signature-base.js';

export const MANDATE_VERSION = 1;
export const MANDATE_DOMAIN_TAG = 'kya-mandate-v1';
export const REVOCATION_DOMAIN_TAG = 'kya-mandate-revocation-v1';
export const MANDATE_LIMITS = Object.freeze({ maxCapCents: 10000000, maxLifetimeMs: 90 * 86400000, maxScopeEntries: 50, maxReservations: 500, futureSkewMs: 5000 });
export const MANDATE_KEYS = Object.freeze(['v', 'credentialId', 'agentId', 'currency', 'perPurchaseCapCents', 'cumulativeCapCents', 'counterparties', 'categories', 'issuedAt', 'expiresAt', 'nonce']);
const OPTIONAL = new Set(['counterparties', 'categories']);
export const REVOCATION_KEYS = Object.freeze(['v', 'mandateId', 'credentialId', 'revokedAt', 'nonce']);
const REF_RE = /^[A-Z]{2,4}-[A-P]{16}$/;
export const CURRENCY_RE = /^[A-Z]{3}$/;
export const SCOPE_ENTRY_RE = /^[A-Za-z0-9_:.-]{1,64}$/;
/** Never `__proto__` (it starts with a letter or digit); inherited names are handled by Object.hasOwn. */
const RESERVATION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_:.-]{0,63}$/;
const isPlain = (o) => o !== null && typeof o === 'object' && !Array.isArray(o) && Object.getPrototypeOf(o) === Object.prototype;
/** Every own member is a visible plain value, so the canonical bytes hold exactly what was checked (no getter, hidden or symbol key). */
const isVisibleData = (o, skip) => Reflect.ownKeys(o).every(k => {
  if (k === skip) return true;
  const d = Object.getOwnPropertyDescriptor(o, k);
  return typeof k === 'string' && d.enumerable && Object.hasOwn(d, 'value');
});
const isCents = (n) => Number.isSafeInteger(n) && n >= 1 && n <= MANDATE_LIMITS.maxCapCents;
const sortedUnique = (a) => a.every((x, i) => i === 0 || a[i - 1] < x);

/** `allowed` null: any entry of the right form; otherwise only entries of that vocabulary. */
function scopeList(list, allowed) {
  if (list === undefined) return true;
  return Array.isArray(list) && list.length >= 1 && list.length <= MANDATE_LIMITS.maxScopeEntries
    && Object.getPrototypeOf(list) === Array.prototype && isVisibleData(list, 'length') && Object.keys(list).length === list.length   // no holes, no extra members
    && list.every(x => typeof x === 'string' && SCOPE_ENTRY_RE.test(x) && (allowed === null || allowed.includes(x))) && sortedUnique(list);
}

/** [] when the document is a well-formed v1 mandate; ['mandate_invalid'] otherwise; with nowMs also the time codes.
 *  Both vocabularies are required. Leave nowMs out (or null) to skip the time codes; any other non-finite value is refused. */
export function validateMandateDocument(doc, options) {
  const { currencies, categories, nowMs = Object.hasOwn(options ?? {}, 'nowMs') ? NaN : null } = options ?? {};
  if (!Array.isArray(currencies) || !Array.isArray(categories) || (nowMs !== null && !Number.isFinite(nowMs))) return ['mandate_invalid'];
  if (!isPlain(doc) || !isVisibleData(doc)) return ['mandate_invalid'];
  const keys = Object.keys(doc);
  if (keys.some(k => !MANDATE_KEYS.includes(k)) || MANDATE_KEYS.some(k => !OPTIONAL.has(k) && !Object.hasOwn(doc, k))) return ['mandate_invalid'];
  const ok = doc.v === MANDATE_VERSION && typeof doc.credentialId === 'string' && REF_RE.test(doc.credentialId) && typeof doc.agentId === 'string' && REF_RE.test(doc.agentId)
    && typeof doc.currency === 'string' && CURRENCY_RE.test(doc.currency) && currencies.includes(doc.currency)
    && isCents(doc.perPurchaseCapCents) && isCents(doc.cumulativeCapCents) && doc.perPurchaseCapCents <= doc.cumulativeCapCents
    && (doc.counterparties !== undefined || doc.categories !== undefined)
    && scopeList(doc.counterparties, null) && scopeList(doc.categories, categories)
    && isIsoTs(doc.issuedAt) && isIsoTs(doc.expiresAt)
    && Date.parse(doc.expiresAt) > Date.parse(doc.issuedAt) && Date.parse(doc.expiresAt) - Date.parse(doc.issuedAt) <= MANDATE_LIMITS.maxLifetimeMs
    && typeof doc.nonce === 'string' && NONCE_RE.test(doc.nonce);
  if (!ok) return ['mandate_invalid'];
  if (nowMs === null) return [];
  const codes = [];
  if (Date.parse(doc.issuedAt) > nowMs + MANDATE_LIMITS.futureSkewMs) codes.push('mandate_not_yet_valid');
  if (Date.parse(doc.expiresAt) <= nowMs) codes.push('mandate_expired');
  return codes;
}

/** The canonical forms take a validated document; anything canonicalJson cannot serialise throws. */
export const mandateCanonical = (doc) => canonicalJson(doc);
export const canonicalMandateBytes = (doc) => Buffer.from(`${MANDATE_DOMAIN_TAG}\n${canonicalJson(doc)}`, 'utf8');
export const mandateDigest = (doc) => createHash('sha256').update(canonicalJson(doc), 'utf8').digest('hex');

export function validateRevocation(doc) {
  if (!isPlain(doc) || !isVisibleData(doc)) return ['statement_invalid'];
  const keys = Object.keys(doc).sort().join(',');
  if (keys !== [...REVOCATION_KEYS].sort().join(',')) return ['statement_invalid'];
  const ok = doc.v === MANDATE_VERSION && typeof doc.mandateId === 'string' && REF_RE.test(doc.mandateId) && typeof doc.credentialId === 'string' && REF_RE.test(doc.credentialId)
    && isIsoTs(doc.revokedAt) && typeof doc.nonce === 'string' && NONCE_RE.test(doc.nonce);
  return ok ? [] : ['statement_invalid'];
}
export const canonicalRevocationBytes = (doc) => Buffer.from(`${REVOCATION_DOMAIN_TAG}\n${canonicalJson(doc)}`, 'utf8');

/** A stored scope that can bound a purchase: a currency, integer caps and at least one well-formed scope list. */
const isScope = (s) => isPlain(s) && typeof s.currency === 'string' && CURRENCY_RE.test(s.currency)
  && isCents(s.perPurchaseCapCents) && isCents(s.cumulativeCapCents) && s.perPurchaseCapCents <= s.cumulativeCapCents
  && (s.counterparties !== undefined || s.categories !== undefined) && scopeList(s.counterparties, null) && scopeList(s.categories, null);
const isName = (x) => typeof x === 'string' && x !== '';

/** Scope of one purchase against a stored mandate (status, time, agent, currency, per-purchase cap, counterparty, category).
 *  Every scope list the mandate carries must match: a second list narrows the mandate, it never widens it.
 *  The cumulative cap is reserveSpend's (it needs the serialised state). An unreadable mandate or time is `mandate_invalid`,
 *  an unreadable amount, counterparty or category `body_invalid`. */
export function scopeCodes(m, purchase) {
  const { agentId, amountCents, currency, counterparty, category, atMs } = purchase ?? {};
  // An agent that does not hold the mandate learns nothing else about it.
  if (!isName(agentId) || agentId !== m?.agentId) return ['mandate_agent_mismatch'];
  if ((m.status !== 'active' && m.status !== 'revoked') || !isIsoTs(m.issuedAt) || !isIsoTs(m.expiresAt) || !isScope(m.scope) || !Number.isFinite(atMs)) return ['mandate_invalid'];
  if (!Number.isSafeInteger(amountCents) || amountCents < 1 || !isName(counterparty) || !isName(category)) return ['body_invalid'];
  const codes = [];
  if (m.status === 'revoked') codes.push('mandate_revoked');
  if (atMs >= Date.parse(m.expiresAt)) codes.push('mandate_expired');
  if (atMs < Date.parse(m.issuedAt) - MANDATE_LIMITS.futureSkewMs) codes.push('mandate_not_yet_valid');
  if (currency !== m.scope.currency) codes.push('currency_mismatch');
  if (amountCents > m.scope.perPurchaseCapCents) codes.push('over_per_purchase_cap');
  const { counterparties, categories } = m.scope;
  if (counterparties !== undefined && !counterparties.includes(counterparty)) codes.push('counterparty_out_of_scope');
  if (categories !== undefined && !categories.includes(category)) codes.push('category_out_of_scope');
  return codes;
}

/** What a checkout's outcome made of a reservation: none yet (held), settled (spent for good) or released (gives its amount back). */
export const RESERVATION_OUTCOMES = Object.freeze(['settled', 'released']);
const isReservation = (r) => isPlain(r) && isCents(r.amountCents) && (r.state === undefined || RESERVATION_OUTCOMES.includes(r.state));

/** What the reservations hold: released ones count zero; NaN (equal to nothing) when any entry is unreadable. */
const reservedCents = (reservations) => Object.values(reservations).reduce((sum, r) => sum + (!isReservation(r) ? NaN : r.state === 'released' ? 0 : r.amountCents), 0);

/** Pure cumulative-spend reservation. Idempotent per reservationId: the same purchase (amount, counterparty, category)
 *  again is `reservation_existing` (no second spend); any difference is `idempotency_conflict`. A state whose spentCents is not
 *  the sum of its reservations (released ones count zero) is `mandate_invalid`. Never mutates `state`. */
export function reserveSpend(state, request) {
  const { reservationId, amountCents, counterparty, category, checkoutRef, requestId, at, maxReservations = MANDATE_LIMITS.maxReservations } = request ?? {};
  const refuse = (code) => ({ codes: [code], next: null, reservation: null });
  if (typeof reservationId !== 'string' || !RESERVATION_ID_RE.test(reservationId) || !Number.isSafeInteger(amountCents) || amountCents < 1
    || ![counterparty, category].every(x => x === undefined || typeof x === 'string')) return refuse('body_invalid');
  // A corrupt total must not read as zero, nor a lost reservation as "nothing reserved yet".
  if (!isPlain(state?.reservations) || !isCents(state.cumulativeCapCents) || state.spentCents !== reservedCents(state.reservations)) return refuse('mandate_invalid');
  const { reservations, spentCents, cumulativeCapCents } = state;
  if (Object.hasOwn(reservations, reservationId)) {
    const existing = reservations[reservationId];
    // A released reservation holds no money: confirming it again would approve a purchase outside the cap.
    if (existing.state === 'released') return refuse('idempotency_conflict');
    const same = existing.amountCents === amountCents && existing.counterparty === counterparty && existing.category === category;
    return same ? { codes: ['reservation_existing'], next: null, reservation: existing } : refuse('idempotency_conflict');
  }
  const limit = Number.isSafeInteger(maxReservations) ? Math.min(maxReservations, MANDATE_LIMITS.maxReservations) : 0;
  if (Object.keys(reservations).length >= limit) return refuse('reservations_full');
  if (amountCents > cumulativeCapCents - spentCents) return refuse('cumulative_cap_exceeded');
  const reservation = { amountCents, counterparty, category, checkoutRef, requestId, at };
  return { codes: ['reservation_ok'], next: { spentCents: spentCents + amountCents, reservations: { ...reservations, [reservationId]: reservation } }, reservation };
}

/** Pure. Applies a checkout's final outcome to its reservation. The first final outcome stands; the same one again changes
 *  nothing. `requestId` must be the request that made the reservation. Never mutates `state`. */
export function settleReservation(state, request) {
  const { reservationId, requestId, outcome, at } = request ?? {};
  const answer = (status, next = null) => ({ status, next });
  if (typeof reservationId !== 'string' || !RESERVATION_ID_RE.test(reservationId) || !isName(requestId) || !RESERVATION_OUTCOMES.includes(outcome) || !isIsoTs(at)) return answer('invalid');
  if (!isPlain(state?.reservations) || state.spentCents !== reservedCents(state.reservations)) return answer('invalid');
  if (!Object.hasOwn(state.reservations, reservationId)) return answer('not_found');
  const r = state.reservations[reservationId];
  if (r.requestId !== requestId) return answer('not_found');
  if (r.state === outcome) return answer('unchanged');
  if (r.state !== undefined) return answer('conflict');
  const reservations = { ...state.reservations, [reservationId]: { ...r, state: outcome, finalAt: at } };
  return answer(outcome, { spentCents: reservedCents(reservations), reservations });
}
