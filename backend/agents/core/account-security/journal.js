// backend/agents/core/account-security/journal.js
/**
 * Account change journal (ATO spec §4): append-only. This class has no update or delete path; the database adds a
 * trigger that rejects UPDATE (including an upsert on a duplicate id) and TRUNCATE, and DELETE of non-simulated rows.
 * Rollbacks (ATO-3) append a compensating entry (`compensates`). Bank values are { token, last4 }; APIs mask them.
 * Queries return newest first, so a limit keeps the newest rows (F7).
 */
import { assertField, isIsoTs, rowData, byTsThenId, lastAscending, queryAllWhere, SCAN_CAP } from './fields.js';

const TABLE = 'account_change_journal';
const PK = 'entry_id';
const ID_RE = /^[A-Za-z0-9:_.-]{1,160}$/;
const cmp = byTsThenId('entryId');
export const JOURNAL_FIELDS = Object.freeze(['email', 'phone', 'mfa', 'bank']);

const invalid = (why) => Object.assign(new Error(`invalid journal entry: ${why}`), { code: 'invalid_journal_entry' });
const bankOk = (v) => v === null || (v && typeof v === 'object' && /^[A-Za-z0-9_]{8,64}$/.test(String(v.token)) && /^\d{4}$/.test(String(v.last4)));

async function read(db, f, accountId, { field = null, sinceIso = null, untilIso = null, fetchLimit }) {
  const where = [`data->>'${f}' = ?`];
  const params = [accountId];
  if (field) { where.push("data->>'field' = ?"); params.push(field); }
  if (sinceIso) { where.push("data->>'ts' >= ?"); params.push(sinceIso); }
  if (untilIso) { where.push("data->>'ts' < ?"); params.push(untilIso); }
  const rows = await db.query(TABLE, where.join(' AND '), params, fetchLimit);
  return rows.map(rowData)
    .filter(e => e && String(e[f]) === String(accountId) && (!field || e.field === field) && (!sinceIso || e.ts >= sinceIso) && (!untilIso || e.ts < untilIso));
}

export class ChangeJournal {
  constructor({ getDb, accountField = 'accountId', actors = ['owner', 'analyst', 'system'] }) {
    this.getDb = getDb;
    this.accountField = assertField(accountField);
    this.actors = Object.freeze([...actors]);
  }

  async append(entry) {
    const f = this.accountField;
    if (!entry || !ID_RE.test(String(entry.entryId))) throw invalid('entryId');
    if (!ID_RE.test(String(entry[f] ?? ''))) throw invalid(f);
    if (!JOURNAL_FIELDS.includes(entry.field)) throw invalid('field');
    if (!this.actors.includes(entry.actor)) throw invalid('actor');
    if (!isIsoTs(entry.ts)) throw invalid('ts');
    if (entry.field === 'bank' && !(bankOk(entry.before ?? null) && bankOk(entry.after ?? null))) throw invalid('bank value');
    if (entry.compensates != null && !ID_RE.test(String(entry.compensates))) throw invalid('compensates');
    if (await this.getDb().getById(TABLE, PK, entry.entryId)) throw Object.assign(new Error(`journal entry ${entry.entryId} exists`), { code: 'journal_entry_exists' });
    const row = { ...entry, compensates: entry.compensates ?? null };
    try {
      await this.getDb().insert(TABLE, PK, row.entryId, row);
    } catch (err) {
      // a concurrent append of the same id (unique conflict) or the DB append-only trigger: same error as the pre-check
      if (err?.code === 'P0001' || err?.code === '23505') throw Object.assign(new Error(`journal entry ${entry.entryId} exists`), { code: 'journal_entry_exists' });
      throw err;
    }
    return row;
  }

  async list(accountId, { sinceIso = null, untilIso = null, limit = 200 } = {}) {
    const rows = await read(this.getDb(), this.accountField, accountId, { sinceIso, untilIso, fetchLimit: Math.max(limit, 1) * 2 });
    return lastAscending(rows, limit, cmp);
  }

  /** Every entry in [sinceIso, untilIso) ascending: exhaustive (paged to the end, never truncated). Rollback candidates rely on it. */
  async listAll(accountId, { sinceIso, untilIso = null }) {
    if (!isIsoTs(sinceIso) || (untilIso !== null && !isIsoTs(untilIso))) throw invalid('listAll');
    const f = this.accountField;
    const where = [`data->>'${f}' = ?`, "data->>'ts' >= ?"];
    const params = [accountId, sinceIso];
    if (untilIso) { where.push("data->>'ts' < ?"); params.push(untilIso); }
    const rows = await queryAllWhere(this.getDb(), TABLE, where.join(' AND '), params,
      (e) => String(e[f]) === String(accountId) && e.ts >= sinceIso && (!untilIso || e.ts < untilIso));
    return rows.sort(cmp);
  }

  /** The earliest entry of one field in [sinceIso, untilIso): every matching row is read (exhaustive, field filtered in the
   *  WHERE clause), so entries of other fields can never push it out. null when there is none. */
  async earliest(accountId, field, sinceIso, untilIso) {
    if (!JOURNAL_FIELDS.includes(field) || !isIsoTs(sinceIso) || !isIsoTs(untilIso)) throw invalid('earliest');
    const f = this.accountField;
    const rows = await queryAllWhere(this.getDb(), TABLE, `data->>'${f}' = ? AND data->>'field' = ? AND data->>'ts' >= ? AND data->>'ts' < ?`, [accountId, field, sinceIso, untilIso],
      (e) => String(e[f]) === String(accountId) && e.field === field && e.ts >= sinceIso && e.ts < untilIso);
    return rows.sort(cmp)[0] || null;
  }

  async latest(accountId, field, beforeIso) {
    const rows = await read(this.getDb(), this.accountField, accountId, { field, untilIso: beforeIso, fetchLimit: SCAN_CAP });
    return lastAscending(rows, 1, cmp)[0] || null;
  }

  async count(accountId, sinceIso, untilIso) {
    return (await read(this.getDb(), this.accountField, accountId, { sinceIso, untilIso, fetchLimit: SCAN_CAP })).length;
  }
}
