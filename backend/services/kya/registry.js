// backend/services/kya/registry.js — operators, agents and keys (spec §4-§5, plan K1 R5, rulings 10-12). Two kinds of caller:
//  * the ingress verifier, AFTER the signature, key status, replay and standing checks passed: apply (proof of possession of
//    the root key), register an agent, register / rotate / revoke an agent key (signed by the operator's active root key).
//    These return { codes, ref } (codes from the core catalogue) and never throw for a refusal;
//  * the analyst API: activate, restrict, suspend, reinstate an operator, revoke any key on the platform's initiative. Each
//    needs a token-resolved reviewer, runs under a per-operator (per-key) lock, writes exactly one audit entry (codes only)
//    and throws KyaError(code, status) for a refusal. Activation without a KYB `approve` or of a company that shares its
//    registry number, legal name or domain with a suspended operator, and reinstatement from `suspended`, need a second,
//    different reviewer. Nothing here runs automatically.
// Locks are taken in one order: operator, then `ref:<keyRef>` (every change of an existing key row), then `key:<thumbprint>`
// (every new key row: existence check and put together, so a key has one owner). A multi-row operation writes the row that
// completes it last, so the same call can be repeated after a failed write.
import { jwkThumbprint, normalizePublicJwk } from '../../agents/core/agent-identity/jwk.js';
import { isIsoTs } from '../../agents/core/account-security/fields.js';
import { notifyAudit } from '../../agents/core/safety/governance/notify.js';
import { openApproval, reviewerIdOf } from './approvals.js';
import { runKyb, normalizeLegalName, normalizeRegistryNumber, normalizeDomain } from './kyb.js';
import { operatorIdFor, agentIdFor, keyRefFor, CLIENT_REF_RE } from './ids.js';
import { registryEvent } from './events.js';
import { createKeyedLock } from './keyed-lock.js';
import { ANALYST_REASONS, OPERATOR_REVOKE_REASONS, AGENT_PURPOSES, CATEGORIES, KYA_AUDIT_TYPES, OPERATOR_ID_RE, AGENT_ID_RE, KEY_REF_RE } from './constants.js';

export class KyaError extends Error {
  constructor(code, status = 409) { super(code); this.name = 'KyaError'; this.code = code; this.status = status; }
}
export const KEY_LIMITS = Object.freeze({ maxValidityMs: 365 * 86400000, rootValidityMs: 2 * 365 * 86400000, maxOverlapSec: 86400, historyMax: 50 });
const APPLY_KEYS = ['contactDomain', 'country', 'legalName', 'registryNumber', 'rootKey'];
const isPlain = (o) => o !== null && typeof o === 'object' && !Array.isArray(o);
export const exactKeys = (o, keys) => isPlain(o) && Object.keys(o).length === keys.length && keys.every(k => Object.hasOwn(o, k));
const isId = (v, re) => typeof v === 'string' && re.test(v);
const DOMAIN_RE = /^(?=.{4,253}$)[a-z0-9-]{1,63}(\.[a-z0-9-]{1,63})+$/;
const iso = (ms) => new Date(ms).toISOString();
const ownPendingRoot = (key, operatorId) => key.role === 'operator_root' && key.operatorId === operatorId && key.status === 'pending';
const COMPANY_HASHES = ['registryHash', 'legalNameHash', 'domainHash'];

export class RegistryService {
  constructor({ stores, hasher, publisher, getAudit = () => null, kybData, pendingCap = null, clock = Date.now }) {
    Object.assign(this, { stores, hasher, publisher, getAudit, kybData, pendingCap, clock });
    this.withLock = createKeyedLock();
  }

  _event(fields, row) { this.publisher?.publishRegistry(registryEvent({ ts: iso(this.clock()), runId: row?.runId ?? null, simulated: row?.simulated === true, ...fields })); }

  // ---- ingress (after verification) -------------------------------------------------------------------------------------

