// backend/services/kya/liability/agent-evidence.js
/** What KYA can prove about one agent purchase, re-derived from stored rows on every call (plan K4 ruling 4): the principal's
 *  signature is verified again over the stored mandate, and the scope is read from the signed document, never from the row's
 *  own scope. The agent's own signature cannot be verified again (it is not stored): the request's `keyRef` says that it verified,
 *  the verifier sets it only then. Two shapes: values for the Payments representment port, and the input of the liability rules.
 *  No side effects. A failed read is thrown: it is no evidence of anything. */
import { verify } from 'crypto';
import { publicKeyObjectOf } from '../../../agents/core/agent-identity/jwk.js';
import { canonicalMandateBytes, mandateDigest, scopeCodes } from '../../../agents/core/agent-identity/mandate.js';
import { OUTSIDE_MANDATE_CODES } from '../../../agents/core/agent-identity/liability.js';
import { HIJACK_CONFIG } from '../hijack.js';
import { mandateIdFor, requestIdOfCheckout } from '../ids.js';
import { REQUEST_ID_RE } from '../constants.js';

/** K2 levels: 1 = unusual intent only, 2 and 3 = the agent read an injected page or bought where a flagged page sent it. */
export const HIJACK_LEVEL_MIN = 2;
const BAD_SIGNATURE = ['signature_invalid', 'keyid_mismatch', 'content_digest_mismatch', 'key_not_found', 'unknown_key'];
const DEAD_KEY = ['key_revoked', 'key_expired', 'key_not_yet_valid', 'key_rotated_out', 'key_not_active'];
const INTENT_SIGNALS = ['category_outside_agent', 'purpose_no_purchase'];
const COMPROMISE_OF = new Map([['key_compromised', 'confirmed'], ['key_compromise_suspected', 'suspected']]);

/** The mandate document the principal signed, or why there is none. */
export function signedMandate(m, credential) {
  if (!m || !credential?.publicJwk) return { signature: 'unavailable', doc: null };
  try {
    const doc = JSON.parse(m.canonical);
    const ok = mandateIdFor(mandateDigest(doc)) === m.mandateId && doc.agentId === m.agentId && doc.credentialId === credential.credentialId
      && verify(null, canonicalMandateBytes(doc), publicKeyObjectOf(credential.publicJwk), Buffer.from(m.principalSignature, 'base64url'));
    return ok ? { signature: 'valid', doc } : { signature: 'invalid', doc: null };
  } catch { return { signature: 'invalid', doc: null }; }
}

const compare = (charged, signed) => ((charged ?? null) === null || (signed ?? null) === null ? 'not_compared' : charged === signed ? 'same' : 'different');

/** What was charged against what was signed. A refused checkout has no reservation: its counterparty was never stored, and
 *  its amount is the one the verification kept. */
function comparedWith({ purchase, reservation, doc, verification }) {
  const signed = reservation ? { amountCents: reservation.amountCents, currency: doc?.currency, counterparty: reservation.counterparty } : { amountCents: verification?.amountCents, currency: verification?.currency };
  return { amount: compare(purchase?.amountCents, signed.amountCents), currency: compare(purchase?.currency, signed.currency), counterparty: compare(purchase?.counterparty, signed.counterparty) };
}

/** Whether an accepted purchase was inside the signed document when it was reserved, the cumulative cap included. */
function insideMandate({ mandate, doc, reservation, agentId }) {
  const { currency, perPurchaseCapCents, cumulativeCapCents, counterparties, categories, issuedAt, expiresAt } = doc;
  const atMs = Date.parse(reservation.at);
  const status = mandate.revokedAt && Date.parse(mandate.revokedAt) < atMs ? 'revoked' : 'active';   // the same ms: the verdict says it came first
  const scope = { currency, perPurchaseCapCents, cumulativeCapCents, ...(counterparties ? { counterparties } : {}), ...(categories ? { categories } : {}) };
  const spent = Object.values(mandate.reservations).filter(r => r.state !== 'released' && Date.parse(r.at) <= atMs).reduce((sum, r) => sum + r.amountCents, 0);
  return spent <= cumulativeCapCents && scopeCodes({ agentId: doc.agentId, status, issuedAt, expiresAt, scope }, { ...reservation, agentId, currency, atMs }).length === 0;
}

/** A refused request was never assessed: its row says level 0, which is not "nothing found". */
function manipulationOf(verification) {
  const h = verification?.hijack;
  const unusualIntent = INTENT_SIGNALS.some(s => h?.signals?.includes(s));
  const answer = (hijackSignal, hijackGap = null) => ({ hijackSignal, hijackGap, unusualIntent });
  if (verification?.result !== 'verified' || !Number.isInteger(h?.level)) return answer(null, 'not_checked');
  if (h.level >= HIJACK_LEVEL_MIN) return answer(true);
  if (h.degraded === false) return answer(false);
  return answer(null, h.version === HIJACK_CONFIG.version && h.pagesRead >= HIJACK_CONFIG.maxPages ? 'page_limit' : 'incomplete');
}

