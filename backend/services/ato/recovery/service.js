// backend/services/ato/recovery/service.js
/**
 * Analyst account recovery (spec §8; plan ATO-3 rulings 2-12, 16, 20). A recovery case is a cases row (type
 * account_security, checkpoint ATO_RECOVERY) whose `recovery.step` moves only through the core state machine
 * (planTransition): freeze -> reverify -> reset -> rollback -> release -> unlock, or close (false positive / abort).
 * Every mutation needs a resolved per-reviewer identity (the admin token alone is never an identity); the opener is the
 * first reviewer; unlock, a bank rollback and a false-positive close after freeze need a different reviewer. Steps run
 * under a per-case lock (single gateway, documented). Every step is one account_security.recovery_step audit entry
 * (notifyAudit: never awaited, failure-isolated; codes and counts only) and a seller notification (never blocks).
 * Recovery is a human action outside the policy layer: no policy mode or kill switch gates it, and it never reads ground
 * truth (the simulated verifier is injected by the gateway; live identities use analyst attestation).
 */
import { createHash } from 'crypto';
import { planTransition, RecoveryTransitionError } from '../../../agents/core/account-security/recovery-machine.js';
import { normalizeReviewer } from '../../../agents/core/safety/governance/reviewer-store.js';
import { notifyAudit } from '../../../agents/core/safety/governance/notify.js';
import { SessionStore } from '../../../agents/core/account-security/sessions.js';
import { DeviceStore } from '../../../agents/core/account-security/devices.js';
import { ChangeJournal } from '../../../agents/core/account-security/journal.js';
import { EventStore } from '../../../agents/core/account-security/events.js';
import { KillChainStore } from '../../../agents/core/account-security/kill-chain-store.js';
import { isIsoTs, rowData, queryAllWhere } from '../../../agents/core/account-security/fields.js';
import { ACCOUNT_FIELD, ACCOUNT_SECURITY_CASE_TYPE, JOURNAL_ACTORS, RECOVERY_CHECKPOINT, RECOVERY_LABEL_SOURCE, SELLER_ID_RE, errorCode } from '../constants.js';
import { IdentityStore, identityFieldValue } from '../identity-store.js';
import { PayoutHoldStore, holdIdFor, ATO_CASE_ID_RE, caseHoldIdFor, holdChangeAuditEvent, HOLD_TTL_MS, MAX_EXTENSION_MS } from '../payout-holds.js';
import { ActionStore } from '../action-store.js';
import { RECOVERY_CONFIG, classifyPayouts, payoutsUnderBank } from '../settlement.js';
import { ATO_ACTION_CHECKPOINT } from '../policies/ato-pack.js';
import { RecoveryCaseStore, newRecoveryCaseId } from './case-store.js';
import { NotificationStore } from '../notifications/store.js';
import { isMissingTableNamed } from '../tables.js';

export const ATTESTATION_CODES = Object.freeze(['id_document_checked', 'support_callback_verified', 'kyc_provider_verified']);
export const CLOSE_REASON_CODES = Object.freeze(['no_takeover_found', 'owner_confirmed_activity', 'duplicate_case', 'owner_unreachable', 'verification_failed', 'other']);
const DEVICE_PREFIX_RE = /^[0-9a-f]{12,64}$/;
const DEVICE_ID_RE = /^[0-9a-f]{64}$/;
const CODE_RE = /^[a-z0-9_]{1,64}$/;
const APPEAL_ID_RE = /^APL-[0-9A-Za-z]{12}$/;
const DAY = 86400000;
/** The audit actor of the orphaned case-hold backstop (a system sweep, not a reviewer). */
export const BACKSTOP_ACTOR = 'ato-hold-backstop';
/** The detail view degrades only for the 024 notification and 021 appeal tables (F5: the shared table-specific check). */
const DETAIL_SOFT_TABLES = Object.freeze(['seller_notifications', 'safety_appeals']);
/** I4: the code of an MFA compensation recorded after the reset step (MFA stays reset; the old factor is not re-enabled). */
export const MFA_SUPERSEDED_BY_RESET = 'mfa_superseded_by_reset';
/** I3: payout outcomes that mark a request that did not go through (anything else, a missing outcome included, is live). */
const FAILED_PAYOUT_OUTCOMES = Object.freeze(['failure', 'failed', 'denied', 'timeout', 'error', 'rejected', 'cancelled']);
const sameBank = (a, b) => (a == null && b == null) || (a != null && b != null && String(a.token) === String(b.token) && String(a.last4) === String(b.last4));
const sha = (s) => createHash('sha256').update(s).digest('hex');
export const round2 = (x) => Math.round(x * 100) / 100;

export class RecoveryError extends Error {
  constructor(code, status) {
    super(code);
    this.name = 'RecoveryError';
    this.code = code;
    this.status = status;
  }
}
const fail = (code, status) => { throw new RecoveryError(code, status); };

export class RecoveryService {
  constructor({ getDb, cases, identities, sessions, devices, journal, events, holds, chains, actions = null, notifications = null, notifier = null, verifier = null, getAudit = () => null, getLabelStore = () => null, config = RECOVERY_CONFIG, clock = Date.now, log = (m) => console.warn(m) }) {
    Object.assign(this, { getDb, cases, identities, sessions, devices, journal, events, holds, chains, actions, notifications, notifier, verifier, getAudit, getLabelStore, config, clock, log });
    this.locks = new Map();
    this.stats = { opened: 0, transitions: 0, failed: 0, auditFailed: 0, notifyFailed: 0, labelsWritten: 0, labelsFailed: 0, fundsLostCases: 0, backstopReleased: 0, lastFailureCode: null };
  }

