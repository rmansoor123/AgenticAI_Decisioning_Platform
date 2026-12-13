// backend/services/ato/action-store.js — ato_actions reads for the API (every limited query bounds ts in its WHERE clause).
import { rowData, queryAllByRun } from '../../agents/core/account-security/fields.js';

const TABLE = 'ato_actions';
const byTsDesc = (a, b) => String(b.ts).localeCompare(String(a.ts)) || String(b.actionId).localeCompare(String(a.actionId));

export class ActionStore {
  constructor({ getDb }) { this.getDb = getDb; }

  /** Actions with ts >= sinceIso, newest first, at most `limit` (truncated when more exist). */
  async listSince(sinceIso, limit = 20000) {
    const rows = (await this.getDb().query(TABLE, "data->>'ts' >= ?", [sinceIso], limit + 1)).map(rowData).filter(a => a && a.ts >= sinceIso);
    return { actions: rows.sort(byTsDesc).slice(0, limit), truncated: rows.length > limit };
  }

  async listBySeller(sellerId, sinceIso, limit = 200) {
    const rows = (await this.getDb().query(TABLE, "data->>'sellerId' = ? AND data->>'ts' >= ?", [sellerId, sinceIso], limit * 2)).map(rowData)
      .filter(a => a && a.sellerId === sellerId && a.ts >= sinceIso);
    return rows.sort(byTsDesc).slice(0, limit);
  }

  listByRun(runId, limit = 1000) { return queryAllByRun(this.getDb(), TABLE, runId, limit); }
}
