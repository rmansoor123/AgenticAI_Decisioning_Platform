// backend/services/payments/disputes/stores.js — pay_disputes, pay_dispute_evidence, pay_losses (plan P3 Task 5). Every
// limited read bounds its window or state in the WHERE clause (db_ops.query orders by insertion time) and is re-filtered in
// JS; per-subject reads are exhaustive (queryAllWhere never truncates). update() is update-only: a row a cleanup deleted
// stays deleted (P2 final fix M3 pattern).
import { rowData, queryAllByRun, queryAllWhere } from '../../../agents/core/account-security/fields.js';
import { DISPUTE_TABLES } from '../tables.js';

const PK = DISPUTE_TABLES;
const updateOnly = async (store, table, idField, row) => {
  if (!(await store.get(row[idField]))) return 'missing';
  await store.getDb().update(table, PK[table], row[idField], row);
  return 'updated';
};
const desc = (field, id) => (a, b) => String(b[field]).localeCompare(String(a[field])) || String(a[id]).localeCompare(String(b[id]));
const placeholders = (n) => Array.from({ length: n }, () => '?').join(', ');

export class DisputeStore {
  constructor({ getDb }) { this.getDb = getDb; }
  async get(id) { return id ? rowData(await this.getDb().getById('pay_disputes', PK.pay_disputes, id)) : null; }
  async put(row) { await this.getDb().insert('pay_disputes', PK.pay_disputes, row.disputeId, row); return row; }
  update(row) { return updateOnly(this, 'pay_disputes', 'disputeId', row); }
  async listByStates(states, { limit }) {
    const rows = (await this.getDb().query('pay_disputes', `data->>'state' IN (${placeholders(states.length)})`, [...states], limit + 1)).map(rowData).filter(r => r && states.includes(r.state));
    return { rows: rows.slice(0, limit), truncated: rows.length > limit };
  }
  async listPendingFollowUps({ limit }) {
    const rows = (await this.getDb().query('pay_disputes', "data->>'followUpsDone' = ?", ['false'], limit + 1)).map(rowData).filter(r => r && r.followUpsDone === false);
    return { rows: rows.slice(0, limit), truncated: rows.length > limit };
  }
  /** Every dispute in one of `states`, exhaustively (plan P3 amendment A5: the deadline sweep never reads a newest-first
   *  window, so the oldest open dispute is never starved). */
  listAllByStates(states) {
    return queryAllWhere(this.getDb(), 'pay_disputes', `data->>'state' IN (${placeholders(states.length)})`, [...states], r => states.includes(r.state), 1000);
  }
  /** Every dispute whose follow-ups are not done, exhaustively (A5). */
  listAllPendingFollowUps() {
    return queryAllWhere(this.getDb(), 'pay_disputes', "data->>'followUpsDone' = ?", ['false'], r => r.followUpsDone === false, 1000);
  }
  /** Every dispute on a purchase made by an agent, exhaustively. */
  listAgentPurchases() { return queryAllWhere(this.getDb(), 'pay_disputes', "data->>'agentPurchase' = ?", ['true'], r => r.agentPurchase === true, 1000); }
  listByCheckout(checkoutId) { return queryAllWhere(this.getDb(), 'pay_disputes', "data->>'checkoutId' = ?", [checkoutId], r => r.checkoutId === checkoutId, 50); }
  async listByCheckouts(ids) {
    const out = [];
    for (let i = 0; i < ids.length; i += 50) {
      const chunk = ids.slice(i, i + 50);
      out.push(...await queryAllWhere(this.getDb(), 'pay_disputes', `data->>'checkoutId' IN (${placeholders(chunk.length)})`, chunk, r => chunk.includes(r.checkoutId), 100));
    }
    return out;
  }
  async listWindow({ sinceIso, state = null, limit }) {
    const where = ["data->>'openedAt' >= ?"];
    const params = [sinceIso];
    if (state) { where.push("data->>'state' = ?"); params.push(state); }
    const rows = (await this.getDb().query('pay_disputes', where.join(' AND '), params, limit + 1)).map(rowData)
      .filter(r => r && typeof r.openedAt === 'string' && r.openedAt >= sinceIso && (!state || r.state === state)).sort(desc('openedAt', 'disputeId'));
    return { disputes: rows.slice(0, limit), truncated: rows.length > limit };
  }
  listByRun(runId) { return queryAllByRun(this.getDb(), 'pay_disputes', runId); }
}

export class EvidenceStore {
  constructor({ getDb }) { this.getDb = getDb; }
  async get(id) { return id ? rowData(await this.getDb().getById('pay_dispute_evidence', PK.pay_dispute_evidence, id)) : null; }
  async put(row) { await this.getDb().insert('pay_dispute_evidence', PK.pay_dispute_evidence, row.evidenceId, row); return row; }
  update(row) { return updateOnly(this, 'pay_dispute_evidence', 'evidenceId', row); }
  listByRun(runId) { return queryAllByRun(this.getDb(), 'pay_dispute_evidence', runId); }
}

export class LossStore {
  constructor({ getDb }) { this.getDb = getDb; }
  async get(id) { return id ? rowData(await this.getDb().getById('pay_losses', PK.pay_losses, id)) : null; }
  async put(row) { await this.getDb().insert('pay_losses', PK.pay_losses, row.lossId, row); return row; }
  update(row) { return updateOnly(this, 'pay_losses', 'lossId', row); }
  listByCheckout(checkoutId) { return queryAllWhere(this.getDb(), 'pay_losses', "data->>'checkoutId' = ?", [checkoutId], r => r.checkoutId === checkoutId, 50); }
  listBySource(source) { return queryAllWhere(this.getDb(), 'pay_losses', "data->>'source' = ?", [source], r => r.source === source, 500); }
  async listWindow({ sinceIso, source = null, limit }) {
    const where = ["data->>'ts' >= ?"];
    const params = [sinceIso];
    if (source) { where.push("data->>'source' = ?"); params.push(source); }
    const rows = (await this.getDb().query('pay_losses', where.join(' AND '), params, limit + 1)).map(rowData)
      .filter(r => r && typeof r.ts === 'string' && r.ts >= sinceIso && (!source || r.source === source)).sort(desc('ts', 'lossId'));
    return { losses: rows.slice(0, limit), truncated: rows.length > limit };
  }
  listByRun(runId) { return queryAllByRun(this.getDb(), 'pay_losses', runId); }
}