  /** Proof of possession: the request was signed by `rootKey` itself (the verifier checked keyid = its thumbprint). Anyone can
   *  apply, so a new application needs `admit()` (the caller's limit per address) and a place under `pendingCap`, both before
   *  any KYB work or row. One that exists, or that stopped half way, was counted when it was new and is never refused here. */
  async applyOperator({ body, runId = null, simulated = false, admit = null }) {
    if (!exactKeys(body, APPLY_KEYS) || typeof body.legalName !== 'string' || body.legalName.length > 200 || (typeof body.country !== 'string' || !/^[A-Z]{2}$/.test(body.country))
      || (typeof body.registryNumber !== 'string' || !/^[A-Za-z0-9-]{3,32}$/.test(body.registryNumber)) || (typeof body.contactDomain !== 'string' || !DOMAIN_RE.test(body.contactDomain))) return { codes: ['body_invalid'] };
    let jwk;
    try { jwk = normalizePublicJwk(body.rootKey); } catch { return { codes: ['body_invalid'] }; }
    const thumb = jwkThumbprint(jwk);
    const operatorId = operatorIdFor(thumb);
    return this.withLock(operatorId, async () => {
      if (await this.stores.operators.get(operatorId)) return { codes: ['operator_exists'], ref: operatorId };
      const started = await this.stores.keys.get(thumb);
      if (started && !ownPendingRoot(started, operatorId)) return { codes: ['key_in_use'] };
      if (started) return this._storeApplication({ body, jwk, thumb, operatorId, runId, simulated });
      if (admit && !(await admit())) return { codes: ['application_rate_limited'] };
      const release = this.pendingCap ? await this.pendingCap.reserve() : () => {};
      if (!release) return { codes: ['applications_full'] };
      try { return await this._storeApplication({ body, jwk, thumb, operatorId, runId, simulated }); } finally { release(); }
    });
  }

  async _storeApplication({ body, jwk, thumb, operatorId, runId, simulated }) {
    const nowMs = this.clock();
    const at = iso(nowMs);
    const { version, recommendation, codes, checkedAt } = runKyb(body, { data: this.kybData, nowMs });
    const keyRef = keyRefFor(thumb);
    const fields = {   // built before the first write; nested values field by field (the store only filters top-level fields)
      operatorId, status: 'pending', legalNameHash: this.hasher.hash('legal_name', normalizeLegalName(body.legalName)),
      country: body.country, registryHash: this.hasher.hash('registry', normalizeRegistryNumber(body.registryNumber)), domainHash: this.hasher.hash('domain', normalizeDomain(body.contactDomain)),
      kyb: { version, recommendation, codes, checkedAt }, rootKeyRef: keyRef, pendingApproval: null, history: [], createdAt: at, updatedAt: at
    };
    const root = await this.withLock(`key:${thumb}`, async () => {
      const existing = await this.stores.keys.get(thumb);
      // Its own pending root key without an operator row: an earlier attempt stopped half way. The row is kept as it is
      // (rewriting it could undo a revocation).
      if (existing) return ownPendingRoot(existing, operatorId) ? existing : null;
      return this.stores.keys.put({ keyId: thumb, keyRef, role: 'operator_root', operatorId, agentId: null, publicJwk: jwk, status: 'pending', validFrom: null, validTo: null, createdAt: at, updatedAt: at, runId, simulated });
    });
    if (!root) return { codes: ['key_in_use'] };
    const row = await this.stores.operators.put({ ...fields, runId: root.runId, simulated: root.simulated });   // both rows carry one run's tags
    this._event({ type: 'operator.applied', operatorId, status: 'pending', codes }, row);
    return { codes: ['operator_pending'], ref: operatorId };
  }

  async registerAgent({ operator, body }) {
    if (!exactKeys(body, ['agentRef', 'categories', 'purpose']) || (typeof body.agentRef !== 'string' || !CLIENT_REF_RE.test(body.agentRef)) || !AGENT_PURPOSES.includes(body.purpose)
      || !Array.isArray(body.categories) || body.categories.length < 1 || body.categories.length > CATEGORIES.length || !body.categories.every(c => CATEGORIES.includes(c))) return { codes: ['body_invalid'] };
    const agentId = agentIdFor(operator.operatorId, body.agentRef);
    return this.withLock(agentId, async () => {
      if (await this.stores.agents.get(agentId)) return { codes: ['agent_exists'], ref: agentId };
      const at = iso(this.clock());
      const row = await this.stores.agents.put({ agentId, operatorId: operator.operatorId, agentRef: body.agentRef, purpose: body.purpose, categories: [...new Set(body.categories)].sort(), status: 'active', createdAt: at, updatedAt: at, runId: operator.runId ?? null, simulated: operator.simulated === true });
      this._event({ type: 'agent.registered', operatorId: operator.operatorId, agentId, status: 'active', codes: [] }, row);
      return { codes: ['agent_registered'], ref: agentId };
    });
  }

  _validTo(v, nowMs) { return isIsoTs(v) && Date.parse(v) > nowMs && Date.parse(v) - nowMs <= KEY_LIMITS.maxValidityMs; }

