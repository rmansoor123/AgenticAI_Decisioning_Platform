// backend/services/kya/liability/agent-evidence.js
/** What KYA can prove about one agent purchase, re-derived from stored rows on every call (plan K4 ruling 4): the principal's
 *  signature is verified again over the stored mandate, and the scope is read from the signed document, never from the row's
 *  own scope. The agent's own signature cannot be verified again (it is not stored): the request's `keyRef` says that it verified,
 *  the verifier sets it only then. Two shapes: values for the Payments representment port, and the input of the liability rules.
 *  Rows that contradict each other, or whose times cannot be read, are reported as conflicts: they never support anybody's blame.
 *  No side effects. A failed read is thrown: it is no evidence of anything. */
import { verify } from 'crypto';
import { publicKeyObjectOf } from '../../../agents/core/agent-identity/jwk.js';
import { canonicalMandateBytes, mandateDigest, scopeCodes } from '../../../agents/core/agent-identity/mandate.js';
import { keyStatusCodes } from '../../../agents/core/agent-identity/key-status.js';
import { MANDATE_CODES } from '../../../agents/core/agent-identity/verification.js';
import { classOf, isKnownCode, trustResultOf } from '../../../agents/core/agent-identity/reason-codes.js';
import { OUTSIDE_MANDATE_CODES } from '../../../agents/core/agent-identity/liability.js';
import { HIJACK_CONFIG } from '../hijack.js';
import { mandateIdFor, requestIdOfCheckout } from '../ids.js';
import { REQUEST_ID_RE } from '../constants.js';

/** K2 levels: 1 = unusual intent only, 2 and 3 = the agent read an injected page or bought where a flagged page sent it. */
export const HIJACK_LEVEL_MIN = 2;
const BAD_SIGNATURE = ['signature_invalid', 'keyid_mismatch', 'content_digest_mismatch', 'key_not_found', 'unknown_key'];
const DEAD_KEY = ['key_revoked', 'key_expired', 'key_not_yet_valid', 'key_rotated_out', 'key_not_active'];
const INTENT_SIGNALS = ['category_outside_agent', 'purpose_no_purchase'];
/** Only the operator's own report confirms a compromise (ruling 5); whatever the platform wrote is its suspicion. */
function compromiseOf({ status, revocationReason, revokedBy }) {
  if (status !== 'revoked' || !['key_compromised', 'key_compromise_suspected'].includes(revocationReason)) return 'none';
  if (revocationReason === 'key_compromise_suspected' || revokedBy === 'platform') return 'suspected';
  return revokedBy === 'operator' ? 'confirmed' : 'unknown';
}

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

/** The refusals outside the mandate that the signed document, the charge and the stored revocation can confirm. */
const RECHECKED = ['mandate_expired', 'mandate_revoked', 'mandate_not_yet_valid', 'currency_mismatch', 'over_per_purchase_cap'];

/** One value against everything that was signed or stored about it: one difference is a difference. */
function compare(charged, ...signed) {
  const known = signed.filter(v => (v ?? null) !== null);
  if ((charged ?? null) === null || !known.length) return 'not_compared';
  return known.every(v => v === charged) ? 'same' : 'different';
}

/** When a key, mandate or credential was revoked: Infinity for never, NaN (which passes no comparison) when its row does not say. */
function revokedAtMs(row, standing = ['active']) {
  if (row.status === 'revoked') return Date.parse(row.revokedAt);
  return standing.includes(row.status) && !row.revokedAt ? Infinity : NaN;
}

/** Whether this key could sign this request, by the key's record now. */
function keyFits(key, request) {
  const before = { ...key, status: key.rotatedAt ? 'rotated' : 'active' };   // the status without a later revocation
  return key.role === 'agent' && key.agentId === request.agentId && key.operatorId === request.operatorId
    && revokedAtMs(key, ['active', 'rotated']) >= Date.parse(request.ts) && keyStatusCodes(before, { createdMs: request.created * 1000 }).length === 0;
}

/** The stored verdicts, their codes and the two rows against each other. */
function verdictsAgree(request, verification) {
  const codes = [...new Set(request.codes)].sort();
  const verdict = trustResultOf(codes);
  if (request.verdict !== verdict || (verdict === 'verified' && !codes.some(c => c === 'reservation_ok' || c === 'reservation_existing'))) return false;
  return !verification || (verification.result === verdict && [...new Set(verification.codes)].sort().join() === codes.join());
}

