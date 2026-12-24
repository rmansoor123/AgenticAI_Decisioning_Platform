// backend/services/kya/views.js — admin views (plan K1 R8, R12, ruling 22). Admin only (the routers gate them); principals
// appear masked only (BYR-…WXYZ), never hashed values; keys show keyRef, role, status and validity (the public JWK and the key
// id only on the key-directory route); requests show codes. Every view is an explicit field list (no pass-through). What
// depends on the time (an expired mandate, a lapsed first approval, a key past its validity) is derived here from `nowMs`.
import { MANDATE_STATUSES, SECOND_REVIEW_TTL_MS } from './constants.js';
import { keyStatusCodes } from '../../agents/core/agent-identity/key-status.js';

const list = (v) => (Array.isArray(v) ? [...v] : []);

/** The stored statuses and the derived one. */
export const MANDATE_VIEW_STATUSES = Object.freeze([...MANDATE_STATUSES, 'expired']);
/** An active mandate is expired from `expiresAt` on (also when that cannot be read: nothing can be bought with it). */
export const mandateStatus = (m, nowMs) => (m.status === 'active' && !(Date.parse(m.expiresAt) > nowMs) ? 'expired' : m.status);

/** The first approval while it still counts (the registry's rule: it lapses after SECOND_REVIEW_TTL_MS), else null. */
export function openApproval(o, nowMs) {
  const ageMs = nowMs - Date.parse(o.pendingApproval?.at);
  return ageMs >= 0 && ageMs < SECOND_REVIEW_TTL_MS ? o.pendingApproval : null;
}

export function operatorView(o, nowMs) {
  const approval = openApproval(o, nowMs);
  return {
    operatorId: o.operatorId, status: o.status, country: o.country ?? null, kyb: o.kyb ? { version: o.kyb.version, recommendation: o.kyb.recommendation, codes: list(o.kyb.codes), checkedAt: o.kyb.checkedAt } : null,
    pendingApproval: approval ? { action: approval.action, reviewerId: approval.reviewerId, at: approval.at } : null,
    history: list(o.history).slice(-20).map(h => ({ action: h.action, reviewerId: h.reviewerId, reasonCode: h.reasonCode, at: h.at, ...(h.firstReviewerId ? { firstReviewerId: h.firstReviewerId } : {}) })),
    createdAt: o.createdAt, updatedAt: o.updatedAt ?? null, simulated: o.simulated === true
  };
}
export const agentView = (a) => ({ agentId: a.agentId, operatorId: a.operatorId, purpose: a.purpose, categories: list(a.categories), status: a.status, createdAt: a.createdAt, simulated: a.simulated === true });
/** `expired` is the key-status rule at `nowMs`: an active or rotated key past `validTo` (its stored status does not change). */
export const keyView = (k, nowMs) => ({
  keyRef: k.keyRef, role: k.role, operatorId: k.operatorId, agentId: k.agentId ?? null, status: k.status, validFrom: k.validFrom ?? null, validTo: k.validTo ?? null,
  overlapUntil: k.overlapUntil ?? null, rotatedAt: k.rotatedAt ?? null, replacedBy: k.replacedBy ?? null, revokedAt: k.revokedAt ?? null, revokedBy: k.revokedBy ?? null, revocationReason: k.revocationReason ?? null, simulated: k.simulated === true,
  expired: keyStatusCodes(k, { createdMs: nowMs }).includes('key_expired')
});
/** Counterparties are counted, never listed. A count of 0 or an empty category list: the mandate does not limit it. */
export const mandateView = (m, nowMs) => ({
  mandateId: m.mandateId, principal: m.principalMask ?? null, agentId: m.agentId, operatorId: m.operatorId, status: mandateStatus(m, nowMs),
  scope: { currency: m.scope?.currency ?? null, perPurchaseCapCents: m.scope?.perPurchaseCapCents ?? null, cumulativeCapCents: m.scope?.cumulativeCapCents ?? null, counterpartyCount: list(m.scope?.counterparties).length, categories: list(m.scope?.categories) },
  spentCents: m.spentCents ?? 0, reservationCount: Object.keys(m.reservations || {}).length, issuedAt: m.issuedAt, expiresAt: m.expiresAt, revokedAt: m.revokedAt ?? null, revokedBy: m.revokedBy ?? null, simulated: m.simulated === true
});
/** A row without `keyRef` was refused before the key's holder was established: its key id is what the caller claimed, so it
 *  has its own name and is never shown as the caller's key. */
export const requestView = (r) => ({
  requestId: r.requestId, ts: r.ts, route: r.route, verdict: r.verdict, codes: list(r.codes), keyRef: r.keyRef ?? null, claimedKeyId: r.keyRef ? null : r.keyId ?? null,
  operatorId: r.operatorId ?? null, agentId: r.agentId ?? null, mandateId: r.mandateId ?? null, httpStatus: r.httpStatus, verifyMs: r.verifyMs ?? null, simulated: r.simulated === true
});
/** Web Bot Auth draft directory shape ({ keys: [JWK] }), `unverified` against the draft: admin read only (public keys are
 *  admin-only, spec §4). The operator's agent keys that are valid now, by the verifier's key rule (status, validTo,
 *  overlapUntil). Whether their requests are accepted also depends on the operator's status: the route answers it beside them. */
export const keyDirectoryView = (keys, nowMs) => ({
  keys: keys.filter(k => k.role === 'agent' && k.publicJwk && keyStatusCodes(k, { createdMs: nowMs }).length === 0).map(k => ({ kty: k.publicJwk.kty, crv: k.publicJwk.crv, x: k.publicJwk.x, kid: k.keyId })),
  shape: 'web-bot-auth-draft', verification: 'unverified'
});
