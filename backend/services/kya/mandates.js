// backend/services/kya/mandates.js — principal-signed mandates (spec §5, plan K1 R7, rulings 13-14). submit(): an agent
// presents a mandate its principal signed; revokeByPrincipal(): a principal-signed revocation statement (no agent signature
// needed), immediate; reserve(): one agent checkout reserves against the mandate. Revocation and reservation of one mandate
// run strictly one after another under the per-mandate lock (single gateway, documented), so concurrent checkouts can never
// exceed the cumulative cap and a reservation queued behind a revocation sees `mandate_revoked`. Reservations are idempotent
// per (mandate, checkoutRef). A write that commits but reports an error publishes no event; the caller gets the error, and a
// retried revocation then answers from the stored state: `statement_replay` (same statement) or `mandate_already_revoked`
// (a new one). reserve() makes a reservation; settle() applies the
// final outcome of its checkout under the same lock (plan K2 ruling 8).
import { verify } from 'crypto';
import { publicKeyObjectOf } from '../../agents/core/agent-identity/jwk.js';
import { WINDOW, NONCE_TTL_MS } from '../../agents/core/agent-identity/signature-base.js';
import {
  validateMandateDocument, canonicalMandateBytes, mandateDigest, mandateCanonical, validateRevocation, canonicalRevocationBytes,
  scopeCodes, reserveSpend, settleReservation, MANDATE_LIMITS, SCOPE_ENTRY_RE, CURRENCY_RE
} from '../../agents/core/agent-identity/mandate.js';
import { trustResultOf } from '../../agents/core/agent-identity/reason-codes.js';
import { mandateIdFor, reservationIdFor, CLIENT_REF_RE } from './ids.js';
import { registryEvent } from './events.js';
import { createKeyedLock } from './keyed-lock.js';
import { exactKeys } from './registry.js';
import { CURRENCIES, CATEGORIES, MANDATE_ID_RE, PROMO_CODE_RE, REQUEST_ID_RE } from './constants.js';

const SIG_RE = /^[A-Za-z0-9_-]{86}$/;
const fault = (code) => Object.assign(new Error(code), { code });   // a caller's mistake, not the agent's: thrown, so never an approval
const CHECKOUT_KEYS = ['amountCents', 'category', 'checkoutRef', 'counterparty', 'currency', 'mandateId'];
/** The checkout's fields and nothing else; a promo code is the one that may be missing. */
const isCheckoutBody = (body) => exactKeys(body, CHECKOUT_KEYS)
  || (exactKeys(body, [...CHECKOUT_KEYS, 'promoCode']) && typeof body.promoCode === 'string' && PROMO_CODE_RE.test(body.promoCode));
const principalSigOk = (bytes, sig, jwk) => { try { return verify(null, bytes, publicKeyObjectOf(jwk), Buffer.from(sig, 'base64url')); } catch { return false; } };

export class MandateService {
  constructor({ stores, hasher, publisher = null, nonceStore = null, clock = Date.now, lock = createKeyedLock() }) {
    Object.assign(this, { stores, hasher, publisher, nonceStore, clock, withLock: lock });
  }

  _event(type, m, codes = []) {
    this.publisher?.publishRegistry(registryEvent({ type, ts: new Date(this.clock()).toISOString(), operatorId: m.operatorId, agentId: m.agentId, mandateId: m.mandateId, status: m.status, codes, runId: m.runId ?? null, simulated: m.simulated === true }));
  }