const scopeOf = ({ currency, perPurchaseCapCents, cumulativeCapCents, counterparties, categories }) => ({ currency, perPurchaseCapCents, cumulativeCapCents, ...(counterparties ? { counterparties } : {}), ...(categories ? { categories } : {}) });

/** Whether an accepted purchase was inside the signed document when it was reserved, the cumulative cap included. */
function insideMandate({ mandate, doc, reservation, agentId }) {
  const atMs = Date.parse(reservation.at);
  const spent = Object.values(mandate.reservations).filter(r => r.state !== 'released' && Date.parse(r.at) <= atMs).reduce((sum, r) => sum + r.amountCents, 0);
  return spent <= doc.cumulativeCapCents && scopeCodes({ agentId: doc.agentId, status: 'active', issuedAt: doc.issuedAt, expiresAt: doc.expiresAt, scope: scopeOf(doc) }, { ...reservation, agentId, currency: doc.currency, atMs }).length === 0;
}

/** Whether the signed document gives the same refusals for this charge as the check did, at the start or at the end of the request
 *  (it can wait for the mandate). Counterparty and category of a refused request are not stored, so they are left out. */
function refusalConfirmed({ mandate, doc, request, codes, amountCents, currency }) {
  const revokedAt = revokedAtMs(mandate);
  if (Number.isNaN(revokedAt) || (codes.includes('counterparty_out_of_scope') && !doc.counterparties) || (codes.includes('category_out_of_scope') && !doc.categories)) return false;
  const stored = codes.filter(c => RECHECKED.includes(c)).sort().join();
  const at = (atMs) => scopeCodes(
    { agentId: doc.agentId, status: revokedAt <= atMs ? 'revoked' : 'active', issuedAt: doc.issuedAt, expiresAt: doc.expiresAt, scope: { ...scopeOf(doc), counterparties: ['any'], categories: ['any'] } },
    { agentId: request.agentId, amountCents, currency, counterparty: 'any', category: 'any', atMs }
  ).sort().join();
  const start = Date.parse(request.ts);
  return at(start) === stored || at(start + Math.ceil(request.totalMs ?? 0) + 1) === stored;
}

/** A refused request was never assessed: its row says level 0, which is not "nothing found". Nor does the level of another
 *  detector version count: the findings quote the result of this one. */
function manipulationOf(verification) {
  const h = verification?.hijack;
  const unusualIntent = INTENT_SIGNALS.some(s => h?.signals?.includes(s));
  const answer = (hijackSignal, hijackGap = null) => ({ hijackSignal, hijackGap, unusualIntent });
  if (verification?.result !== 'verified' || !h) return answer(null, 'not_checked');
  if (h.version !== HIJACK_CONFIG.version || !Number.isInteger(h.level) || h.level < 0) return answer(null, 'incomplete');
  if (h.level >= HIJACK_LEVEL_MIN) return answer(true);
  if (h.degraded === false) return answer(false);
  return answer(null, h.pagesRead >= HIJACK_CONFIG.maxPages ? 'page_limit' : 'incomplete');
}

export class AgentEvidence {
  /** verificationOf(checkoutId) -> the K2 verification row or null (then the hijack signal is not known). hasher: KYA's keyed
   *  hasher; without it the charged account cannot be compared with the mandate's principal (U20). */
  constructor({ stores, hasher = null, verificationOf = async () => null }) { Object.assign(this, { stores, hasher, verificationOf }); }

