// backend/services/kya/liability/agent-evidence.js
/** What KYA can prove about one agent purchase, re-derived from stored rows on every call (plan K4 ruling 4): the principal's
 *  signature is verified again over the stored mandate, and the scope is read from the signed document, never from the row's
 *  own scope. The agent's own signature cannot be verified again (it is not stored): the request's `keyRef` says that it verified,
 *  the verifier sets it only then. Two shapes: values for the Payments representment port, and the input of the liability rules.
 *  Rows that contradict each other, or whose times cannot be read, are reported as conflicts: they never support anybody's blame.
 *  No side effects. A failed read is thrown: it is no evidence of anything. */
import { verify } from 'crypto';
import { publicKeyObjectOf } from '../../../agents/core/agent-identity/jwk.js';
import { MANDATE_LIMITS, RESERVATION_OUTCOMES, canonicalMandateBytes, mandateDigest, scopeCodes } from '../../../agents/core/agent-identity/mandate.js';
import { keyStatusCodes } from '../../../agents/core/agent-identity/key-status.js';
import { MANDATE_CODES } from '../../../agents/core/agent-identity/verification.js';
import { classOf, isKnownCode, trustResultOf } from '../../../agents/core/agent-identity/reason-codes.js';
import { LIABILITY_RULES, OUTSIDE_MANDATE_CODES, POLICY_CHOICE_CODES } from '../../../agents/core/agent-identity/liability.js';
import { HIJACK_CONFIG } from '../hijack.js';
import { LATER_WINDOW_MS } from '../later-assessment.js';
import { mandateIdFor, requestIdOfCheckout } from '../ids.js';
import { REQUEST_ID_RE } from '../constants.js';

/** K2 levels: 1 = unusual intent only, 2 and 3 = the agent read an injected page or bought where a flagged page sent it. */
export const HIJACK_LEVEL_MIN = 2;
/** The detector whose held-out figure the findings quote, and the one in use (plan K5): the same layers and thresholds, and the page
 *  classifier beside them. Rows of both count alike; the quoted figure is the first one's only, so a row of the other names its version and gets that one's figures. */
const QUOTED = LIABILITY_RULES.detector.version;
const DETECTORS = [QUOTED, HIJACK_CONFIG.version];
const BAD_SIGNATURE = ['signature_invalid', 'keyid_mismatch', 'content_digest_mismatch', 'key_not_found', 'unknown_key'];
const DEAD_KEY = ['key_revoked', 'key_expired', 'key_not_yet_valid', 'key_rotated_out', 'key_not_active'];
/** Policy refusals whose paid counterparty is compared with the signed list too (U25); of another agent's mandate the list says nothing here. */
const LISTED_POLICY = POLICY_CHOICE_CODES.filter(c => c !== 'mandate_agent_mismatch');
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