  async submit({ agent, body }) {
    if (!exactKeys(body, ['mandate', 'principalSignature']) || typeof body.principalSignature !== 'string' || !SIG_RE.test(body.principalSignature)) return { codes: ['body_invalid'] };
    const nowMs = this.clock();
    const doc = body.mandate;
    const codes = validateMandateDocument(doc, { currencies: CURRENCIES, categories: CATEGORIES, nowMs });
    if (codes.length) return { codes };
    if (doc.agentId !== agent.agentId) return { codes: ['mandate_agent_mismatch'] };
    const cred = await this.stores.credentials.get(doc.credentialId);
    if (!cred) return { codes: ['credential_not_found'] };
    if (cred.status !== 'active') return { codes: ['credential_revoked'] };
    if (!principalSigOk(canonicalMandateBytes(doc), body.principalSignature, cred.publicJwk)) return { codes: ['principal_signature_invalid'] };
    const mandateId = mandateIdFor(mandateDigest(doc));
    return this.withLock(mandateId, async () => {
      if (await this.stores.mandates.get(mandateId)) return { codes: ['mandate_exists'], ref: mandateId };
      const at = new Date(this.clock()).toISOString();
      const scope = { currency: doc.currency, perPurchaseCapCents: doc.perPurchaseCapCents, cumulativeCapCents: doc.cumulativeCapCents, ...(doc.counterparties ? { counterparties: doc.counterparties } : {}), ...(doc.categories ? { categories: doc.categories } : {}) };
      const row = await this.stores.mandates.put({
        mandateId, credentialId: cred.credentialId, principalHash: cred.principalHash, principalMask: cred.principalMask, agentId: agent.agentId, operatorId: agent.operatorId,
        scope, issuedAt: doc.issuedAt, expiresAt: doc.expiresAt, canonical: mandateCanonical(doc), principalSignature: body.principalSignature,
        status: 'active', spentCents: 0, reservations: {}, createdAt: at, updatedAt: at, runId: agent.runId ?? null, simulated: agent.simulated === true
      });
      this._event('mandate.created', row);
      return { codes: ['mandate_created'], ref: mandateId };
    });
  }

  /** Principal-signed revocation: window (60 s past / 5 s future on revokedAt), replay (nonce store, scoped to the credential),
   *  credential, signature, ownership, then the revocation itself; everything that reads runs under the mandate lock. */
  async revokeByPrincipal({ mandateId, body }) {
    if (typeof mandateId !== 'string' || !MANDATE_ID_RE.test(mandateId)) return { codes: ['statement_invalid'] };
    if (!exactKeys(body, ['principalSignature', 'revocation']) || typeof body.principalSignature !== 'string' || !SIG_RE.test(body.principalSignature)) return { codes: ['body_invalid'] };
    const st = body.revocation;
    if (validateRevocation(st).length || st.mandateId !== mandateId) return { codes: ['statement_invalid'] };
    const nowMs = this.clock();
    const t = Date.parse(st.revokedAt);
    if (!(t <= nowMs + WINDOW.futureSec * 1000 && t >= nowMs - WINDOW.pastSec * 1000)) return { codes: ['statement_window'] };
    return this.withLock(mandateId, async () => {   // taken before the first read: a checkout arriving later waits behind the revocation
      const cred = await this.stores.credentials.get(st.credentialId);   // a revoked credential may still revoke its mandates
      if (!cred) return { codes: ['credential_not_found'] };
      if (!principalSigOk(canonicalRevocationBytes(st), body.principalSignature, cred.publicJwk)) return { codes: ['principal_signature_invalid'] };
      const m = await this.stores.mandates.get(mandateId);
      if (!m) return { codes: ['mandate_not_found'] };
      if (m.credentialId !== cred.credentialId) return { codes: ['statement_invalid'] };   // no `m`: a stranger's request is not logged under this mandate's agent
      const claim = this.nonceStore ? await this.nonceStore.claim(this.hasher.hash('nonce', `principal:${cred.credentialId}:${st.nonce}`), NONCE_TTL_MS) : 'unavailable';
      if (claim !== 'claimed' && claim !== 'seen') return { codes: ['replay_check_unavailable'], m };
      if (m.status === 'revoked') return { codes: [claim === 'seen' ? 'statement_replay' : 'mandate_already_revoked'], ...(claim === 'seen' ? {} : { ref: mandateId }), m };
      // Seen but still active: an earlier attempt claimed the nonce and its write failed (nothing reactivates a mandate, and
      // the lock excludes a parallel attempt). The principal did sign this, so it is completed, not refused as a replay.
      const at = new Date(this.clock()).toISOString();
      const row = await this.stores.mandates.update({ ...m, status: 'revoked', revokedAt: at, revokedBy: 'principal', updatedAt: at });
      this._event('mandate.revoked', row);
      return { codes: ['mandate_revoked_now'], ref: mandateId, m: row };
    });
  }

