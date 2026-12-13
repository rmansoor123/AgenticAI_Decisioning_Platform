// backend/services/ato/recovery/case-store.js — recovery cases in the existing case queue (plan ATO-3 ruling 2): cases
// rows with type account_security (admin-gated, redacted without the token) and checkpoint ATO_RECOVERY. Every limited
// query bounds createdAt in its WHERE clause or reads exhaustively.
import { createHash } from 'crypto';
import { rowData, queryAllByRun, queryAllWhere } from '../../../agents/core/account-security/fields.js';
import { ACCOUNT_SECURITY_CASE_TYPE, RECOVERY_CHECKPOINT } from '../constants.js';

const TABLE = 'cases';
const PK = 'case_id';
/** CASE-ATO-<12 upper-case hex>: the executor's case id format, so the hold store's case validation applies unchanged. */
export const recoveryCaseIdFor = (sellerId, openedAt) => `CASE-ATO-${createHash('sha256').update(`recovery:${sellerId}:${openedAt}`).digest('hex').slice(0, 12).toUpperCase()}`;
export const isRecoveryCase = (c) => c?.type === ACCOUNT_SECURITY_CASE_TYPE && c?.checkpoint === RECOVERY_CHECKPOINT;
const byCreatedDesc = (a, b) => String(b.createdAt).localeCompare(String(a.createdAt)) || String(b.caseId).localeCompare(String(a.caseId));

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

  async list({ sinceIso, status = null, limit = 200 }) {
    const rows = (await this.getDb().query(TABLE, "data->>'checkpoint' = ? AND data->>'createdAt' >= ?", [RECOVERY_CHECKPOINT, sinceIso], limit * 4)).map(rowData)
      .filter(c => isRecoveryCase(c) && String(c.createdAt) >= sinceIso && (!status || c.status === status));
    return rows.sort(byCreatedDesc).slice(0, limit);
  }

  /** Every live (OPEN / IN_REVIEW) recovery case (exhaustive). */
  listLive() {
    return queryAllWhere(this.getDb(), TABLE, "data->>'checkpoint' = ? AND data->>'status' IN (?, ?)", [RECOVERY_CHECKPOINT, 'OPEN', 'IN_REVIEW'], (c) => isRecoveryCase(c) && c.status !== 'RESOLVED');
  }

  async listByRun(runId) { return (await queryAllByRun(this.getDb(), TABLE, runId)).filter(isRecoveryCase); }
}
