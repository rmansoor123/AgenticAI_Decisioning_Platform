// backend/services/ato/identity-store.js — seller_identities (synthetic contact data, MFA, bank token; ATO spec §4).
import { rowData, queryAllByRun } from '../../agents/core/account-security/fields.js';

const TABLE = 'seller_identities';
const PK = 'seller_id';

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

  setPasswordChangedAt(sellerId, ts) { return this._update(sellerId, (cur) => ({ ...cur, passwordChangedAt: ts }), ts); }

  /** Every identity of the run (exhaustive; cleanup relies on it). */
  listByRun(runId, limit = 1000) { return queryAllByRun(this.getDb(), TABLE, runId, limit); }
}
