// backend/agents/core/account-security/sessions.js — auth_sessions store (indexed on account + createdAt, runId).
import { assertField, rowData, queryAllWhere } from './fields.js';

const TABLE = 'auth_sessions';
const PK = 'session_id';

export class SessionStore {
  constructor({ getDb, accountField = 'accountId' }) {
    this.getDb = getDb;
    this.accountField = assertField(accountField);
  }

  async get(sessionId) { return sessionId ? rowData(await this.getDb().getById(TABLE, PK, sessionId)) : null; }

  async save(session) {
    await this.getDb().insert(TABLE, PK, session.sessionId, session);
    return session;
  }

  /** Latest session of the account created before `beforeIso`. `sinceIso` (optional) bounds createdAt from below in the WHERE clause. */
  async previous(accountId, beforeIso, excludeSessionId = null, sinceIso = null) {
    const f = this.accountField;
    const where = [`data->>'${f}' = ?`, "data->>'createdAt' < ?"];
    const params = [accountId, beforeIso];
    if (sinceIso) { where.push("data->>'createdAt' >= ?"); params.push(sinceIso); }
    const rows = await this.getDb().query(TABLE, where.join(' AND '), params, 50);
    return rows.map(rowData)
      .filter(s => s && String(s[f]) === String(accountId) && s.createdAt < beforeIso && (!sinceIso || s.createdAt >= sinceIso) && s.sessionId !== excludeSessionId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0] || null;
  }

  /** Every session of the account (exhaustive). */
  listAll(accountId) {
    const f = this.accountField;
    return queryAllWhere(this.getDb(), TABLE, `data->>'${f}' = ?`, [accountId], (s) => String(s[f]) === String(accountId));
  }

  /** Every ACTIVE session of the account (exhaustive: queryAllWhere re-reads until nothing is truncated). */
  listActive(accountId) {
    const f = this.accountField;
    return queryAllWhere(this.getDb(), TABLE, `data->>'${f}' = ?`, [accountId], (s) => String(s[f]) === String(accountId) && s.status === 'ACTIVE');
  }

  async listByAccount(accountId, limit = 200) {
    const f = this.accountField;
    const rows = await this.getDb().query(TABLE, `data->>'${f}' = ?`, [accountId], limit);
    return rows.map(rowData).filter(s => s && String(s[f]) === String(accountId))
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))).slice(0, limit);
  }
}
