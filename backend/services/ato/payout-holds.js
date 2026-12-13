// backend/services/ato/payout-holds.js
/** ato_payout_holds (spec §7; plan ATO-2 ruling 10). A hold is a row here, never a change to the live payouts table
 *  (simulated payouts are PAYOUT_REQUESTED auth events). It expires 72 h after heldAt unless a case extended it.
 *
 *  `expiresAt` is the hold's EFFECTIVE expiry: heldAt + 72 h at creation (kept as `initialExpiresAt`), moved to the
 *  extension when a case extends the hold. The expiry scan is bounded on (status, expiresAt) — the migration 023 index —
 *  so an extended hold is outside the scan until its extension passes and can never crowd a due hold out of a page
 *  (controller ruling m3). Rows carry ids, amounts, versions, scores, stage and reason codes only (no PII). */
import { createHash } from 'crypto';
import { rowData, queryAllByRun, isIsoTs } from '../../agents/core/account-security/fields.js';

const TABLE = 'ato_payout_holds';
const PK = 'hold_id';
export const HOLD_TTL_MS = 259200000;
export const HOLD_STATUSES = Object.freeze(['HELD', 'RELEASED', 'EXPIRED']);
export const holdIdFor = (eventId) => `HLD-${createHash('sha256').update(`hld:${eventId}`).digest('hex').slice(0, 16)}`;
const invalid = (why) => Object.assign(new Error(`invalid hold change: ${why}`), { code: 'invalid_hold_change' });

export class PayoutHoldStore {
  constructor({ getDb }) { this.getDb = getDb; }

  async get(holdId) { return holdId ? rowData(await this.getDb().getById(TABLE, PK, holdId)) : null; }

  /** Idempotent per event (hold id = hash of the event id). The provenance fields (policyId … reasonCodes) are optional. */
  async create({ sellerId, eventId, amount, ts, runId = null, simulated = false, actionId = null, policyVersion = null,
    policyId = null, mode = null, score = null, weightsVersion = null, killChainStage = null, killChainVersion = null, reasonCodes = [] }) {
    if (!eventId || !sellerId || !isIsoTs(ts)) throw invalid('create');
    const holdId = holdIdFor(eventId);
    const existing = await this.get(holdId);
    if (existing) return { hold: existing, created: false };
    const expiresAt = new Date(Date.parse(ts) + HOLD_TTL_MS).toISOString();
    const hold = {
      holdId, sellerId, eventId, amount: Number.isFinite(amount) ? amount : null, status: 'HELD', heldAt: ts,
      expiresAt, initialExpiresAt: expiresAt, extendedUntil: null, caseId: null, releasedAt: null, releaseReason: null,
      actionId, policyId, policyVersion, mode, score, weightsVersion, killChainStage, killChainVersion,
      reasonCodes: Array.isArray(reasonCodes) ? [...reasonCodes] : [], runId, simulated: simulated === true
    };
    await this.getDb().insert(TABLE, PK, holdId, hold);
    return { hold, created: true };
  }

  /** A case keeps the hold past its current expiry (later only; a case id is required). */
  async extend(holdId, untilIso, { caseId } = {}) {
    const h = await this.get(holdId);
    if (!h || h.status !== 'HELD' || !caseId || !isIsoTs(untilIso) || !(untilIso > h.expiresAt)) throw invalid('extend');
    const next = { ...h, initialExpiresAt: h.initialExpiresAt ?? h.expiresAt, expiresAt: untilIso, extendedUntil: untilIso, caseId };
    await this.getDb().insert(TABLE, PK, holdId, next);
    return next;
  }

  async release(holdId, reason, atIso) {
    const h = await this.get(holdId);
    if (!h || h.status !== 'HELD') throw invalid('release');
    const next = { ...h, status: 'RELEASED', releasedAt: atIso, releaseReason: String(reason).slice(0, 40) };
    await this.getDb().insert(TABLE, PK, holdId, next);
    return next;
  }

  /** HELD holds whose effective expiry passed (bounded on status + expiresAt in the WHERE clause) -> EXPIRED. */
  async expireDue(nowIso, limit = 500) {
    const rows = (await this.getDb().query(TABLE, "data->>'status' = ? AND data->>'expiresAt' < ?", ['HELD', nowIso], limit)).map(rowData)
      .filter(h => h && h.status === 'HELD' && h.expiresAt < nowIso && !(h.extendedUntil && h.extendedUntil >= nowIso));
    const out = [];
    for (const h of rows) {
      const next = { ...h, status: 'EXPIRED', releasedAt: nowIso, releaseReason: 'expired' };
      await this.getDb().insert(TABLE, PK, h.holdId, next);
      out.push(next);
    }
    return out;
  }

  listByRun(runId, limit = 1000) { return queryAllByRun(this.getDb(), TABLE, runId, limit); }
}
