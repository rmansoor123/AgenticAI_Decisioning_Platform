// backend/services/ato/payout-holds.js
/** ato_payout_holds (spec §7; plan ATO-2 ruling 10). A hold is a row here, never a change to the live payouts table
 *  (simulated payouts are PAYOUT_REQUESTED auth events). It expires 72 h after heldAt unless a case extended it.
 *
 *  `expiresAt` is the hold's EFFECTIVE expiry: heldAt + 72 h at creation (kept as `initialExpiresAt`), moved to the
 *  extension when a case extends the hold. The expiry scan is bounded on (status, expiresAt) — the migration 023 index —
 *  so an extended hold is outside the scan until its extension passes and can never crowd a due hold out of a page
 *  (controller ruling m3). Case-bound holds (plan ATO-3 ruling 5) carry the sentinel expiry CASE_BOUND_EXPIRES_AT and
 *  never expire while their recovery case lives. Rows carry ids, amounts, versions, scores, stage and reason codes only (no PII). */
import { createHash } from 'crypto';
import { rowData, queryAllByRun, queryAllWhere, isIsoTs } from '../../agents/core/account-security/fields.js';
import { isTerminalStep } from '../../agents/core/account-security/recovery-machine.js';
import { ACCOUNT_SECURITY_CASE_TYPE } from './constants.js';

const TABLE = 'ato_payout_holds';
const PK = 'hold_id';
export const HOLD_TTL_MS = 259200000;
export const HOLD_STATUSES = Object.freeze(['HELD', 'RELEASED', 'EXPIRED']);
/** A case may keep a hold at most 30 days past the moment it extends it (review T7 Minor 3). */
export const MAX_EXTENSION_MS = 2592000000;
/** listBySeller's default window: holds placed in the last 30 days (a limited query always bounds heldAt). */
export const HOLD_LIST_WINDOW_MS = 2592000000;
/** Executor case ids (executor.js _openCase): CASE-ATO-<12 upper-case hex>. */
export const ATO_CASE_ID_RE = /^CASE-ATO-[0-9A-F]{12}$/;
const CASE_TYPE = ACCOUNT_SECURITY_CASE_TYPE;
export const holdIdFor = (eventId) => `HLD-${createHash('sha256').update(`hld:${eventId}`).digest('hex').slice(0, 16)}`;

/** Case-bound holds (plan ATO-3 ruling 5): the sentinel effective expiry keeps them out of the (status, expiresAt < now)
 *  scan, so they never expire while their recovery case lives; the case's release step releases them. */
export const CASE_BOUND_EXPIRES_AT = '9999-12-31T23:59:59.999Z';
export const caseHoldIdFor = (caseId, eventId) => `HLD-${createHash('sha256').update(`chld:${caseId}:${eventId}`).digest('hex').slice(0, 16)}`;

/** A case that no longer needs its holds: queue status RESOLVED/CLOSED or a terminal recovery step. Defined once. */
export const isCaseTerminal = (c) => c.status === 'RESOLVED' || c.status === 'CLOSED' || isTerminalStep(c.recovery?.step);
const REASON_RE = /^[a-z0-9_]{1,40}$/;

/** The audit entry for a hold change outside an action (sweeper expiry, analyst release, recovery). Defined once (F5): the
 *  executor and the recovery service both emit it. Summary and refs of non-case-bound holds are exactly ATO-2's. */
export function holdChangeAuditEvent(hold, { actor }) {
  const summary = { holdStatus: hold.status, releaseReason: hold.releaseReason == null ? null : (REASON_RE.test(String(hold.releaseReason)) ? hold.releaseReason : 'invalid_reason'), policyVersion: hold.policyVersion ?? null };
  if (hold.caseBound === true) summary.caseBound = true;
  const refs = [hold.actionId, hold.holdId, ...(hold.caseBound === true ? [hold.caseId] : [])].filter(Boolean);
  return { type: 'account_security.payout_hold_changed', actor, subject: { kind: 'account', id: hold.sellerId }, summary, refs };
}
const invalid = (why) => Object.assign(new Error(`invalid hold change: ${why}`), { code: 'invalid_hold_change', reason: why });

export class PayoutHoldStore {
  constructor({ getDb, clock = Date.now }) { this.getDb = getDb; this.clock = clock; }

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

  /** A case keeps the hold past its current expiry: later only, at most MAX_EXTENSION_MS from now, and only for an
   *  existing account_security case of the hold's seller (reasons: case_id_format, case_not_found,
   *  case_not_account_security, case_seller_mismatch, extension_too_long). */
  async extend(holdId, untilIso, { caseId } = {}) {
    const h = await this.get(holdId);
    if (!h || h.status !== 'HELD' || !isIsoTs(untilIso) || !(untilIso > h.expiresAt)) throw invalid('extend');
    if (typeof caseId !== 'string' || !ATO_CASE_ID_RE.test(caseId)) throw invalid('case_id_format');
    if (Date.parse(untilIso) > this.clock() + MAX_EXTENSION_MS) throw invalid('extension_too_long');
    await this._assertCase(caseId, h.sellerId);
    const next = { ...h, initialExpiresAt: h.initialExpiresAt ?? h.expiresAt, expiresAt: untilIso, extendedUntil: untilIso, caseId };
    await this.getDb().insert(TABLE, PK, holdId, next);
    return next;
  }