  _now() { return new Date(this.clock()).toISOString(); }

  /** One step at a time per key (in-process promise chain; single gateway, documented). */
  _lock(key, fn) {
    const prev = this.locks.get(key) || Promise.resolve();
    const run = prev.then(fn);
    const tail = run.catch(() => {});
    this.locks.set(key, tail);
    tail.then(() => { if (this.locks.get(key) === tail) this.locks.delete(key); });
    return run;
  }

  _auditor() {
    try { return this.getAudit?.() ?? null; } catch { this.stats.auditFailed++; return undefined; }
  }

  _audit(type, c, actor, summary, refs = []) {
    const audit = this._auditor();
    if (audit === undefined) return;
    notifyAudit(audit, { type, actor, subject: { kind: 'account', id: c.sellerId }, summary, refs: [c.caseId, ...refs].slice(0, 20) });
  }

  _auditHold(hold, actor) {
    const audit = this._auditor();
    if (audit === undefined) return;
    notifyAudit(audit, holdChangeAuditEvent(hold, { actor }));
  }

  _notify(spec) {
    try { this.notifier?.onRecovery?.(spec); } catch { this.stats.notifyFailed++; }
  }

  /** The resolved per-reviewer identity (phase e). Anything else, including a bare admin token, is no identity. */
  _actor(reviewer) {
    const id = reviewer?.reviewerId;
    if (reviewer?.active !== true || !normalizeReviewer(id)) fail('reviewer_required', 401);
    return id;
  }

  async _load(caseId) {
    if (!ATO_CASE_ID_RE.test(String(caseId))) fail('invalid_request', 400);
    const c = await this.cases.get(caseId);
    if (!c) fail('case_not_found', 404);
    return c;
  }

  /** F-S3: the contact on file at the case's windowStart. The `before` value of the earliest email change inside
   *  [windowStart, now]; with no change in the window the current address is the on-file one. Never the attacker's address.
   *  An email change BEFORE windowStart is not considered (the analyst chooses the window; documented in 16a).
   *  Returns null (supplied, unusable) when that value is missing, so the notifier records recipient_missing, never a fallback. */
  async _contact(c, identity, at) {
    try {
      const until = new Date(Date.parse(at) + 1).toISOString();   // journal untilIso is exclusive
      const first = await this.journal.earliest(c.sellerId, 'email', c.recovery.windowStart, until);   // email entries only, exhaustive
      const address = first ? first.before : identity.email;
      return typeof address === 'string' && address.trim() ? address : null;
    } catch (err) {
      this.log(`[ato] recovery contact lookup failed: ${errorCode(err)}`);
      return null;   // fails closed to recipient_missing, never to the (possibly attacker) current address; never blocks a step
    }
  }

  async _identity(sellerId) {
    const i = await this.identities.get(sellerId);
    if (!i) fail('identity_not_found', 404);
    return i;
  }

  _failed(name, err) {
    if (err instanceof RecoveryError || err instanceof RecoveryTransitionError) return;
    this.stats.failed++;
    this.stats.lastFailureCode = errorCode(err);
    this.log(`[ato] recovery ${name} failed: ${errorCode(err)}`);
  }

  /**
   * One guarded transition under the per-case lock: plan (state machine) -> effects -> save -> audit -> notify.
   * effect(c, { t, at, actor }) returns { recoveryPatch, casePatch, summary, refs, codes, notify[], stay }. `stay` keeps
   * the step (a failed re-verification). `sensitive(c)` decides the conditional second-reviewer rule before planning.
   * Every effect is safe to repeat after a partial failure (idempotent writes).
   */
  _transition(caseId, name, reviewer, effect, { sensitive = async () => false } = {}) {
    return this._lock(caseId, async () => {
      try {
        const actor = this._actor(reviewer);
        const c = await this._load(caseId);
        const t = planTransition({ step: c.recovery.step, action: name, actor, firstReviewer: c.firstReviewer, sensitive: await sensitive(c) });
        const at = this._now();
        const r = await effect(c, { t, at, actor });
        const to = r.stay ? c.recovery.step : t.to;
        const who = normalizeReviewer(actor);
        const next = {
          ...c, ...(r.casePatch || {}),
          status: r.stay ? c.status : t.status,
          reviewers: [...new Set([...(c.reviewers || []), who])],
          updatedAt: at,
          recovery: {
            ...c.recovery, ...(r.recoveryPatch || {}), step: to,
            history: [...(c.recovery.history || []), { action: name, from: c.recovery.step, to, at, reviewer: who, secondReviewer: t.secondReviewer, codes: r.codes || [] }]
          }
        };
        if (!r.stay && t.outcome) {
          next.recovery.outcome = t.outcome;
          next.resolution = { outcome: t.outcome, reviewer: who, at };
          next.resolvedAt = at;
        }
        await this.cases.save(next);
        this.stats.transitions++;
        this._audit('account_security.recovery_step', next, actor, { action: name, from: c.recovery.step, to, caseStatus: next.status, secondReviewer: t.secondReviewer, outcome: next.recovery.outcome ?? null, ...(r.summary || {}) }, r.refs || []);
        for (const n of r.notify || []) this._notify(n);
        return next;
      } catch (err) {
        this._failed(name, err);
        throw err;
      }
    });
  }