  async registerKey({ operator, agentId, body }) {
    if (!exactKeys(body, ['publicKey', 'validTo'])) return { codes: ['body_invalid'] };
    const nowMs = this.clock();
    if (!this._validTo(body.validTo, nowMs)) return { codes: ['body_invalid'] };
    let jwk;
    try { jwk = normalizePublicJwk(body.publicKey); } catch { return { codes: ['body_invalid'] }; }
    const agent = isId(agentId, AGENT_ID_RE) ? await this.stores.agents.get(agentId) : null;
    if (!agent || agent.operatorId !== operator.operatorId) return { codes: ['agent_mismatch'] };
    const thumb = jwkThumbprint(jwk);
    return this.withLock(`key:${thumb}`, async () => {
      const existing = await this.stores.keys.get(thumb);
      if (existing) return existing.agentId === agentId ? { codes: ['key_exists'], ref: existing.keyRef } : { codes: ['key_in_use'] };
      const at = iso(nowMs);
      const keyRef = keyRefFor(thumb);
      const row = await this.stores.keys.put({ keyId: thumb, keyRef, role: 'agent', operatorId: operator.operatorId, agentId, publicJwk: jwk, status: 'active', validFrom: at, validTo: body.validTo, createdAt: at, updatedAt: at, runId: agent.runId ?? null, simulated: agent.simulated === true });
      this._event({ type: 'key.registered', operatorId: operator.operatorId, agentId, keyRef, status: 'active', codes: [] }, row);
      return { codes: ['key_registered'], ref: keyRef };
    });
  }

  async _keyByRef(keyRef) { return isId(keyRef, KEY_REF_RE) ? (await this.stores.keys.listWhere('keyRef', keyRef))[0] ?? null : null; }

  /** After a failed write the same request finishes the rotation: a retry must repeat the same new key and the same `validTo`
   *  (the new row may already hold it; any other value is answered `key_in_use`). */
  async rotateKey({ operator, keyRef, body }) {
    if (!exactKeys(body, ['newPublicKey', 'overlapSec', 'validTo']) || !Number.isInteger(body.overlapSec) || body.overlapSec < 0 || body.overlapSec > KEY_LIMITS.maxOverlapSec) return { codes: ['body_invalid'] };
    const nowMs = this.clock();
    if (!this._validTo(body.validTo, nowMs)) return { codes: ['body_invalid'] };
    let jwk;
    try { jwk = normalizePublicJwk(body.newPublicKey); } catch { return { codes: ['body_invalid'] }; }
    return this.withLock(`ref:${keyRef}`, async () => {
      const old = await this._keyByRef(keyRef);
      if (!old) return { codes: ['key_not_found'] };
      if (old.operatorId !== operator.operatorId) return { codes: ['operator_mismatch'] };
      if (old.role !== 'agent') return { codes: ['key_role_mismatch'] };
      if (old.status !== 'active') return { codes: [old.status === 'revoked' ? 'key_revoked' : 'key_rotated_out'] };
      const thumb = jwkThumbprint(jwk);
      const at = iso(nowMs);
      const newRef = keyRefFor(thumb);
      const row = await this.withLock(`key:${thumb}`, async () => {
        // The old key names its replacement before the new row exists, so a rotation that stopped half way is recognised and
        // finished by the same request; any other existing key is in use.
        const resumable = old.replacedBy === newRef;
        const existing = await this.stores.keys.get(thumb);
        if (existing) return resumable && existing.agentId === old.agentId && existing.status === 'active' && existing.validTo === body.validTo ? existing : null;
        if (!resumable) await this.stores.keys.update({ ...old, replacedBy: newRef, updatedAt: at });
        return this.stores.keys.put({ keyId: thumb, keyRef: newRef, role: 'agent', operatorId: old.operatorId, agentId: old.agentId, publicJwk: jwk, status: 'active', validFrom: at, validTo: body.validTo, createdAt: at, updatedAt: at, runId: old.runId ?? null, simulated: old.simulated === true });
      });
      if (!row) return { codes: ['key_in_use'] };
      await this.stores.keys.update({ ...old, status: 'rotated', rotatedAt: at, overlapUntil: iso(nowMs + body.overlapSec * 1000), replacedBy: newRef, updatedAt: at });
      this._event({ type: 'key.rotated', operatorId: old.operatorId, agentId: old.agentId, keyRef: newRef, status: 'active', codes: [] }, row);
      return { codes: ['key_rotated'], ref: newRef };
    });
  }