  /** purchase: { amountCents, currency, counterparty, accountId? } of the disputed checkout, as Payments stored it. `accountId`
   *  (the account that was charged) is hashed here and goes nowhere else.
   *  -> { facts, refs, doc, reservationId }: `facts` is the input of proposeLiability and holds no identifier. */
  async collect({ requestRef, checkoutId, purchase }) {
    const nothing = (missing, requestId = null) => ({ facts: { found: false, missing }, refs: { requestId }, doc: null, reservationId: null });
    const request = typeof requestRef === 'string' && REQUEST_ID_RE.test(requestRef) ? await this.stores.requests.get(requestRef) : null;
    if (!request) return nothing('request');
    const { requestId } = request;
    // A reference is evidence for its own checkout only (K2 trust resolver: agent_ref_mismatch).
    if (requestIdOfCheckout(checkoutId) !== requestId) return nothing('other_checkout', requestId);
    // The verification before the mandate: a settlement writes the mandate first, so the row never seems ahead of it.
    const verification = await this.verificationOf(checkoutId);
    if (verification && (verification.requestId !== requestId || verification.checkoutId !== checkoutId)) return nothing('other_checkout', requestId);
    const [key, mandate] = await Promise.all([request.keyId ? this.stores.keys.get(request.keyId) : null, request.mandateId ? this.stores.mandates.get(request.mandateId) : null]);
    if (!key) return nothing('key', requestId);
    const refs = { requestId, operatorId: request.operatorId ?? null, agentId: request.agentId ?? null, mandateId: request.mandateId ?? null, keyRef: request.keyRef ?? null };
    const readable = [request, ...(verification ? [verification] : [])].every(r => Array.isArray(r.codes) && r.codes.every(isKnownCode));
    if (!readable) return { ...nothing('record'), refs };
    const credential = mandate ? await this.stores.credentials.get(mandate.credentialId) : null;
    const { signature: mandateSignature, doc } = signedMandate(mandate, credential);
    const codes = [...new Set([...request.codes, ...(verification?.codes ?? [])])].sort();
    const failed = codes.filter(c => classOf(c) !== 'info');
    const outside = codes.some(c => OUTSIDE_MANDATE_CODES.includes(c));

    const reservation = request.reservationId && Object.hasOwn(mandate?.reservations ?? {}, request.reservationId) ? mandate.reservations[request.reservationId] : null;
    const state = reservation ? reservation.state ?? 'held' : request.reservationId ? 'missing' : 'none';
    const account = this.hasher && typeof purchase?.accountId === 'string' ? this.hasher.hash('principal', purchase.accountId) : null;
    const compared = {
      amount: compare(purchase?.amountCents, reservation?.amountCents, verification?.amountCents),
      currency: compare(purchase?.currency, reservation ? doc?.currency : null, verification?.currency),   // refused: the signed one may be the reason
      counterparty: compare(purchase?.counterparty, reservation?.counterparty),
      account: compare(account, mandate?.principalHash, credential?.principalHash)
    };

    const keyIsFine = keyFits(key, request);
    const reservedAt = Date.parse(reservation?.at);
    const conflicts = [
      ...(verdictsAgree(request, verification) ? [] : ['verdict_conflict']),
      ...(verification && verification.decision !== 'submit' ? ['not_handed_over'] : []),
      ...((verification?.outcome ?? null) !== null && verification.outcome !== state ? ['outcome_conflict'] : []),
      // A request that was refused before its mandate was read may have been refused for its key.
      ...(keyIsFine || !failed.every(c => MANDATE_CODES.includes(c)) ? [] : ['key_record_conflict']),
      ...(reservation && reservation.requestId !== requestId ? ['reservation_of_another_request'] : []),
      // The same ms: the verdict says which came first.
      ...(reservation && !(revokedAtMs(mandate) >= reservedAt) ? ['mandate_record_conflict'] : []),
      ...(reservation && credential && !(revokedAtMs(credential) >= reservedAt) ? ['credential_record_conflict'] : [])
    ];
    const charge = compared.amount === 'same' && compared.currency === 'same';
    if (outside && doc && charge && !refusalConfirmed({ mandate, doc, request, codes, ...purchase })) conflicts.push('refusal_not_confirmed');

    let scope = 'unavailable';
    // Released: KYA believes that the purchase failed (U3). Made by another request: it pays for another checkout.
    if (conflicts.length || Object.values(compared).includes('different') || state === 'released') scope = 'inconsistent';
    else if (outside) scope = doc && charge ? 'out_of_scope' : 'unavailable';
    else if (doc && ['held', 'settled'].includes(state) && charge && compared.counterparty === 'same') scope = insideMandate({ mandate, doc, reservation, agentId: request.agentId }) ? 'in_scope' : 'inconsistent';

    return {
      facts: {
        found: true, codes, signatureVerified: Boolean(request.keyRef) && request.keyRef === key.keyRef, mandateSignature, scope, reservation: state, compared, conflicts,
        keyCompromise: keyIsFine ? compromiseOf(key) : 'unknown', ...manipulationOf(verification)
      },
      refs, doc, reservationId: request.reservationId ?? null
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
      agent_key: !f.signatureVerified || (f.keyCompromise === 'none' && has(DEAD_KEY)) ? null : { none: 'good', suspected: 'suspected', confirmed: 'compromised' }[f.keyCompromise] ?? null,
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