  async _windowStart(sellerId, requested, at) {
    const min = new Date(Date.parse(at) - this.config.maxWindowDays * DAY).toISOString();
    if (requested !== null && requested !== undefined) {
      if (!isIsoTs(requested) || requested < min || requested > at) fail('invalid_window', 400);
      return requested;
    }
    const chain = await this.chains.get(sellerId).catch(() => null);
    if (chain && chain.stage !== 'NONE' && isIsoTs(chain.startedAt) && chain.startedAt >= min && chain.startedAt <= at) return chain.startedAt;
    return new Date(Date.parse(at) - this.config.defaultWindowDays * DAY).toISOString();
  }

  open({ sellerId, windowStart = null, sourceCaseId = null, sourceAppealId = null } = {}, reviewer) {
    return this._lock(`open:${sellerId}`, async () => {
      try {
        const actor = this._actor(reviewer);
        if (!SELLER_ID_RE.test(String(sellerId ?? ''))) fail('invalid_request', 400);
        const identity = await this._identity(sellerId);
        if (await this.cases.openForSeller(sellerId)) fail('recovery_case_open', 409);
        const at = this._now();
        const ws = await this._windowStart(sellerId, windowStart, at);
        if (sourceCaseId !== null) {
          if (!ATO_CASE_ID_RE.test(String(sourceCaseId))) fail('invalid_source_case', 400);
          const src = (await this.getDb().getById('cases', 'case_id', sourceCaseId))?.data ?? null;
          if (!src || src.type !== ACCOUNT_SECURITY_CASE_TYPE || src.sellerId !== sellerId) fail('invalid_source_case', 400);
        }
        if (sourceAppealId !== null && !APPEAL_ID_RE.test(String(sourceAppealId))) fail('invalid_request', 400);
        const first = normalizeReviewer(actor);
        const c = {
          caseId: newRecoveryCaseId(), type: ACCOUNT_SECURITY_CASE_TYPE, checkpoint: RECOVERY_CHECKPOINT, caseKind: RECOVERY_CHECKPOINT,
          priority: 'HIGH', status: 'OPEN', sellerId, entityId: sellerId, entityType: 'SELLER_ACCOUNT', decision: 'RECOVERY', agentId: 'ATO_RECOVERY',
          riskScore: null, reasoning: null, firstReviewer: first, reviewers: [first], sourceCaseId, sourceAppealId, createdAt: at, updatedAt: at,
          recovery: {
            step: 'OPENED', configVersion: this.config.version, windowStart: ws, windowEnd: null, priorState: identity.state ?? 'ACTIVE',
            history: [{ action: 'open', from: null, to: 'OPENED', at, reviewer: first, secondReviewer: false, codes: [] }],
            freeze: null, reverify: { attempts: 0, outcome: null, method: null, reason: null, confirmedDeviceIds: [] },
            reset: null, rollback: null, release: null, unlock: null, close: null, fundsLost: null, labels: null, outcome: null
          },
          runId: identity.runId ?? null, simulated: identity.simulated === true
        };
        try { await this.cases.create(c); } catch (err) { if (err?.code === 'case_exists') fail('recovery_case_open', 409); throw err; }
        this.stats.opened++;
        this._audit('account_security.recovery_step', c, actor, { action: 'open', from: null, to: 'OPENED', caseStatus: 'OPEN', secondReviewer: false, outcome: null }, sourceCaseId ? [sourceCaseId] : []);
        return c;
      } catch (err) {
        this._failed('open', err);
        throw err;
      }
    });
  }

  /** F-m3: every hold that matters per payout: the seller's HELD holds, the case's own holds (bound or created), every
   *  case-bound hold of the seller (final fix Minor 3: an earlier case's RELEASED case hold carries a recent release time,
   *  so its payout is pending, not settled) and the payout's policy hold by id. Deduplicated by hold id. */
  async _holdsByEvent(caseId, sellerId, payouts) {
    const byId = new Map();
    const add = (h) => { if (h) byId.set(h.holdId, h); };
    (await this.holds.listHeldBySeller(sellerId)).forEach(add);
    (await this.holds.listAllCaseBoundBySeller(sellerId)).forEach(add);
    (await this.holds.listByCase(caseId)).forEach(add);
    for (const p of payouts) add(await this.holds.get(holdIdFor(p.eventId)));
    const out = new Map();
    for (const h of byId.values()) out.set(h.eventId, [...(out.get(h.eventId) || []), h]);
    return out;
  }