export class AgentEvidence {
  /** verificationOf(checkoutId) -> the K2 verification row or null (then the hijack signal is not known). */
  constructor({ stores, verificationOf = async () => null }) { Object.assign(this, { stores, verificationOf }); }

  /** purchase: { amountCents, currency, counterparty } of the disputed checkout, as Payments stored it.
   *  -> { facts, refs, doc, reservationId }: `facts` is the input of proposeLiability and holds no identifier. */
  async collect({ requestRef, checkoutId, purchase }) {
    const nothing = (missing, requestId = null) => ({ facts: { found: false, missing }, refs: { requestId }, doc: null, reservationId: null });
    const request = typeof requestRef === 'string' && REQUEST_ID_RE.test(requestRef) ? await this.stores.requests.get(requestRef) : null;
    if (!request) return nothing('request');
    const { requestId } = request;
    // A reference is evidence for its own checkout only (K2 trust resolver: agent_ref_mismatch).
    if (requestIdOfCheckout(checkoutId) !== requestId) return nothing('other_checkout', requestId);
    const [key, mandate, verification] = await Promise.all([
      request.keyId ? this.stores.keys.get(request.keyId) : null, request.mandateId ? this.stores.mandates.get(request.mandateId) : null, this.verificationOf(checkoutId)
    ]);
    if (verification && (verification.requestId !== requestId || verification.checkoutId !== checkoutId)) return nothing('other_checkout', requestId);
    if (!key) return nothing('key', requestId);
    const credential = mandate ? await this.stores.credentials.get(mandate.credentialId) : null;
    const codes = [...new Set([...(request.codes ?? []), ...(verification?.codes ?? [])])].sort();
    const { signature: mandateSignature, doc } = signedMandate(mandate, credential);

    const reservation = request.reservationId && Object.hasOwn(mandate?.reservations ?? {}, request.reservationId) ? mandate.reservations[request.reservationId] : null;
    const state = reservation ? reservation.state ?? 'held' : request.reservationId ? 'missing' : 'none';
    const compared = comparedWith({ purchase, reservation, doc, verification });
    // Released: KYA believes that the purchase failed (U3). Made by another request: it pays for another checkout.
    const contradicts = Object.values(compared).includes('different') || (reservation !== null && (!['held', 'settled'].includes(state) || reservation.requestId !== requestId));
    let scope = 'unavailable';
    if (contradicts) scope = 'inconsistent';
    else if (codes.some(c => OUTSIDE_MANDATE_CODES.includes(c))) scope = 'out_of_scope';
    else if (doc && reservation && Object.values(compared).every(c => c === 'same')) scope = insideMandate({ mandate, doc, reservation, agentId: request.agentId }) ? 'in_scope' : 'inconsistent';

    const revokedLater = key.revokedAt && Date.parse(key.revokedAt) >= Date.parse(request.ts);
    return {
      facts: {
        found: true, codes, signatureVerified: Boolean(request.keyRef) && request.keyRef === key.keyRef, mandateSignature, scope, reservation: state, compared,
        keyCompromise: (revokedLater && COMPROMISE_OF.get(key.revocationReason)) || 'none', ...manipulationOf(verification)
      },
      refs: { requestId, operatorId: request.operatorId ?? null, agentId: request.agentId ?? null, mandateId: request.mandateId ?? null, keyRef: request.keyRef ?? null },
      doc, reservationId: request.reservationId ?? null
    };
  }

  /** The Payments port: one value per AGENT_FACT_KINDS (null: unavailable). Values only: no identifier leaves KYA. */
  async forRepresentment(input) {
    const { facts: f, doc, reservationId } = await this.collect(input);
    if (!f.found) return { agent_signature: null, mandate_signature: null, mandate_scope: null, agent_key: null, mandate_cap: null, mandate_expiry: null, agent_requests: null };
    const has = (list) => f.codes.some(c => list.includes(c));
    return {
      agent_signature: f.signatureVerified ? 'verified' : has(BAD_SIGNATURE) ? 'not_verified' : null,
      mandate_signature: f.mandateSignature === 'unavailable' ? null : f.mandateSignature,
      mandate_scope: ['in_scope', 'out_of_scope'].includes(f.scope) ? f.scope : null,
      // without a verified signature the key is only a claim, and one refused for its status was not in good standing
      agent_key: !f.signatureVerified ? null : f.keyCompromise === 'none' && has(DEAD_KEY) ? null : { none: 'good', suspected: 'suspected', confirmed: 'compromised' }[f.keyCompromise],
      mandate_cap: doc?.currency === 'USD' ? doc.perPurchaseCapCents / 100 : null, mandate_expiry: doc ? doc.expiresAt.slice(0, 10) : null,
      agent_requests: reservationId ? (await this.stores.requests.listWhere('reservationId', reservationId)).length : null
    };
  }

  /** -> { facts, refs }: the input of proposeLiability, and the ids of the rows it came from (kept apart from the facts). */
  async forLiability(input) {
    const { facts, refs } = await this.collect(input);
    return { facts, refs };
  }
}