  /** One agent checkout. Body { mandateId, checkoutRef, amountCents, currency, counterparty, category, promoCode? } (strict).
   *  Of a promo code only the keyed hash leaves this method (`promoKey`, on every answer to a well-formed body).
   *  `read` (optional, async) gives { mandate, ... } for the mandate id; it runs once, inside the mandate lock.
   *  `recheck` (optional, async) returns the caller's current refusal codes (key, agent and operator standing), judged on what
   *  `read` gave. It is followed only by the credential's status and the reservation; any code refuses, before anything is said
   *  about the mandate. A malformed body names no mandate: `recheck` then gets null, outside the lock, and is answered first
   *  too. Neither may call this service for the same mandate: the lock is not re-entrant, so that would wait forever. Info codes are not refusals and would read as
   *  `verified` with nothing reserved, so a recheck that returns only those (or no list) is an error. */
  async reserve({ agent, body, requestId, recheck = null, read = async (id) => ({ mandate: await this.stores.mandates.get(id) }) }) {
    if (typeof requestId !== 'string' || !REQUEST_ID_RE.test(requestId)) throw fault('request_id_invalid');
    const standing = async (rows) => {
      const refusals = recheck === null ? [] : await recheck(rows);
      if (!Array.isArray(refusals) || (refusals.length && trustResultOf(refusals) === 'verified')) throw fault('recheck_invalid');
      return refusals;
    };
    if (!isCheckoutBody(body) || (typeof body.mandateId !== 'string' || !MANDATE_ID_RE.test(body.mandateId))
      || (typeof body.checkoutRef !== 'string' || !CLIENT_REF_RE.test(body.checkoutRef)) || !Number.isSafeInteger(body.amountCents) || body.amountCents < 1 || body.amountCents > MANDATE_LIMITS.maxCapCents
      || (typeof body.currency !== 'string' || !CURRENCY_RE.test(body.currency)) || (typeof body.counterparty !== 'string' || !SCOPE_ENTRY_RE.test(body.counterparty)) || !CATEGORIES.includes(body.category)) {
      const refusals = await standing(null);
      return { codes: refusals.length ? refusals : ['body_invalid'] };
    }
    const reservationId = reservationIdFor(body.mandateId, body.checkoutRef);
    const promo = body.promoCode === undefined ? {} : { promoKey: this.hasher.hash('promo', body.promoCode) };
    return this.withLock(body.mandateId, async () => {
      const rows = await read(body.mandateId);
      const refusals = await standing(rows);
      if (refusals.length) return { codes: refusals, mandateId: body.mandateId, amountCents: body.amountCents, currency: body.currency, ...promo };
      const m = rows.mandate;
      if (!m) return { codes: ['mandate_not_found'], mandateId: body.mandateId, ...promo };
      const nowMs = this.clock();
      const out = { mandateId: m.mandateId, amountCents: body.amountCents, currency: body.currency, ...promo };
      if (typeof m.operatorId !== 'string' || m.operatorId !== agent.operatorId) return { codes: ['mandate_agent_mismatch'], ...out };
      const codes = scopeCodes(m, { agentId: agent.agentId, amountCents: body.amountCents, currency: body.currency, counterparty: body.counterparty, category: body.category, atMs: nowMs });
      if (codes.length) return { codes, ...out };
      // Standing and credential come before the idempotency answer: a repeated checkout is not confirmed on a revoked key or credential.
      const cred = await this.stores.credentials.get(m.credentialId);   // the last read: a revocation during recheck counts
      if (cred?.status !== 'active') return { codes: ['credential_revoked'], ...out };
      const at = new Date(nowMs).toISOString();
      const r = reserveSpend({ spentCents: m.spentCents, reservations: m.reservations, cumulativeCapCents: m.scope.cumulativeCapCents }, { reservationId, amountCents: body.amountCents, counterparty: body.counterparty, category: body.category, checkoutRef: body.checkoutRef, requestId, at });
      if (r.next) await this.stores.mandates.update({ ...m, ...r.next, updatedAt: at });
      return { codes: r.codes, ref: m.mandateId, ...(r.reservation ? { reservationId } : {}), ...out };
    });
  }

  /** A checkout's final outcome ('settled' | 'released') for the reservation that `requestId` made -> settleReservation's status:
   *  the outcome itself, 'unchanged', 'conflict', 'not_found' or 'invalid'. Written only when something changes. A revoked or
   *  expired mandate is settled too: its money was committed before. */
  async settle({ mandateId, reservationId, requestId, outcome }) {
    if (typeof mandateId !== 'string' || !MANDATE_ID_RE.test(mandateId)) return 'invalid';
    return this.withLock(mandateId, async () => {
      const m = await this.stores.mandates.get(mandateId);
      if (!m) return 'not_found';
      const at = new Date(this.clock()).toISOString();
      const { status, next } = settleReservation({ spentCents: m.spentCents, reservations: m.reservations }, { reservationId, requestId, outcome, at });
      if (next) await this.stores.mandates.update({ ...m, ...next, updatedAt: at });
      return status;
    });
  }
}