  freeze(caseId, reviewer) {
    return this._transition(caseId, 'freeze', reviewer, async (c, { at, actor }) => {
      const identity = await this._identity(c.sellerId);
      const recipient = await this._contact(c, identity, at);   // before any mutation
      await this.identities.setRecoveryState(c.sellerId, { state: 'RECOVERING', lockReason: 'recovery', recoveryCaseId: c.caseId }, at);
      for (const s of await this.sessions.listActive(c.sellerId)) {
        await this.sessions.save({ ...s, status: 'REVOKED', revokedReason: 'recovery_freeze', revokedAt: at, revokedCase: c.caseId });
      }
      for (const h of await this.holds.listHeldBySeller(c.sellerId)) {
        if (h.caseBound === true && h.caseId === c.caseId) continue;
        await this.holds.bindToCase(h.holdId, { caseId: c.caseId, atIso: at });
      }
      // Exhaustive (final fix Minor 2: no pending payout can fall out of the snapshot); a missing outcome is a live request
      // (I3: the event schema makes it optional), only an explicit failure outcome is left out.
      // Re-review N1: a payout requested before windowStart can still settle inside the window (after an attacker's bank
      // change), so the read reaches back the settlement delay plus the longest policy-hold life (72 h + a 30-day case
      // extension); after classification only payouts whose money leaves at or after windowStart (attributeAt), or that
      // were requested inside the window, are kept. One settled before windowStart is not touched.
      const ws = c.recovery.windowStart;
      const lookback = new Date(Date.parse(ws) - this.config.settlementDelayMs - HOLD_TTL_MS - MAX_EXTENSION_MS).toISOString();
      const payouts = (await this.events.listAll({ by: 'account', key: c.sellerId, type: 'PAYOUT_REQUESTED', sinceIso: lookback, untilIso: at }))
        .filter(p => p.outcome == null || !FAILED_PAYOUT_OUTCOMES.includes(String(p.outcome).toLowerCase()));
      const classified = classifyPayouts({ payouts, holdsByEvent: await this._holdsByEvent(c.caseId, c.sellerId, payouts), atIso: at, settlementDelayMs: this.config.settlementDelayMs })
        .filter(p => p.ts >= ws || (p.attributeAt !== null && p.attributeAt >= ws));
      for (const p of classified) {
        if (p.status !== 'pending') continue;
        const { hold, created } = await this.holds.createCaseHold({ caseId: c.caseId, sellerId: c.sellerId, eventId: p.eventId, amount: p.amount, atIso: at, runId: c.runId, simulated: c.simulated });
        if (created) this._auditHold(hold, actor);
        p.status = 'held';
      }
      // Counts include rows applied by an earlier partial attempt of this same freeze (retry-safe totals).
      const revoked = (await this.sessions.listAll(c.sellerId)).filter(s => s.revokedCase === c.caseId).length;
      const caseHolds = await this.holds.listByCase(c.caseId);
      const holdsCreated = caseHolds.filter(h => h.holdId === caseHoldIdFor(c.caseId, h.eventId)).length;
      const holdsBound = caseHolds.filter(h => h.caseBound === true && h.holdId !== caseHoldIdFor(c.caseId, h.eventId)).length;
      return {
        recoveryPatch: { windowEnd: at, freeze: { at, revoked, holdsBound, holdsCreated, payouts: classified.map(({ eventId, amount, ts, status, settledAt, attributeAt }) => ({ eventId, amount, ts, status, settledAt, attributeAt })) } },
        summary: { revokedCount: revoked, holdsBound, holdsCreated, settledPayouts: classified.filter(p => p.status === 'settled').length },
        notify: [{ kind: 'account_locked', sourceRef: `${c.caseId}:freeze`, caseId: c.caseId, identity, at, caseRef: c.caseId, recipient }]
      };
    });
  }

  async _resolveDevice(sellerId, prefix) {
    const p = String(prefix).toLowerCase();
    if (!DEVICE_PREFIX_RE.test(p)) fail('invalid_device', 400);
    const hits = (await this.devices.listAll(sellerId)).filter(d => String(d.deviceId).startsWith(p));
    if (hits.length !== 1) fail('invalid_device', 400);
    return hits[0].deviceId;
  }

  reverify(caseId, reviewer, { claimantDevice = null, attestation = null } = {}) {
    return this._transition(caseId, 'reverify', reviewer, async (c, { at }) => {
      // Accepted edge: if the final case save fails after the verifier ran, the attempt is not consumed (DB-failure only).
      const attempts = c.recovery.reverify?.attempts ?? 0;
      if (attempts >= this.config.maxReverifyAttempts) fail('reverify_attempts_exhausted', 409);
      const attempt = attempts + 1;
      const identity = await this._identity(c.sellerId);
      const recipient = await this._contact(c, identity, at);
      const claimantDeviceId = claimantDevice === null || claimantDevice === undefined || claimantDevice === '' ? null : await this._resolveDevice(c.sellerId, claimantDevice);
      let r = { status: 'unavailable', reason: 'no_verifier', confirmedDeviceIds: [] };
      if (this.verifier) {
        try {
          r = await this.verifier.verify({ caseId: c.caseId, accountId: c.sellerId, attempt, claimantDeviceId, identity: { simulated: identity.simulated === true, runId: identity.runId ?? null } });
        } catch (err) {
          this.log(`[ato] recovery verifier failed: ${errorCode(err)}`);
          r = { status: 'unavailable', reason: 'verifier_error', confirmedDeviceIds: [] };
        }
      }
      let method = 'simulated_verifier';
      if (r?.status !== 'passed' && r?.status !== 'failed') {
        // R4 analyst path (live identities, or no simulated verifier): an attestation with a known reason code.
        if (!attestation || !ATTESTATION_CODES.includes(attestation.reasonCode)) fail('attestation_required', 409);
        method = 'analyst_attestation';
        r = { status: 'passed', reason: attestation.reasonCode, confirmedDeviceIds: claimantDeviceId ? [claimantDeviceId] : [] };
      }
      const passed = r.status === 'passed';
      const confirmed = passed ? (Array.isArray(r.confirmedDeviceIds) ? r.confirmedDeviceIds : []).filter(id => DEVICE_ID_RE.test(String(id))) : [];
      const reason = CODE_RE.test(String(r.reason)) ? r.reason : 'reason_invalid';
      return {
        stay: !passed,
        recoveryPatch: { reverify: { attempts: attempt, outcome: passed ? 'passed' : 'failed', method, reason, confirmedDeviceIds: confirmed, at } },
        codes: [method, reason],
        summary: { method, passed, attempt, confirmedDevices: confirmed.length },
        notify: [{ kind: 'recovery_step', step: passed ? 'reverify_passed' : 'reverify_failed', sourceRef: `${c.caseId}:reverify:${attempt}`, caseId: c.caseId, identity, at, recipient }]
      };
    });
  }

