// backend/services/ato/recovery/case-store.js — recovery cases in the existing case queue (plan ATO-3 ruling 2): cases
// rows with type account_security (admin-gated, redacted without the token) and checkpoint ATO_RECOVERY. Every limited
// query bounds createdAt in its WHERE clause or reads exhaustively.
import { randomBytes } from 'crypto';
import { rowData, queryAllByRun, queryAllWhere } from '../../../agents/core/account-security/fields.js';
import { RECOVERY_CHECKPOINT, isRecoveryCase, byCreatedDesc as byCreated } from '../constants.js';

const TABLE = 'cases';
const PK = 'case_id';
/** CASE-ATO-<12 upper-case hex>: the executor's case id format, so the hold store's case validation applies unchanged.
 *  Random (final fix I5): the open case-queue route serves caseId and a createdAt, so an id derived from the seller id and
 *  the open time would re-identify the seller under recovery. Open stays idempotent through the one-live-case-per-seller
 *  rule (per-seller lock, openForSeller, create's exists check). */
export const newRecoveryCaseId = () => `CASE-ATO-${randomBytes(6).toString('hex').toUpperCase()}`;
export { isRecoveryCase };
const byCreatedDesc = byCreated('caseId');

export class RecoveryCaseStore {
  constructor({ getDb }) { this.getDb = getDb; }

  async get(caseId) {
    const c = rowData(await this.getDb().getById(TABLE, PK, caseId));
    return isRecoveryCase(c) ? c : null;
  }

  async create(c) {
    if (await this.getDb().getById(TABLE, PK, c.caseId)) throw Object.assign(new Error('case exists'), { code: 'case_exists' });
    await this.getDb().insert(TABLE, PK, c.caseId, c);
    return c;
  }

  /** F-m6: a step writes the whole row, so the notes are re-read first: a case-queue note added while the step ran survives
   *  (the case-queue notes route, in turn, merges only `notes` into the latest row). */
  async save(c) {
    const cur = rowData(await this.getDb().getById(TABLE, PK, c.caseId));
    const next = cur && Array.isArray(cur.notes) ? { ...c, notes: cur.notes } : c;
    await this.getDb().update(TABLE, PK, c.caseId, next);
    return next;
  }

  async listBySeller(sellerId) {
    const rows = await queryAllWhere(this.getDb(), TABLE, "data->>'sellerId' = ? AND data->>'checkpoint' = ?", [sellerId, RECOVERY_CHECKPOINT], (c) => isRecoveryCase(c) && c.sellerId === sellerId);
    return rows.sort(byCreatedDesc);
  }

  async openForSeller(sellerId) {
    return (await this.listBySeller(sellerId)).find(c => c.status !== 'RESOLVED') ?? null;
  }

  /** Final fix Minor 7: the status filter is in the WHERE clause, so older OPEN cases never drop behind newer RESOLVED ones. */
  async list({ sinceIso, status = null, limit = 200 }) {
    const where = ["data->>'checkpoint' = ?", "data->>'createdAt' >= ?"];
    const params = [RECOVERY_CHECKPOINT, sinceIso];
    if (status) { where.push("data->>'status' = ?"); params.push(status); }
    const rows = (await this.getDb().query(TABLE, where.join(' AND '), params, limit * 4)).map(rowData)
      .filter(c => isRecoveryCase(c) && String(c.createdAt) >= sinceIso && (!status || c.status === status));
    return rows.sort(byCreatedDesc).slice(0, limit);
  }

  /** Every live (OPEN / IN_REVIEW) recovery case (exhaustive). */
  listLive() {
    return queryAllWhere(this.getDb(), TABLE, "data->>'checkpoint' = ? AND data->>'status' IN (?, ?)", [RECOVERY_CHECKPOINT, 'OPEN', 'IN_REVIEW'], (c) => isRecoveryCase(c) && c.status !== 'RESOLVED');
  }

  async listByRun(runId) { return (await queryAllByRun(this.getDb(), TABLE, runId)).filter(isRecoveryCase); }
}