  async revokeKeyByOperator({ operator, keyRef, body }) {
    if (!exactKeys(body, ['reasonCode']) || !OPERATOR_REVOKE_REASONS.includes(body.reasonCode)) return { codes: ['body_invalid'] };
    return this.withLock(`ref:${keyRef}`, async () => {
      const key = await this._keyByRef(keyRef);
      if (!key) return { codes: ['key_not_found'] };
      if (key.operatorId !== operator.operatorId) return { codes: ['operator_mismatch'] };
      if (key.role !== 'agent') return { codes: ['key_role_mismatch'] };
      if (key.status === 'revoked') return { codes: ['key_revoked_now'], ref: keyRef };
      const at = iso(this.clock());
      const row = await this.stores.keys.update({ ...key, status: 'revoked', revokedAt: at, revokedBy: 'operator', revocationReason: body.reasonCode, updatedAt: at });
      this._event({ type: 'key.revoked', operatorId: key.operatorId, agentId: key.agentId, keyRef, status: 'revoked', codes: [body.reasonCode] }, row);
      return { codes: ['key_revoked_now'], ref: keyRef };
    });
  }

  // ---- reputation (plan K3 ruling R9) ------------------------------------------------------------------------------------

  /** Writes the operator's reputation summary and nothing else, under the operator's lock, so that an analyst decision made at the
   *  same time is kept. Status, history, pending approval and updatedAt stay as they are; it can change no standing. The stored
   *  row, or null when there is no such operator (none is created). */
  async recordReputation(operatorId, { state, score, reasons, version, computedAt }) {
    return this.withLock(operatorId, async () => {
      const op = isId(operatorId, OPERATOR_ID_RE) ? await this.stores.operators.get(operatorId) : null;
      return op ? this.stores.operators.update({ ...op, reputation: { state, score, reasons, version, computedAt } }) : null;
    });
  }

  // ---- analyst (admin token + per-reviewer token; one audit entry per call) ----------------------------------------------

  _reviewer(reviewer, reasonCode) {
    const id = reviewerIdOf(reviewer);
    if (!id) throw new KyaError('reviewer_required', 401);
    if (!ANALYST_REASONS.includes(reasonCode)) throw new KyaError('reason_invalid', 400);
    return id;
  }

  _audit(type, reviewerId, op, summary) {
    notifyAudit(this.getAudit(), { type, actor: reviewerId, subject: { kind: 'kya_operator', id: op.operatorId }, summary, refs: [op.operatorId] });
  }

  /** One transition under the operator's lock. `check(op)` may refuse the call and returns facts for the audit
   *  summary; `needsSecond(op, facts)` decides the two-person rule for this call. */
  async _transition({ operatorId, reasonCode, reviewer, action, from, to, needsSecond, auditType, eventType, check = null, onApply = null }) {
    const reviewerId = this._reviewer(reviewer, reasonCode);
    return this.withLock(operatorId, async () => {
      const op = isId(operatorId, OPERATOR_ID_RE) ? await this.stores.operators.get(operatorId) : null;
      if (!op) throw new KyaError('operator_not_found', 404);
      if (!from.includes(op.status)) throw new KyaError('transition_not_allowed', 409);
      const nowMs = this.clock();
      const at = iso(nowMs);
      const facts = check ? await check(op) : {};
      const second = needsSecond(op, facts);
      const pending = second ? openApproval(op, nowMs) : null;
      const history = (op.history || []).slice(-(KEY_LIMITS.historyMax - 1));
      if (second) {
        if (!pending) {
          await this.stores.operators.update({ ...op, pendingApproval: { action, reviewerId, reasonCode, at }, history: [...history, { action: `${action}_approval`, reviewerId, reasonCode, at }], updatedAt: at });
          this._audit(KYA_AUDIT_TYPES.approvalRecorded, reviewerId, op, { action, reasonCode, from: op.status, kybRecommendation: op.kyb?.recommendation ?? null, ...facts });
          return { status: op.status, pendingSecondReview: true };
        }
        if (pending.reviewerId === reviewerId) throw new KyaError('second_reviewer_required', 409);
      }
      const next = { ...op, status: to, pendingApproval: null, history: [...history, { action, reviewerId, reasonCode, at, ...(pending ? { firstReviewerId: pending.reviewerId } : {}) }], updatedAt: at };
      if (onApply) await onApply(op, nowMs);   // before the operator row: if either write fails, the same call can be repeated
      const row = await this.stores.operators.update(next);
      this._audit(auditType, reviewerId, op, { action, reasonCode, from: op.status, to, secondReviewer: Boolean(pending), kybRecommendation: op.kyb?.recommendation ?? null, ...facts });
      this._event({ type: eventType, operatorId, status: to, codes: [reasonCode] }, row);
      return { status: to, pendingSecondReview: false };
    });
  }