  reset(caseId, reviewer) {
    return this._transition(caseId, 'reset', reviewer, async (c, { at }) => {
      const identity = await this._identity(c.sellerId);
      const recipient = await this._contact(c, identity, at);   // before any mutation
      const entryId = `JRN-RS-${sha(`reset:${c.caseId}`).slice(0, 20)}`;
      try {
        await this.journal.append({ entryId, [ACCOUNT_FIELD]: c.sellerId, field: 'mfa', before: identityFieldValue('mfa', identity), after: { enabled: false, method: null }, sessionId: null, actor: 'analyst', sourceEventId: null, compensates: null, caseId: c.caseId, ts: at, runId: c.runId, simulated: c.simulated });
      } catch (err) {
        if (err?.code !== 'journal_entry_exists') throw err;   // a retry after a partial reset
      }
      const updated = await this.identities.resetCredentials(c.sellerId, at, c.caseId);
      const keep = new Set(c.recovery.reverify?.confirmedDeviceIds || []);
      const all = await this.devices.listAll(c.sellerId);
      for (const d of all) {
        if (keep.has(d.deviceId) || d.trustResetCase === c.caseId) continue;
        await this.devices.save({ ...d, loginCount: 0, trust: 'new', trustResetAt: at, trustResetCase: c.caseId });
      }
      // Totals include devices reset by an earlier partial attempt; kept = confirmed devices that exist.
      const devicesReset = all.filter(d => !keep.has(d.deviceId)).length;
      const devicesKept = all.filter(d => keep.has(d.deviceId)).length;
      return {
        recoveryPatch: { reset: { at, journalEntryId: entryId, devicesReset, devicesKept } },
        summary: { devicesReset, devicesKept },
        refs: [entryId],
        notify: [{ kind: 'recovery_step', step: 'reset', sourceRef: `${c.caseId}:reset`, caseId: c.caseId, identity: updated, at, recipient }]
      };
    });
  }

  /** The window's own entries (seller/system, not compensations), each with its compensation and, for a bank entry, the
   *  funds at risk from the freeze snapshot (settled payouts under that bank: lost; held ones: protected). */
  async _candidates(c, until = c.recovery.windowEnd ?? this._now()) {
    const all = await this.journal.listAll(c.sellerId, { sinceIso: c.recovery.windowStart });   // exhaustive: no candidate is silently dropped
    const compensationOf = new Map(all.filter(e => e.compensates).map(e => [e.compensates, e]));
    const entries = all.filter(e => e.ts <= until && (e.actor === 'seller' || e.actor === 'system') && !e.compensates);
    const banks = entries.filter(e => e.field === 'bank');
    const payouts = c.recovery.freeze?.payouts || [];
    return entries.map((entry) => {
      let funds = null;
      if (entry.field === 'bank') {
        const under = payoutsUnderBank(entry, banks, payouts, c.recovery.windowEnd);
        const settled = under.filter(p => p.status === 'settled');
        funds = { settledUsd: round2(settled.reduce((s, p) => s + (p.amount || 0), 0)), settledCount: settled.length, heldCount: under.filter(p => p.status === 'held').length, settled: settled.map(p => ({ eventId: p.eventId, amount: p.amount })) };
      }
      return { entry, compensation: compensationOf.get(entry.entryId) ?? null, funds };
    });
  }

  async rollbackCandidates(caseId) {
    const c = await this._load(caseId);
    if (!c.recovery.windowEnd) fail('not_frozen', 409);
    return this._candidates(c);
  }

  /** Validates the whole selection before any write: every id a candidate, none compensated by another case, and (final
   *  fix I1) per field all-or-nothing: a selection touching a field must include every in-window entry of that field that
   *  is not compensated yet (else 400 field_selection_incomplete); entries already compensated by THIS case (a retry
   *  after a partial failure; the UI disables them) are added to the plan and re-applied (re-review N2). Each entry then restores `restore`, the
   *  `before` of the EARLIEST in-window entry of its field: the value on file at windowStart. Compensating a subset to each
   *  entry's own `before` could restore a superseded (attacker) value, e.g. the attacker's first bank of two. */
  async _rollbackPlan(c, entryIds) {
    const candidates = await this._candidates(c);   // ascending (ts, entryId)
    const byId = new Map(candidates.map(x => [x.entry.entryId, x]));
    const chosen = new Set(entryIds);
    const picked = entryIds.map((id) => {
      const x = byId.get(id);
      if (!x) fail('entry_not_candidate', 409);
      if (x.compensation && x.compensation.caseId !== c.caseId) fail('already_compensated', 409);
      return x;
    });
    const ownRetry = candidates.filter(x => x.compensation && x.compensation.caseId === c.caseId && !chosen.has(x.entry.entryId));
    const all = [...picked, ...ownRetry];
    const restoreOf = new Map();
    for (const field of new Set(all.map(x => x.entry.field))) {
      const ofField = candidates.filter(x => x.entry.field === field);
      const missing = ofField.some(x => !chosen.has(x.entry.entryId) && !x.compensation);
      if (missing) fail('field_selection_incomplete', 400);
      restoreOf.set(field, ofField[0].entry.before ?? null);
    }
    const plan = all.map(x => ({ ...x, restore: restoreOf.get(x.entry.field) }));
    return plan.sort((a, b) => b.entry.ts.localeCompare(a.entry.ts) || b.entry.entryId.localeCompare(a.entry.entryId));   // newest first
  }

