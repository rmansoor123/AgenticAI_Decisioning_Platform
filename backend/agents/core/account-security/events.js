// backend/agents/core/account-security/events.js
/** auth_events store. Indexed db_ops.query lookups (expression indexes on account/ip/deviceId/type + ts, runId, ts); every
 *  result is re-filtered in JS because the in-memory fallback ignores WHERE (scan-store pattern). ts is ISO-8601 UTC, so
 *  text comparison orders correctly. Queries return newest first, so a limit keeps the newest rows (F7). */
import { assertField, rowData, byTsThenId, lastAscending } from './fields.js';

const TABLE = 'auth_events';
const PK = 'event_id';
const cmp = byTsThenId('eventId');

export class EventStore {
  constructor({ getDb, accountField = 'accountId' }) {
    this.getDb = getDb;
    this.accountField = assertField(accountField);
    this.keys = { account: this.accountField, ip: 'ip', device: 'deviceId' };
  }

  _key(by) {
    const field = this.keys[by];
    if (!field) throw new Error(`unknown key kind: ${by}`);
    return field;
  }

  async get(eventId) { return eventId ? rowData(await this.getDb().getById(TABLE, PK, eventId)) : null; }

  async insert(event) {
    await this.getDb().insert(TABLE, PK, event.eventId, event);
    return event;
  }

  async count({ by, key, type, sinceIso, untilIso, cap = 1000 }) {
    const field = this._key(by);
    const rows = await this.getDb().query(TABLE, `data->>'${field}' = ? AND data->>'type' = ? AND data->>'ts' >= ? AND data->>'ts' < ?`, [key, type, sinceIso, untilIso], cap);
    return rows.map(rowData).filter(e => e && String(e[field]) === String(key) && e.type === type && e.ts >= sinceIso && e.ts < untilIso).length;
  }

  async list({ by, key, type = null, sinceIso = null, untilIso = null, limit = 200, order = 'asc' }) {
    const field = this._key(by);
    const where = [`data->>'${field}' = ?`];
    const params = [key];
    if (type) { where.push("data->>'type' = ?"); params.push(type); }
    if (sinceIso) { where.push("data->>'ts' >= ?"); params.push(sinceIso); }
    if (untilIso) { where.push("data->>'ts' < ?"); params.push(untilIso); }
    const rows = (await this.getDb().query(TABLE, where.join(' AND '), params, Math.max(limit, 1) * 2)).map(rowData)
      .filter(e => e && String(e[field]) === String(key) && (!type || e.type === type) && (!sinceIso || e.ts >= sinceIso) && (!untilIso || e.ts < untilIso));
    const last = lastAscending(rows, limit, cmp);
    return order === 'desc' ? last.reverse() : last;
  }

  async listWindow({ sinceIso, untilIso = null, limit = 20000 }) {
    const where = ["data->>'ts' >= ?"];
    const params = [sinceIso];
    if (untilIso) { where.push("data->>'ts' < ?"); params.push(untilIso); }
    const rows = await this.getDb().query(TABLE, where.join(' AND '), params, limit + 1);
    const events = rows.map(rowData).filter(e => e && e.ts >= sinceIso && (!untilIso || e.ts < untilIso));
    return { events: lastAscending(events, limit, cmp), truncated: events.length > limit };
  }

  async listByRun(runId, limit = 1000) {
    // never silently truncate (cleanup relies on it): re-read with a doubled limit until the db returns fewer rows than asked
    let fetch = limit;
    for (;;) {
      const rows = await this.getDb().query(TABLE, "data->>'runId' = ?", [runId], fetch);
      if (rows.length < fetch) return rows.map(rowData).filter(e => e && e.runId === runId);
      fetch *= 2;
    }
  }
}