  /** An existing account_security case of this seller (reasons: case_id_format, case_not_found,
   *  case_not_account_security, case_seller_mismatch). */
  async _assertCase(caseId, sellerId) {
    if (typeof caseId !== 'string' || !ATO_CASE_ID_RE.test(caseId)) throw invalid('case_id_format');
    const c = rowData(await this.getDb().getById('cases', 'case_id', caseId));
    if (!c) throw invalid('case_not_found');
    if (c.type !== CASE_TYPE) throw invalid('case_not_account_security');
    if (String(c.sellerId) !== String(sellerId)) throw invalid('case_seller_mismatch');
    if (isCaseTerminal(c)) throw invalid('case_closed');
    return c;
  }

  /** Recovery freeze: a HELD hold now lives as long as the case (sentinel expiry). Idempotent for the same case. */
  async bindToCase(holdId, { caseId, atIso }) {
    const h = await this.get(holdId);
    if (!h || h.status !== 'HELD') throw invalid('bind');
    await this._assertCase(caseId, h.sellerId);
    if (h.caseBound === true && h.caseId === caseId) return h;
    if (h.caseBound === true && h.caseId) {   // bound elsewhere: only a terminal (or vanished) old case lets go of it
      const old = rowData(await this.getDb().getById('cases', 'case_id', h.caseId));
      if (old && !isCaseTerminal(old)) throw invalid('bind');
    }
    const next = { ...h, initialExpiresAt: h.initialExpiresAt ?? h.expiresAt, expiresAt: CASE_BOUND_EXPIRES_AT, caseBound: true, caseId, boundAt: atIso };
    await this.getDb().insert(TABLE, PK, holdId, next);
    return next;
  }

  /** Recovery freeze: a case hold on a pending payout (id per case + event; idempotent). */
  async createCaseHold({ caseId, sellerId, eventId, amount, atIso, runId = null, simulated = false }) {
    if (!eventId || !sellerId || !isIsoTs(atIso)) throw invalid('create');
    await this._assertCase(caseId, sellerId);
    const holdId = caseHoldIdFor(caseId, eventId);
    const existing = await this.get(holdId);
    if (existing) return { hold: existing, created: false };
    const hold = {
      holdId, sellerId, eventId, amount: Number.isFinite(amount) ? amount : null, status: 'HELD', heldAt: atIso,
      expiresAt: CASE_BOUND_EXPIRES_AT, initialExpiresAt: CASE_BOUND_EXPIRES_AT, extendedUntil: null, caseId, caseBound: true, boundAt: atIso,
      releasedAt: null, releaseReason: null, actionId: null, policyId: null, policyVersion: null, mode: null, score: null,
      weightsVersion: null, killChainStage: null, killChainVersion: null, reasonCodes: ['recovery_freeze'], runId, simulated: simulated === true
    };
    await this.getDb().insert(TABLE, PK, holdId, hold);
    return { hold, created: true };
  }

  /** Every hold of a case (bound or extended by it), newest heldAt first (exhaustive by the caseId index). */
  async listByCase(caseId, limit = 500) {
    const rows = await queryAllWhere(this.getDb(), TABLE, "data->>'caseId' = ?", [caseId], (h) => h.caseId === caseId, limit);
    return rows.sort((a, b) => String(b.heldAt).localeCompare(String(a.heldAt)) || String(b.holdId).localeCompare(String(a.holdId))).slice(0, limit);
  }

  /** Every HELD hold of a seller (exhaustive; freeze binds them all). */
  listHeldBySeller(sellerId) {
    return queryAllWhere(this.getDb(), TABLE, "data->>'sellerId' = ?", [sellerId], (h) => h.sellerId === sellerId && h.status === 'HELD');
  }

  /** The seller's case-bound holds whatever their age (bounded on the sentinel expiry in the WHERE clause). */
  async listCaseBoundBySeller(sellerId, limit = 200) {
    const rows = (await this.getDb().query(TABLE, "data->>'sellerId' = ? AND data->>'expiresAt' >= ?", [sellerId, CASE_BOUND_EXPIRES_AT], limit)).map(rowData)
      .filter(h => h && h.sellerId === sellerId && h.caseBound === true);
    return rows.sort((a, b) => String(b.heldAt).localeCompare(String(a.heldAt)));
  }

