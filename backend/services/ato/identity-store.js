// backend/services/ato/identity-store.js — seller_identities (synthetic contact data, MFA, bank token; ATO spec §4).
import { rowData, queryAllByRun } from '../../agents/core/account-security/fields.js';

const TABLE = 'seller_identities';
const PK = 'seller_id';

export const IDENTITY_STATES = Object.freeze(['ACTIVE', 'STEP_UP_PENDING', 'LOCKED', 'RECOVERING']);
/** The journal value of one identity field (F5: ingestion and recovery both use it). */
export function identityFieldValue(field, identity) {
  if (field === 'email') return identity.email ?? null;
  if (field === 'phone') return identity.phone ?? null;
  if (field === 'bank') return identity.bank ?? null;
  return { enabled: Boolean(identity.mfa?.enabled), method: identity.mfa?.method ?? null };
}
const badIdentity = (why) => Object.assign(new Error(`invalid identity change: ${why}`), { code: 'invalid_identity_change' });

export class IdentityStore {
  constructor({ getDb }) { this.getDb = getDb; }

  async get(sellerId) { return sellerId ? rowData(await this.getDb().getById(TABLE, PK, sellerId)) : null; }

  async provision(identity) {
    if (await this.get(identity.sellerId)) throw Object.assign(new Error(`identity ${identity.sellerId} exists`), { code: 'identity_exists' });
    await this.getDb().insert(TABLE, PK, identity.sellerId, identity);
    return identity;
  }

  async _update(sellerId, mutate, ts) {
    const cur = await this.get(sellerId);
    if (!cur) throw Object.assign(new Error('unknown identity'), { code: 'unknown_identity' });
    const next = { ...mutate(cur), updatedAt: ts };
    await this.getDb().update(TABLE, PK, sellerId, next);
    return next;
  }

  applyChange(sellerId, field, after, ts) {
    return this._update(sellerId, (cur) => {
      if (field === 'email') return { ...cur, email: after };
      if (field === 'phone') return { ...cur, phone: after };
      if (field === 'bank') return { ...cur, bank: { token: after.token, last4: after.last4 } };
      if (field === 'mfa') return { ...cur, mfa: { enabled: true, method: after.method, enrolledAt: ts } };
      throw new Error(`unknown identity field: ${field}`);
    }, ts);
  }

  /** Recovery (plan ATO-3): state, lock reason, optional watchUntil and the recovery case reference. */
  setRecoveryState(sellerId, { state, lockReason = null, watchUntil, recoveryCaseId = null }, ts) {
    if (!IDENTITY_STATES.includes(state)) throw badIdentity('state');
    return this._update(sellerId, (cur) => ({ ...cur, state, lockReason, recoveryCaseId, ...(watchUntil !== undefined ? { watchUntil } : {}) }), ts);
  }

  /** Recovery reset: a new password is required and MFA must be re-enrolled. */
  resetCredentials(sellerId, ts, caseId) {
    return this._update(sellerId, (cur) => ({ ...cur, passwordChangedAt: ts, passwordResetRequired: true, mfa: { enabled: false, method: null, enrolledAt: null, resetAt: ts }, credentialsResetBy: caseId }), ts);
  }

  /** Recovery rollback: sets one field back to an exact earlier value (the compensated entry's `before`). */
  restoreField(sellerId, field, value, ts) {
    return this._update(sellerId, (cur) => {
      if (field === 'email') return { ...cur, email: value ?? null };
      if (field === 'phone') return { ...cur, phone: value ?? null };
      if (field === 'bank') return { ...cur, bank: value ? { token: value.token, last4: value.last4 } : null };
      if (field === 'mfa') return { ...cur, mfa: { enabled: Boolean(value?.enabled), method: value?.method ?? null, enrolledAt: value?.enabled ? ts : null } };
      throw badIdentity('field');
    }, ts);
  }

  setPasswordChangedAt(sellerId, ts) { return this._update(sellerId, (cur) => ({ ...cur, passwordChangedAt: ts }), ts); }

  /** Every identity of the run (exhaustive; cleanup relies on it). */
  listByRun(runId, limit = 1000) { return queryAllByRun(this.getDb(), TABLE, runId, limit); }
}