  async _recordFundsLost(c, { amountUsd, journalEntryIds, payoutEventIds, at, actor }) {
    const riskEventId = `RE-ATO-FL-${sha(`funds:${c.caseId}`).slice(0, 16)}`;
    const db = this.getDb();
    if (!(await db.getById('risk_events', 'event_id', riskEventId))) {
      // Ruling 7: written directly (no WS publish, no profile recalculation); ids and amount only; run-tagged.
      await db.insert('risk_events', 'event_id', riskEventId, { eventId: riskEventId, sellerId: c.sellerId, domain: 'ato', eventType: 'FUNDS_LOST', riskScore: 100, metadata: { amountUsd, currency: 'USD', caseId: c.caseId, journalEntryIds, payoutEventIds }, createdAt: at, runId: c.runId, simulated: c.simulated });
      // Counted and audited only when the row was actually written (a retry after a partial failure does neither twice).
      this.stats.fundsLostCases++;
      this._audit('account_security.funds_lost', c, actor, { amountUsd, payouts: payoutEventIds.length, entries: journalEntryIds.length }, [riskEventId, ...journalEntryIds].slice(0, 15));
    }
    return { amountUsd, journalEntryIds, payoutEventIds, riskEventId, at };
  }

  rollback(caseId, reviewer, { entryIds } = {}) {
    if (!Array.isArray(entryIds) || entryIds.length > this.config.maxRollbackEntries || entryIds.some(id => typeof id !== 'string') || new Set(entryIds).size !== entryIds.length) {
      return Promise.reject(new RecoveryError('invalid_request', 400));
    }
    let plan = null;
    const sensitive = async (c) => {
      if (c.recovery.step !== 'RESET') return false;   // the state machine answers invalid_transition
      plan = await this._rollbackPlan(c, entryIds);
      return plan.some(x => x.entry.field === 'bank');
    };
    return this._transition(caseId, 'rollback', reviewer, async (c, { at, actor }) => {
      plan = plan ?? await this._rollbackPlan(c, entryIds);
      const recipient = await this._contact(c, await this._identity(c.sellerId), at);   // before any mutation
      const compensationIds = [];
      let mfaSuperseded = 0;
      for (const { entry, compensation, restore } of plan) {
        if (compensation) {   // same-case retry after a partial failure: the entry is compensated; re-apply the value
          if (compensation.code === MFA_SUPERSEDED_BY_RESET) mfaSuperseded++;   // MFA stays reset: nothing to re-apply
          else await this.identities.restoreField(c.sellerId, entry.field, compensation.after ?? null, at);
          compensationIds.push(compensation.entryId);
          continue;
        }
        const identity = await this._identity(c.sellerId);
        const compId = `JRN-RB-${sha(`rollback:${entry.entryId}`).slice(0, 20)}`;
        // I4: rollback runs after the reset step, which cleared MFA (spec §8 step 3). Restoring an older factor would
        // re-enable MFA nobody re-enrolled: the compensation is recorded (audit trail) and MFA stays as reset.
        const superseded = entry.field === 'mfa' && Boolean(c.recovery.reset);
        const after = superseded ? identityFieldValue('mfa', identity) : (restore ?? null);
        try {
          await this.journal.append({ entryId: compId, [ACCOUNT_FIELD]: c.sellerId, field: entry.field, before: identityFieldValue(entry.field, identity), after, sessionId: null, actor: 'analyst', sourceEventId: null, compensates: entry.entryId, caseId: c.caseId, ts: at, runId: c.runId, simulated: c.simulated, ...(superseded ? { code: MFA_SUPERSEDED_BY_RESET } : {}) });
        } catch (err) {
          if (err?.code === 'journal_entry_exists') fail('already_compensated', 409);
          throw err;
        }
        if (superseded) mfaSuperseded++;
        else await this.identities.restoreField(c.sellerId, entry.field, after, at);
        compensationIds.push(compId);
      }
      const bank = plan.filter(x => x.entry.field === 'bank');
      let fundsLost = c.recovery.fundsLost ?? null;
      if (bank.length && !fundsLost) {
        const settled = new Map();
        for (const x of bank) for (const p of x.funds?.settled || []) settled.set(p.eventId, p);
        if (settled.size) {
          fundsLost = await this._recordFundsLost(c, { amountUsd: round2([...settled.values()].reduce((s, p) => s + (p.amount || 0), 0)), journalEntryIds: bank.map(x => x.entry.entryId), payoutEventIds: [...settled.keys()], at, actor });
        }
      }
      const identity = await this._identity(c.sellerId);
      return {
        recoveryPatch: { rollback: { at, entryIds: plan.map(x => x.entry.entryId), compensationIds, sessionIds: [...new Set(plan.map(x => x.entry.sessionId).filter(Boolean))].sort(), fields: [...new Set(plan.map(x => x.entry.field))], bank: bank.length > 0 }, fundsLost },
        codes: [...(bank.length ? ['bank_rolled_back'] : []), ...(mfaSuperseded ? [MFA_SUPERSEDED_BY_RESET] : [])],
        summary: { entriesRolledBack: plan.length, bankRolledBack: bank.length > 0, fundsLostUsd: fundsLost?.amountUsd ?? 0, mfaSuperseded },
        refs: compensationIds.slice(0, 15),
        notify: plan.length ? [{ kind: 'recovery_step', step: 'rollback', sourceRef: `${c.caseId}:rollback`, caseId: c.caseId, identity, at, recipient }] : []
      };
    }, { sensitive });
  }

