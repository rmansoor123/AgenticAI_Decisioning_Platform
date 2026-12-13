// backend/agents/core/account-security/devices.js
/** auth_devices store. A device id is sha256(accountId + ':' + fingerprint); the raw fingerprint is never stored
 *  (it is untrusted, attacker-controlled input; the agent keeps it quarantined). */
import { createHash } from 'crypto';
import { assertField, rowData, SCAN_CAP, queryAllWhere } from './fields.js';

const TABLE = 'auth_devices';
const PK = 'device_id';

export const deviceIdFor = (accountId, fingerprint) => createHash('sha256').update(`${accountId}:${fingerprint}`).digest('hex');

export class DeviceStore {
  constructor({ getDb, accountField = 'accountId' }) {
    this.getDb = getDb;
    this.accountField = assertField(accountField);
  }

  static trustOf(device) {
    const n = Number(device?.loginCount) || 0;
    return n >= 3 ? 'trusted' : n >= 1 ? 'known' : 'new';
  }

  async get(deviceId) { return deviceId ? rowData(await this.getDb().getById(TABLE, PK, deviceId)) : null; }

  async save(device) {
    await this.getDb().insert(TABLE, PK, device.deviceId, device);
    return device;
  }

  /** Every device of the account (exhaustive). */
  listAll(accountId) {
    const f = this.accountField;
    return queryAllWhere(this.getDb(), TABLE, `data->>'${f}' = ?`, [accountId], (d) => String(d[f]) === String(accountId));
  }

  async listByAccount(accountId, limit = 100) {
    const f = this.accountField;
    const rows = await this.getDb().query(TABLE, `data->>'${f}' = ?`, [accountId], SCAN_CAP);   // ordered by created_at (first seen) in the db: rank by lastSeen only after the scan
    return rows.map(rowData).filter(d => d && String(d[f]) === String(accountId))
      .sort((a, b) => String(b.lastSeen).localeCompare(String(a.lastSeen))).slice(0, limit);
  }
}