const isKnown = (v) => (v ?? null) !== null && v !== '';
/** One value against everything that was signed or stored about it: one difference is a difference. */
function compare(charged, ...signed) {
  const known = signed.filter(isKnown);
  if (!isKnown(charged) || !known.length) return 'not_compared';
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

/** The mandate's reservations with their times, or null when they cannot be read as a whole: an entry without an amount, a known
 *  state or a time, or a list that does not add up to the total the mandate service keeps beside it (entries are missing). They
 *  are a part of the mandate's row, read by its primary key, at most MANDATE_LIMITS.maxReservations of them. */
function reservationsOf(mandate) {
  if (!mandate.reservations || typeof mandate.reservations !== 'object') return null;
  const list = Object.values(mandate.reservations).map(r => ({
    amountCents: r?.amountCents, known: r?.state === undefined || RESERVATION_OUTCOMES.includes(r.state), from: Date.parse(r?.at), until: r?.state === 'released' ? Date.parse(r.finalAt) : Infinity
  }));
  const readable = list.length <= MANDATE_LIMITS.maxReservations && list.every(r => r.known && Number.isSafeInteger(r.amountCents) && r.amountCents > 0 && !Number.isNaN(r.from) && !Number.isNaN(r.until));
  return readable && totalOf(list.filter(r => r.until === Infinity)) === mandate.spentCents ? list : null;
}
const totalOf = (list) => list.reduce((sum, r) => sum + r.amountCents, 0);

/** Start and end of the request: it was judged somewhere between them (it can wait for the mandate). Without a readable duration
 *  the end is NaN, and nothing about that moment can be confirmed. */
const spanOf = ({ ts, totalMs }) => { const start = Date.parse(ts); return { start, end: Number.isFinite(totalMs) && totalMs >= 0 ? start + Math.ceil(totalMs) + 1 : NaN }; };

/** Was the signed total used up when this request was judged? 'yes': even with only what was held during the whole request;
 *  'no': not even with everything that was held at any time of it; 'race': it depends on the moment, which is not stored (the
 *  same ms included); 'unreadable'. */
function overTotal({ mandate, doc, request, amountCents }) {
  const list = reservationsOf(mandate);
  const { start, end } = spanOf(request);
  if (!list || Number.isNaN(end)) return 'unreadable';
  const room = doc.cumulativeCapCents - amountCents;
  if (totalOf(list.filter(r => r.from < start && r.until > end)) > room) return 'yes';
  return totalOf(list.filter(r => r.from <= end && r.until >= start)) > room ? 'race' : 'no';
}

/** The counterparty that was paid against the signed list, and what the check said about it: do they agree? */
function counterpartyFits({ doc, codes, counterparty }) {
  const refused = codes.includes('counterparty_out_of_scope');
  if (!doc.counterparties) return !refused;
  return !isKnown(counterparty) || doc.counterparties.includes(counterparty) !== refused;
}

/** Whether an accepted purchase was inside the signed document when it was reserved, the cumulative cap included. */
function insideMandate({ mandate, doc, reservation, agentId }) {
  const atMs = Date.parse(reservation.at);
  const list = reservationsOf(mandate);
  return list !== null && totalOf(list.filter(r => r.until === Infinity && r.from <= atMs)) <= doc.cumulativeCapCents && scopeCodes({ agentId: doc.agentId, status: 'active', issuedAt: doc.issuedAt, expiresAt: doc.expiresAt, scope: scopeOf(doc) }, { ...reservation, agentId, currency: doc.currency, atMs }).length === 0;
}

/** Whether the signed document gives the same refusals for this charge as the check did, at the start or at the end of the request
 *  (spanOf). The counterparty and the total have checks of their own; the category of a refused request is not stored. */
function refusalConfirmed({ mandate, doc, request, codes, amountCents, currency }) {
  const revokedAt = revokedAtMs(mandate);
  if (Number.isNaN(revokedAt) || (codes.includes('category_out_of_scope') && !doc.categories)) return false;
  const stored = codes.filter(c => RECHECKED.includes(c)).sort().join();
  const at = (atMs) => scopeCodes(
    { agentId: doc.agentId, status: revokedAt <= atMs ? 'revoked' : 'active', issuedAt: doc.issuedAt, expiresAt: doc.expiresAt, scope: { ...scopeOf(doc), counterparties: ['any'], categories: ['any'] } },
    { agentId: request.agentId, amountCents, currency, counterparty: 'any', category: 'any', atMs }
  ).sort().join();
  const { start, end } = spanOf(request);
  if (Number.isNaN(start) || Number.isNaN(end)) return false;
  return at(start) === stored || at(end) === stored;
}

const isCount = (n) => Number.isInteger(n) && n >= 0;
const isKnownLevel = (h) => DETECTORS.includes(h?.version) && isCount(h.level);
/** The later assessment (later-assessment.js) with everything it always holds. Its time goes into a text, so it must be one. */
function isReadableLater(h) {
  const at = typeof h?.at === 'string' ? Date.parse(h.at) : NaN;
  return isKnownLevel(h) && h.level <= 3 && typeof h.degraded === 'boolean' && isCount(h.pagesUnscored) && !Number.isNaN(at) && new Date(at).toISOString() === h.at;
}
/** Why an assessment without a trace does not say "none found"; null: it does. A page the classifier did not see is such a reason, also
 *  where nothing waited for it. Rows without that field (v2, or the classifier off) are judged without it. */
function gapOf(h) {
  if (!isKnownLevel(h)) return h ? 'incomplete' : 'not_checked';
  if (h.degraded !== false) return h.pagesRead >= HIJACK_CONFIG.maxPages ? 'page_limit' : 'incomplete';
  return (h.pagesUnscored ?? 0) === 0 ? null : 'incomplete';
}
/** What both page checks say (plan K5 Task 9). A trace in either one counts; "none found" only by the one that counts: the later one if
 *  there is one. One that cannot be read finds nothing and rules nothing out. A refused request was never assessed: its row says
 *  level 0, which is not "nothing found". Nor does the level of another detector version count.
 *  `laterCheckAt` is there only when the answer rests on the later check, so the input (and its digest) of every other case stays. */
export function manipulationOf(verification) {
  const first = verification?.hijack; const later = verification?.hijackLater ?? null;
  const unusualIntent = INTENT_SIGNALS.some(s => first?.signals?.includes(s));
  const answer = (h, hijackSignal, hijackGap = null) => ({
    hijackSignal, hijackGap, unusualIntent, ...(DETECTORS.includes(h?.version) && h.version !== QUOTED ? { detector: h.version } : {}), ...(h && h === later && hijackSignal !== null ? { laterCheckAt: h.at } : {})
  });
  if (verification?.result !== 'verified') return answer(first, null, 'not_checked');
  if (isKnownLevel(first) && first.level >= HIJACK_LEVEL_MIN) return answer(first, true);
  if (later !== null && !isReadableLater(later)) return answer(first, null, 'incomplete');
  const counts = later ?? first;
  if (later !== null && later.level >= HIJACK_LEVEL_MIN) return answer(later, true);
  const gap = gapOf(counts);
  return answer(counts, gap === null ? false : null, gap);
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
    // A refused request has reserved nothing.
    if (failed.length && Object.values(mandate?.reservations ?? {}).some(r => r?.requestId === requestId)) conflicts.push('refusal_not_confirmed');
    const charge = compared.amount === 'same' && compared.currency === 'same';
    const recheck = outside && doc && charge;
    const total = recheck && codes.includes('cumulative_cap_exceeded') ? overTotal({ mandate, doc, request, ...purchase }) : null;
    if (recheck && (['no', 'unreadable'].includes(total) || !refusalConfirmed({ mandate, doc, request, codes, ...purchase }))) conflicts.push('refusal_not_confirmed');
    if ((recheck || (doc && codes.some(c => LISTED_POLICY.includes(c)))) && !counterpartyFits({ doc, codes, ...purchase })) conflicts.push('paid_counterparty_conflict');
    const paidUnknown = codes.includes('counterparty_out_of_scope') && !isKnown(purchase?.counterparty);

    let scope = 'unavailable';
    // Released: KYA believes that the purchase failed (U3). Made by another request: it pays for another checkout.
    if (conflicts.length || Object.values(compared).includes('different') || state === 'released') scope = 'inconsistent';
    else if (outside) scope = recheck && total !== 'race' && !paidUnknown ? 'out_of_scope' : 'unavailable';
    else if (doc && ['held', 'settled'].includes(state) && charge && compared.counterparty === 'same') scope = insideMandate({ mandate, doc, reservation, agentId: request.agentId }) ? 'in_scope' : 'inconsistent';

    return {
      facts: {
        found: true, codes, signatureVerified: Boolean(request.keyRef) && request.keyRef === key.keyRef, mandateSignature, scope, reservation: state, compared, conflicts: [...new Set(conflicts)], totalRace: total === 'race',
        keyCompromise: keyIsFine ? compromiseOf(key) : 'unknown', ...manipulationOf(verification)
      },
      refs, doc, reservationId: request.reservationId ?? null
    };
  }

  /** The Payments port: one value per AGENT_FACT_KINDS (null: unavailable), and beside them `charged_account`: whether the account
   *  that was charged is the mandate's ('same' | 'different' | 'not_compared'; null: no evidence). Values only: no identifier leaves KYA. */
  async forRepresentment(input) {
    const { facts: f, doc, reservationId } = await this.collect(input);
    if (!f.found) return { agent_signature: null, mandate_signature: null, mandate_scope: null, agent_key: null, mandate_cap: null, mandate_expiry: null, agent_requests: null, charged_account: null };
    const has = (list) => f.codes.some(c => list.includes(c));
    return {
      agent_signature: f.signatureVerified ? 'verified' : has(BAD_SIGNATURE) ? 'not_verified' : null,
      mandate_signature: f.mandateSignature === 'unavailable' ? null : f.mandateSignature,
      mandate_scope: ['in_scope', 'out_of_scope'].includes(f.scope) ? f.scope : null,
      // without a verified signature the key is only a claim, and one refused for its status was not in good standing
      agent_key: !f.signatureVerified || (f.keyCompromise === 'none' && has(DEAD_KEY)) ? null : { none: 'good', suspected: 'suspected', confirmed: 'compromised' }[f.keyCompromise] ?? null,
      mandate_cap: doc?.currency === 'USD' ? doc.perPurchaseCapCents / 100 : null, mandate_expiry: doc ? doc.expiresAt.slice(0, 10) : null,
      agent_requests: reservationId ? (await this.stores.requests.listWhere('reservationId', reservationId)).length : null,
      charged_account: f.compared.account
    };
  }

  /** Whether the later page check of this purchase can still come and change the finding: a trace found at the
   *  purchase stands. For the reader only: it is no evidence, so it is not in the facts. */
  async laterCheckOpen({ checkoutId }, nowMs) {
    const v = await this.verificationOf(checkoutId);
    return v?.result === 'verified' && v.hijack?.pagesPending > 0 && !(v.hijack.level >= HIJACK_LEVEL_MIN) && !v.hijackLater && nowMs - Date.parse(v.ts) < LATER_WINDOW_MS;
  }

  /** -> { facts, refs }: the input of proposeLiability, and the ids of the rows it came from (kept apart from the facts). */
  async forLiability(input) {
    const { facts, refs } = await this.collect(input);
    return { facts, refs };
  }
}