  /** Every case-bound hold of a seller, any status (exhaustive; bounded on the sentinel expiry in the WHERE clause). A
   *  released case hold keeps the sentinel, so a later case sees when an earlier one released it (final fix Minor 3). */
  listAllCaseBoundBySeller(sellerId) {
    return queryAllWhere(this.getDb(), TABLE, "data->>'sellerId' = ? AND data->>'expiresAt' >= ?", [sellerId, CASE_BOUND_EXPIRES_AT], (h) => h.sellerId === sellerId && h.caseBound === true);
  }

  /** The recovery release (or a false-positive close): every HELD hold of the case, to the payout account now on file. */
  async releaseByCase(caseId, { reason, atIso, releasedToLast4 = null }) {
    const held = await queryAllWhere(this.getDb(), TABLE, "data->>'caseId' = ?", [caseId], (h) => h.caseId === caseId && h.status === 'HELD');   // exhaustive: no page limit
    const out = [];
    for (const h of held) {
      const next = { ...h, status: 'RELEASED', releasedAt: atIso, releaseReason: String(reason).slice(0, 40), releasedToLast4: /^\d{4}$/.test(String(releasedToLast4)) ? String(releasedToLast4) : null };
      await this.getDb().insert(TABLE, PK, h.holdId, next);
      out.push(next);
    }
    return out;
  }

  /** Backstop (boot/sweeper): HELD case-bound holds whose case is missing or terminal are released (reason
   *  case_closed_backstop). The scan is bounded on the sentinel expiry and paged exhaustively. getCase(caseId) -> case|null.
   *  A hold whose account is still RECOVERING is kept (an aborted case leaves holds bound for the next case):
   *  isRecovering(sellerId) -> boolean must throw on a read error (never answers "not recovering" for a failure). A hold
   *  with no caseId is skipped.
   *  Two-phase (review fix 1): every case and account decision is resolved first, so a reader that throws releases nothing.
   *  Then each case's holds are released under lock(caseId, fn) (the recovery service passes its per-case lock), each hold
   *  re-read and released only if still HELD and bound to that case (a concurrent close is never doubled). onReleased(hold)
   *  is called right after each write, so a failure later in the sweep (it is rethrown) never loses the audit or count of
   *  a hold already released. */
  async releaseOrphanedCaseHolds({ getCase, atIso, isRecovering, lock = (_key, fn) => fn(), onReleased = () => {} }) {
    if (typeof isRecovering !== 'function') throw Object.assign(new Error('isRecovering is required'), { code: 'isrecovering_required' });   // fail closed: release nothing
    const held = await queryAllWhere(this.getDb(), TABLE, "data->>'expiresAt' >= ? AND data->>'status' = ?", [CASE_BOUND_EXPIRES_AT, 'HELD'], (h) => h.caseBound === true && h.status === 'HELD');
    // Phase 1: decisions only (reads; any throw propagates before anything is written).
    const orphanCase = new Map();
    const recovering = new Map();
    const byCase = new Map();
    for (const h of held) {
      if (!h.caseId) continue;
      if (!orphanCase.has(h.caseId)) { const c = await getCase(h.caseId); orphanCase.set(h.caseId, !c || isCaseTerminal(c)); }
      if (!orphanCase.get(h.caseId)) continue;
      if (!recovering.has(h.sellerId)) recovering.set(h.sellerId, (await isRecovering(h.sellerId)) === true);
      if (recovering.get(h.sellerId)) continue;
      byCase.set(h.caseId, [...(byCase.get(h.caseId) || []), h.holdId]);
    }
    // Phase 2: release per case under its lock, re-checking each hold.
    const out = [];
    for (const [caseId, holdIds] of byCase) {
      await lock(caseId, async () => {
        for (const holdId of holdIds) {
          const cur = await this.get(holdId);
          if (!cur || cur.status !== 'HELD' || cur.caseBound !== true || cur.caseId !== caseId) continue;
          const next = { ...cur, status: 'RELEASED', releasedAt: atIso, releaseReason: 'case_closed_backstop', releasedToLast4: null };
          await this.getDb().insert(TABLE, PK, holdId, next);
          out.push(next);
          onReleased(next);
        }
      });
    }
    return out;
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

  /** One seller's holds placed at or after sinceIso (default: the last HOLD_LIST_WINDOW_MS), newest heldAt first. The
   *  limited query bounds heldAt in its WHERE clause (db_ops.query orders by insertion); re-filtered in JS. */
  async listBySeller(sellerId, { sinceIso = new Date(this.clock() - HOLD_LIST_WINDOW_MS).toISOString(), limit = 50 } = {}) {
    const rows = (await this.getDb().query(TABLE, "data->>'sellerId' = ? AND data->>'heldAt' >= ?", [sellerId, sinceIso], limit * 2)).map(rowData)
      .filter(h => h && h.sellerId === sellerId && String(h.heldAt) >= sinceIso);
    return rows.sort((a, b) => String(b.heldAt).localeCompare(String(a.heldAt)) || String(b.holdId).localeCompare(String(a.holdId))).slice(0, limit);
  }

  listByRun(runId, limit = 1000) { return queryAllByRun(this.getDb(), TABLE, runId, limit); }
}