  /** Another operator that is suspended now and shares a company hash. A simulated suspension counts only within its own run. */
  async _priorSuspension(op) {
    const suspended = await this.stores.operators.listWhere('status', 'suspended');
    return suspended.some(o => o.operatorId !== op.operatorId && (o.simulated !== true || o.runId === op.runId)
      && COMPANY_HASHES.some(h => typeof op[h] === 'string' && o[h] === op[h]));
  }

  _assertRootUsable(root) {
    if (!root || root.status === 'revoked') throw new KyaError('root_key_revoked', 409);   // the operator could never sign
  }

  /** Under the key's own lock: a platform revocation at the same time is never overwritten. */
  _activateRootKey(op, nowMs, { required = false } = {}) {
    return this.withLock(`ref:${op.rootKeyRef}`, async () => {
      const root = await this._keyByRef(op.rootKeyRef);
      if (required) this._assertRootUsable(root);   // again under the lock: it may have been revoked since the check
      if (root && root.status === 'pending') await this.stores.keys.update({ ...root, status: 'active', validFrom: iso(nowMs), validTo: iso(nowMs + KEY_LIMITS.rootValidityMs), updatedAt: iso(nowMs) });
    });
  }

  activateOperator({ operatorId, reasonCode, reviewer }) {
    const check = async (op) => {
      this._assertRootUsable(await this._keyByRef(op.rootKeyRef));
      return { priorSuspension: await this._priorSuspension(op) };   // on every call: the suspension may be newer than the application
    };
    return this._transition({ operatorId, reasonCode, reviewer, action: 'activate', from: ['pending'], to: 'active', needsSecond: (op, facts) => op.kyb?.recommendation !== 'approve' || facts.priorSuspension, auditType: KYA_AUDIT_TYPES.activated, eventType: 'operator.activated', check, onApply: (op, nowMs) => this._activateRootKey(op, nowMs, { required: true }) });
  }
  restrictOperator({ operatorId, reasonCode, reviewer }) {
    return this._transition({ operatorId, reasonCode, reviewer, action: 'restrict', from: ['active'], to: 'restricted', needsSecond: () => false, auditType: KYA_AUDIT_TYPES.restricted, eventType: 'operator.restricted' });
  }
  suspendOperator({ operatorId, reasonCode, reviewer }) {
    return this._transition({ operatorId, reasonCode, reviewer, action: 'suspend', from: ['pending', 'active', 'restricted'], to: 'suspended', needsSecond: () => false, auditType: KYA_AUDIT_TYPES.suspended, eventType: 'operator.suspended' });
  }
  reinstateOperator({ operatorId, reasonCode, reviewer }) {
    return this._transition({ operatorId, reasonCode, reviewer, action: 'reinstate', from: ['restricted', 'suspended'], to: 'active', needsSecond: (op) => op.status === 'suspended', auditType: KYA_AUDIT_TYPES.reinstated, eventType: 'operator.reinstated', onApply: (op, nowMs) => this._activateRootKey(op, nowMs) });
  }

  async revokeKeyByPlatform({ keyRef, reasonCode, reviewer }) {
    const reviewerId = this._reviewer(reviewer, reasonCode);
    return this.withLock(`ref:${keyRef}`, async () => {
      const key = await this._keyByRef(keyRef);
      if (!key) throw new KyaError('key_not_found', 404);
      if (key.status === 'revoked') throw new KyaError('key_already_revoked', 409);
      const at = iso(this.clock());
      const row = await this.stores.keys.update({ ...key, status: 'revoked', revokedAt: at, revokedBy: 'platform', revokedByReviewer: reviewerId, revocationReason: reasonCode, updatedAt: at });
      notifyAudit(this.getAudit(), { type: KYA_AUDIT_TYPES.keyRevoked, actor: reviewerId, subject: { kind: 'kya_key', id: keyRef }, summary: { reasonCode, role: key.role, from: key.status }, refs: [keyRef, key.operatorId, ...(key.agentId ? [key.agentId] : [])] });
      this._event({ type: 'key.revoked', operatorId: key.operatorId, agentId: key.agentId, keyRef, status: 'revoked', codes: [reasonCode] }, row);
      return { status: 'revoked' };
    });
  }
}