  release(caseId, reviewer) {
    return this._transition(caseId, 'release', reviewer, async (c, { at, actor }) => {
      // Holds go to the account on file: every bank change in the window must be compensated first, AND (final fix I1) the
      // bank on file must equal the bank at windowStart (the before of the earliest in-window bank entry), or a hold could
      // pay an attacker's bank (e.g. one restored to a superseded value).
      const candidates = await this._candidates(c);
      if (candidates.some(x => x.entry.field === 'bank' && !x.compensation)) fail('bank_not_restored', 409);
      const identity = await this._identity(c.sellerId);
      const firstBank = candidates.find(x => x.entry.field === 'bank');
      if (firstBank && !sameBank(identity.bank ?? null, firstBank.entry.before ?? null)) fail('bank_not_restored', 409);
      const recipient = await this._contact(c, identity, at);
      const released = await this.holds.releaseByCase(c.caseId, { reason: 'recovery_release', atIso: at, releasedToLast4: identity.bank?.last4 ?? null });
      for (const h of released) this._auditHold(h, actor);
      const amountUsd = round2(released.reduce((s, h) => s + (h.amount || 0), 0));
      return {
        recoveryPatch: { release: { at, released: released.length, amountUsd } },
        summary: { holdsReleased: released.length, releasedUsd: amountUsd },
        refs: released.map(h => h.holdId).slice(0, 15),
        notify: released.length ? [{ kind: 'recovery_step', step: 'release', sourceRef: `${c.caseId}:release`, caseId: c.caseId, identity, at, recipient }] : []
      };
    });
  }

  /** R9 / ruling 16: the analyst outcome labels every ATO action record of the seller in the window (promotion evidence);
   *  idempotent per (action, case); never throws (recorded as { status, count, reason }). Never reads ground truth. */
  async _labelActions(c, label, actor) {
    try {
      const store = this.getLabelStore?.() ?? null;
      if (!store || !this.actions) return { status: 'skipped', count: 0, reason: 'label_store_unavailable' };
      const until = c.recovery.windowEnd ?? this._now();
      // F-S4: only the action records of the sessions the analyst judged: the rolled-back sessions (violation) or, for a
      // false-positive close (nothing rolled back), the sessions of the window's own entries (benign). Benign actions of
      // other sessions in the window stay unlabelled.
      const sessionIds = new Set(label === 'violation' ? (c.recovery.rollback?.sessionIds || []) : (await this._candidates(c, until)).map(x => x.entry.sessionId).filter(Boolean));
      const acts = (await this.actions.listBySeller(c.sellerId, c.recovery.windowStart, this.config.maxLabelsPerCase)).filter(a => a.ts <= until && a.sessionId && sessionIds.has(a.sessionId));
      let count = 0;
      for (const a of acts) {
        const existing = await store.list({ verdictId: a.actionId, policyId: a.policyId, limit: 50 });
        if (existing.some(l => l.source === RECOVERY_LABEL_SOURCE && l.caseId === c.caseId)) continue;
        await store.add({ verdictId: a.actionId, caseId: c.caseId, policyId: a.policyId, policyVersion: a.policyVersion ?? null, label, predicted: true, checkpoint: ATO_ACTION_CHECKPOINT, reviewer: normalizeReviewer(actor), source: RECOVERY_LABEL_SOURCE, note: `recovery ${c.caseId}`, runId: c.runId, simulated: c.simulated });
        count++;
      }
      this.stats.labelsWritten += count;
      return { status: 'written', count, reason: null };
    } catch (err) {
      this.stats.labelsFailed++;
      return { status: 'failed', count: 0, reason: errorCode(err) };
    }
  }

  /** Releases every HELD hold still bound to the case (to the payout account now on file); audited per hold. */
  async _releaseLeftovers(c, identity, reason, at, actor) {
    const released = await this.holds.releaseByCase(c.caseId, { reason, atIso: at, releasedToLast4: identity.bank?.last4 ?? null });
    for (const h of released) this._auditHold(h, actor);
    return released;
  }

  unlock(caseId, reviewer) {
    return this._transition(caseId, 'unlock', reviewer, async (c, { at, actor }) => {
      const watchUntil = new Date(Date.parse(at) + this.config.watchDays * DAY).toISOString();
      const recipient = await this._contact(c, await this._identity(c.sellerId), at);
      const identity = await this.identities.setRecoveryState(c.sellerId, { state: 'ACTIVE', lockReason: null, watchUntil, recoveryCaseId: null }, at);
      await this._releaseLeftovers(c, identity, 'case_closed', at, actor);   // no never-expiring case hold survives the case
      const labels = await this._labelActions(c, 'violation', actor);
      return {
        recoveryPatch: { unlock: { at, watchUntil }, labels },
        summary: { watchDays: this.config.watchDays, labelsWritten: labels.count },
        notify: [{ kind: 'recovery_complete', sourceRef: `${c.caseId}:unlock`, caseId: c.caseId, identity, at, watch: true, recipient }]
      };
    });
  }

  /** Final fix Minor 1: a freeze that failed part-way leaves the case OPENED with the account RECOVERING and/or holds bound
   *  to the case. A false-positive close then is as sensitive as one after freeze (second reviewer; it releases the holds). */
  async _partiallyFrozen(c) {
    if (c.recovery.step !== 'OPENED') return false;
    const identity = await this.identities.get(c.sellerId);
    if (identity?.state === 'RECOVERING') return true;
    return (await this.holds.listByCase(c.caseId)).some(h => h.status === 'HELD');
  }

