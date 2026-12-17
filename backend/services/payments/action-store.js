// backend/services/payments/action-store.js — pay_actions and pay_holds (plan P2 rulings 6, 8, 20). Ids are digit-free
// hashes (no PAN-shaped run). Every limited read bounds a time field in its WHERE clause (db_ops.query orders by insertion,
// database-pg.js:110-119) and is re-filtered in JS. Hold targets are the stored keyed hash or BIN; never returned by a route.
import { createHash } from 'crypto';
import { rowData, queryAllWhere, queryAllByRun } from '../../agents/core/account-security/fields.js';
import { toLetters } from '../../agents/core/payment-risk/hashing.js';
import { expiresAtOf, canonicalInstant } from '../../agents/core/payment-risk/actions.js';
import { PREVENTION_TABLES } from './tables.js';

const ACTIONS = 'pay_actions';
const HOLDS = 'pay_holds';
const letters = (s, n) => toLetters(createHash('sha256').update(s).digest('hex')).slice(0, n);
export const actionIdFor = (policyId, checkoutId) => `PAC-${letters(`${policyId}:${checkoutId}`, 20)}`;
export const holdIdFor = (kind, targetRef, actionId) => `PHD-${letters(`${kind}:${targetRef}:${actionId}`, 20)}`;
/** Holds read per target and lookup (ruling 8: at most one active hold per class and target, so 20 is ample). */
export const HOLD_SCAN = 20;
const newestFirst = (field, idField) => (a, b) => String(b[field]).localeCompare(String(a[field])) || String(a[idField]).localeCompare(String(b[idField]));

const inScope = (h, scope) => {
  if (!scope) return true;
  return scope.simulated === true ? h.simulated === true && h.runId === (scope.runId ?? null) : h.simulated !== true;
};
const instant = (iso) => { const c = canonicalInstant(iso); return c === null ? NaN : Date.parse(c); };

async function windowRead(db, table, field, idField, sinceIso, limit) {
  const rows = (await db.query(table, `data->>'${field}' >= ?`, [sinceIso], limit + 1)).map(rowData)
    .filter(r => r && typeof r[field] === 'string' && r[field] >= sinceIso).sort(newestFirst(field, idField));
  return { rows: rows.slice(0, limit), truncated: rows.length > limit };
}

export class ActionStore {
  constructor({ getDb }) { this.getDb = getDb; }
  async get(actionId) { return actionId ? rowData(await this.getDb().getById(ACTIONS, PREVENTION_TABLES.pay_actions, actionId)) : null; }
  /** A new row (db_ops.insert is an upsert; the executor checks get() first and serialises decisions). */
  async put(row) { await this.getDb().insert(ACTIONS, PREVENTION_TABLES.pay_actions, row.actionId, row); return row; }
  /** An existing row only (SQL UPDATE, never an insert): the liability settle. */
  async replace(row) { await this.getDb().update(ACTIONS, PREVENTION_TABLES.pay_actions, row.actionId, row); return row; }
  listByCheckout(checkoutId) { return queryAllWhere(this.getDb(), ACTIONS, "data->>'checkoutId' = ?", [checkoutId], (r) => r.checkoutId === checkoutId, 16); }
  async listWindow({ sinceIso, limit }) { const { rows, truncated } = await windowRead(this.getDb(), ACTIONS, 'ts', 'actionId', sinceIso, limit); return { actions: rows, truncated }; }
  listByRun(runId) { return queryAllByRun(this.getDb(), ACTIONS, runId); }
}

export class HoldStore {
  constructor({ getDb }) { this.getDb = getDb; }
  async get(holdId) { return holdId ? rowData(await this.getDb().getById(HOLDS, PREVENTION_TABLES.pay_holds, holdId)) : null; }
  /** Active holds of one target and class at event time ts (heldAt <= ts < expiresAt, compared as instants). With a scope
   *  (controller ruling M4): a simulated checkout sees only holds of its own run; a live one sees only live holds. The scope,
   *  kind and class are part of the WHERE clause (re-review N2), so other runs' holds on a shared BIN never fill the limit. */
  async activeFor({ kind, targetRef, ts, outcome, scope }) {
    const at = canonicalInstant(ts);
    if (!targetRef || at === null) return [];
    const ref = String(targetRef);
    const t = Date.parse(at);
    let where = "data->>'targetRef' = ? AND data->>'expiresAt' >= ?";
    const params = [ref, at];
    if (scope) {
      where += " AND data->>'kind' = ? AND data->>'outcome' = ? AND data->>'simulated' = ?";
      params.push(String(kind), String(outcome), scope.simulated === true ? 'true' : 'false');
      if (scope.simulated === true && scope.runId != null) { where += " AND data->>'runId' = ?"; params.push(String(scope.runId)); }
    }
    const rows = (await this.getDb().query(HOLDS, where, params, HOLD_SCAN + 1)).map(rowData);
    return rows.filter(h => h && h.kind === kind && h.outcome === outcome && h.targetRef === ref && inScope(h, scope) && instant(h.heldAt) <= t && t < instant(h.expiresAt));
  }
  /** Places a hold once per (kind, target, action). A non-canonical heldAt or a ttl outside 1..7 days places nothing
   *  ({ hold: null, invalid: true }): no hold rather than a mis-boxed one. beforeWrite (optional) runs right before the insert
   *  and may throw to refuse it (the executor's abort guard). */
  async place({ kind, targetRef, outcome, ttlMinutes, smallAmountOnly, heldAt, actionId, policyId, checkoutId, actionsVersion, runId, simulated }, { beforeWrite } = {}) {
    const at = canonicalInstant(heldAt);
    const expiresAt = at === null ? null : expiresAtOf(at, ttlMinutes);
    if (expiresAt === null || !targetRef) return { hold: null, created: false, invalid: true };
    const holdId = holdIdFor(kind, targetRef, actionId);
    const existing = await this.get(holdId);
    if (existing) return { hold: existing, created: false };
    const hold = { holdId, kind, targetRef: String(targetRef), outcome, ttlMinutes, smallAmountOnly: smallAmountOnly === true, heldAt: at, expiresAt, actionId, policyId, checkoutId, actionsVersion, runId: runId ?? null, simulated: simulated === true };
    beforeWrite?.();
    await this.getDb().insert(HOLDS, PREVENTION_TABLES.pay_holds, holdId, hold);
    return { hold, created: true };
  }
  async listWindow({ sinceIso, limit }) { const { rows, truncated } = await windowRead(this.getDb(), HOLDS, 'heldAt', 'holdId', sinceIso, limit); return { holds: rows, truncated }; }
  listByRun(runId) { return queryAllByRun(this.getDb(), HOLDS, runId); }
}
