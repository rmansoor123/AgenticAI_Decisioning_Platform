// backend/services/ato/notifications/store.js — seller_notifications (migration 024): every message and its delivery
// status. Rows hold the recipient (synthetic @example.test), kind, subject, status and ids; never the body. Every limited
// query bounds createdAt in its WHERE clause (db_ops.query orders by insertion) or reads exhaustively.
import { createHash } from 'crypto';
import { rowData, queryAllByRun, queryAllWhere } from '../../../agents/core/account-security/fields.js';

const TABLE = 'seller_notifications';
const PK = 'notification_id';
export const NOTIFICATION_STATUSES = Object.freeze(['QUEUED', 'SENT', 'FAILED', 'REJECTED', 'DROPPED']);
export const notificationIdFor = (kind, sourceRef, recipient) => `NTF-${createHash('sha256').update(`${kind}:${sourceRef}:${String(recipient ?? '').trim().toLowerCase()}`).digest('hex').slice(0, 20)}`;
const byCreatedDesc = (a, b) => String(b.createdAt).localeCompare(String(a.createdAt)) || String(b.notificationId).localeCompare(String(a.notificationId));

export class NotificationStore {
  constructor({ getDb }) { this.getDb = getDb; }

  async get(id) { return id ? rowData(await this.getDb().getById(TABLE, PK, id)) : null; }

  async save(row) {
    await this.getDb().insert(TABLE, PK, row.notificationId, row);
    return row;
  }

  async listBySeller(sellerId, { sinceIso, limit = 100 } = {}) {
    const rows = (await this.getDb().query(TABLE, "data->>'sellerId' = ? AND data->>'createdAt' >= ?", [sellerId, sinceIso], limit * 2)).map(rowData)
      .filter(r => r && r.sellerId === sellerId && String(r.createdAt) >= sinceIso);
    return rows.sort(byCreatedDesc).slice(0, limit);
  }

  async listByCase(caseId, limit = 200) {
    const rows = await queryAllWhere(this.getDb(), TABLE, "data->>'caseId' = ?", [caseId], (r) => r.caseId === caseId, limit);
    return rows.sort(byCreatedDesc).slice(0, limit);
  }

  async listSince(sinceIso, limit = 500) {
    const rows = (await this.getDb().query(TABLE, "data->>'createdAt' >= ?", [sinceIso], limit + 1)).map(rowData).filter(r => r && String(r.createdAt) >= sinceIso);
    return rows.sort(byCreatedDesc).slice(0, limit);
  }

  listByRun(runId, limit = 1000) { return queryAllByRun(this.getDb(), TABLE, runId, limit); }
}