  close(caseId, reviewer, { outcome, reasonCode } = {}) {
    const name = outcome === 'false_positive' ? 'close_false_positive' : outcome === 'aborted' ? 'abort' : null;
    if (!name || !CLOSE_REASON_CODES.includes(reasonCode)) return Promise.reject(new RecoveryError('invalid_request', 400));
    const sensitive = async (c) => name === 'close_false_positive' && this._partiallyFrozen(c);
    return this._transition(caseId, name, reviewer, async (c, { at, actor }) => {
      let identity = null;
      const cur = await this._identity(c.sellerId);
      const recipient = await this._contact(c, cur, at);
      // False positive releases the case's holds. Abort does NOT: the account stays RECOVERING and the holds stay HELD and
      // bound, so a later case re-binds them (releasing while frozen could pay an attacker's bank).
      const released = name === 'abort' ? [] : await this._releaseLeftovers(c, cur, 'recovery_false_positive', at, actor);
      // After freeze, or at OPENED when this case's own partial freeze set the account RECOVERING (not another case's).
      const ownFreeze = c.recovery.step !== 'OPENED' || (cur.state === 'RECOVERING' && cur.recoveryCaseId === c.caseId);
      if (name === 'close_false_positive' && ownFreeze) {
        identity = await this.identities.setRecoveryState(c.sellerId, { state: 'ACTIVE', lockReason: null, recoveryCaseId: null }, at);
      }
      const labels = name === 'close_false_positive' ? await this._labelActions(c, 'benign', actor) : { status: 'none', count: 0, reason: 'aborted' };
      return {
        recoveryPatch: { close: { at, outcome, reasonCode, holdsReleased: released.length }, labels },
        codes: [reasonCode],
        summary: { reasonCode, holdsReleased: released.length, labelsWritten: labels.count },
        notify: identity ? [{ kind: 'recovery_complete', sourceRef: `${c.caseId}:close`, caseId: c.caseId, identity, at, watch: false, recipient }] : []
      };
    }, { sensitive });
  }

  /** Admin list (newest first; createdAt bounded in the query). */
  listCases({ sinceIso, status = null, limit = 200 }) { return this.cases.list({ sinceIso, status, limit }); }

  /** Admin detail: the case, the identity (the route masks it), the case's holds (by case, R10c), its notifications and
   *  the ato_lock appeals routed to it (status fields only). F-m5: appeals are read by seller AND caseId, exhaustively
   *  (no limit that could drop the case's own appeals). A missing 024 / 021 table degrades to []. */
  async detail(caseId) {
    const c = await this._load(caseId);
    const soft = (p) => p.catch((err) => (isMissingTableNamed(err, DETAIL_SOFT_TABLES) ? [] : Promise.reject(err)));
    const [identity, holds, notifications, appeals] = await Promise.all([
      this.identities.get(c.sellerId), this.holds.listByCase(c.caseId),
      this.notifications ? soft(this.notifications.listByCase(c.caseId, 200)) : Promise.resolve([]),
      soft(queryAllWhere(this.getDb(), 'safety_appeals', "data->>'sellerId' = ? AND data->>'caseId' = ?", [c.sellerId, c.caseId], (a) => a.sellerId === c.sellerId && a.caseId === c.caseId && a.targetType === 'ato_lock', 50)
        .then(rs => rs.sort((a, b) => String(b.filedAt).localeCompare(String(a.filedAt)))
          .map(a => ({ appealId: a.appealId, status: a.status, filedAt: a.filedAt, decidedAt: a.decidedAt ?? null, outcome: a.decision?.outcome ?? null }))))
    ]);
    return { c, identity, holds, notifications, appeals };
  }

  /** Backstop (wired by boot into the prevention hold sweeper): HELD case-bound holds whose case is missing or terminal are
   *  released (payout-holds releaseOrphanedCaseHolds), except while the account is still RECOVERING (an aborted case keeps
   *  its holds for the next case). Both readers throw on any read error: getCase returns null only when the row is
   *  confirmed absent (getById answered null), isRecovering never answers "no" for a failure; so a failing read releases
   *  nothing. Every released hold is audited (holdChangeAuditEvent, notifyAudit: never awaited) and counted as it is written. */
  async releaseOrphanedHolds() {
    const at = this._now();
    const getCase = async (caseId) => rowData(await this.getDb().getById('cases', 'case_id', caseId));
    const isRecovering = async (sellerId) => (await this.identities.get(sellerId))?.state === 'RECOVERING';
    // Each release is audited and counted the moment it is written (a later failure in the sweep is rethrown without losing
    // them); each case's holds are released under the per-case step lock, so a concurrent step is never raced.
    const onReleased = (h) => { this.stats.backstopReleased++; this._auditHold(h, BACKSTOP_ACTOR); };
    return this.holds.releaseOrphanedCaseHolds({ getCase, atIso: at, isRecovering, lock: (caseId, fn) => this._lock(caseId, fn), onReleased });
  }

  status() { return { ...this.stats, verifier: this.verifier ? (this.verifier.kind ?? 'present') : 'none' }; }
}

/** Production wiring over the database factory. */
export function createRecoveryService({ getDb, notifier = null, verifier = null, getAudit = () => null, getLabelStore = () => null, config = RECOVERY_CONFIG, clock = Date.now, log, notifications = null }) {
  const opts = { getDb, accountField: ACCOUNT_FIELD };
  return new RecoveryService({
    getDb, cases: new RecoveryCaseStore({ getDb }), identities: new IdentityStore({ getDb }), sessions: new SessionStore(opts), devices: new DeviceStore(opts),
    journal: new ChangeJournal({ ...opts, actors: JOURNAL_ACTORS }), events: new EventStore(opts), holds: new PayoutHoldStore({ getDb, clock }),
    chains: new KillChainStore(opts), actions: new ActionStore({ getDb }), notifications: notifications ?? new NotificationStore({ getDb }), notifier, verifier, getAudit, getLabelStore, config, clock, ...(log ? { log } : {})
  });
}
