// backend/services/ato/executor.js
/**
 * ATO action executor (spec §7; plan ATO-2 rulings 7, 8, 10, 11). For one fired rule on one event it reads the policy's
 * mode and version from the policy registry and does exactly what the mode says:
 *   shadow -> would_have (record only) | flag -> flagged (record + audit alert) | escalate -> case_opened (analyst case
 *   with the recommended action) | block -> applied for STEP_UP (challenge), REVOKE_SESSION (session revoked) and
 *   PAYOUT_HOLD (72 h hold in ato_payout_holds; the payouts table is never touched).
 * TS-ATO-LOCK is never automatic, at ANY mode: at escalate AND block it opens a CRITICAL analyst case; no account state
 * changes. Step-up side effects (StepUpService mutates the live session) happen ONLY when the mode applies the action
 * (block); shadow/flag/escalate keep the would-have action in the action record alone. A created challenge notifies the
 * seller (notifier.onStepUpIssued); would-have records never notify.
 * No registry -> shadow (reason registry_unavailable); kill switch on, no controls (null) while a registry is present, or
 * controls that cannot be read -> shadow (reason kill_switch): the executor never applies without a readable mode and a
 * readable, off kill switch (controller ruling, Task 7 re-review: production passes the real SafetyControls). draft/retired -> nothing; an unknown mode -> would_have (reason unknown_mode).
 * Action ids are a hash of (policyId, dedupe key, outcome unless would-have): idempotent under re-delivery and one action
 * per session / payout / chain per outcome (final fix m4, re-review R1); the chain is identified by its stable key (final fix m5). Every record carries policyId, mode, policy version, score, weightsVersion, kill-chain stage and version and
 * reason codes, plus ids — no PII. Never throws: a failure is counted and logged by code. Audit (R8): individual
 * notifyAudit entries (never awaited, failure-isolated) for flagged, case_opened, applied and hold changes; shadow
 * records roll up (counts per policy) every 5 min or 200 records. Never consults ground truth.
 */
import { createHash } from 'crypto';
import { notifyAudit } from '../../agents/core/safety/governance/notify.js';
import { MODE_RANK } from '../../agents/core/safety/policy-registry.js';
import { ACCOUNT_FIELD, ACCOUNT_SECURITY_CASE_TYPE, OUTCOMES, errorCode } from './constants.js';
import { reasonCode } from './decide.js';
import { holdChangeAuditEvent } from './payout-holds.js';
import { KILL_CHAIN_CONFIG } from './kill-chain.js';
import { ATO_POLICY_IDS } from './policies/ato-pack.js';

const TABLE = 'ato_actions';
const PK = 'action_id';
/** The action outcomes are defined once in constants.js (ruling m4 / F5); re-exported for existing importers. */
export { OUTCOMES };
const STAT_OF = Object.freeze(Object.fromEntries(OUTCOMES.map(o => [o, { would_have: 'wouldHave', flagged: 'flagged', case_opened: 'casesOpened', applied: 'applied' }[o]])));
const AUDIT_TYPE_OF = Object.freeze({ flagged: 'account_security.action_flagged', case_opened: 'account_security.case_opened', applied: 'account_security.action_applied' });
export const ROLLUP_EVERY_MS = 300000;
export const ROLLUP_MAX = 200;
export const CASE_TYPE = ACCOUNT_SECURITY_CASE_TYPE;
export const CASE_CHECKPOINT = 'ATO_ACTION';
const ACTOR = 'ato-prevention';
// H1: no key may contain "session" — the phase e audit sanitiser drops any such key.
const ROLLUP_KEYS = Object.freeze({ [ATO_POLICY_IDS.STEP_UP]: 'stepUp', [ATO_POLICY_IDS.REVOKE_SESSION]: 'revoke', [ATO_POLICY_IDS.PAYOUT_HOLD]: 'payoutHold', [ATO_POLICY_IDS.LOCK]: 'lock' });
const hash = (s, n) => createHash('sha256').update(s).digest('hex').slice(0, n);
export const actionIdFor = (policyId, key) => `ACT-${hash(`${policyId}:${key}`, 20)}`;

/** The dedupe key of one action: per session (step-up, revoke), per payout event (hold) or per chain (lock). The chain
 *  is identified by its stable key (first-seen startedAt, final fix m5); startedAt is the fallback for older callers. */
export function dedupeKeyFor(action, { eventId, sessionId = null, sellerId = null, chainKey = null, chainStartedAt = null }) {
  if (action === 'STEP_UP' || action === 'REVOKE_SESSION') return `session:${sessionId ?? eventId}`;
  if (action === 'PAYOUT_HOLD') return `event:${eventId}`;
  return `chain:${sellerId}:${chainKey ?? chainStartedAt ?? eventId}`;
}

/** The outcome a mode produces for an action (TS-ATO-LOCK is never automatic: block opens a case, like escalate). */
export const outcomeFor = (mode, action) => (mode === 'shadow' ? 'would_have' : mode === 'flag' ? 'flagged'
  : mode === 'escalate' || (mode === 'block' && action === 'LOCK') ? 'case_opened' : mode === 'block' ? 'applied' : 'would_have');

/** Final fix m4 / re-review R1: dedupe is per outcome. A would-have keeps the plain key (existing ids unchanged); any
 *  other outcome adds it, so a shadow record never suppresses the first flagged / case / applied action after a
 *  promotion, each outcome still happens once per session / payout / chain, and a LOCK promoted escalate -> block
 *  (case_opened both times) never opens a second CRITICAL case for the same chain. */
export const outcomeScopedKey = (key, outcome) => (outcome === 'would_have' ? key : `${key}|outcome:${outcome}`);

export class ActionExecutor {
  constructor({ getDb, getRegistry = () => null, getAudit = () => null, getControls = () => null, stepUp = null, sessions = null, identities = null, holds = null, clock = Date.now, log = (m) => console.warn(m), onChallengeIssued = null, notifier = null }) {
    Object.assign(this, { getDb, getRegistry, getAudit, getControls, stepUp, sessions, identities, holds, clock, log, onChallengeIssued, notifier });
    this.stats = { decided: 0, wouldHave: 0, flagged: 0, casesOpened: 0, applied: 0, deduped: 0, policyOff: 0, failed: 0, lastFailureCode: null, auditFailed: 0, notifyFailed: 0 };
    this.rollup = { counts: {}, total: 0, since: null };
  }

  _now() { return new Date(this.clock()).toISOString(); }

  _mode(policyId) {
    const reg = this.getRegistry?.() ?? null;
    if (!reg) return { mode: 'shadow', version: null, fallback: 'registry_unavailable' };
    const p = reg.get(policyId);
    if (!p) return { mode: 'shadow', version: null, fallback: 'policy_not_registered' };
    const version = p.version ?? null;
    if (p.mode === 'draft' || p.mode === 'retired') return { mode: p.mode, version, fallback: null };
    if (this._killSwitchOn()) return { mode: 'shadow', version, fallback: 'kill_switch' };
    if (!Object.hasOwn(MODE_RANK, p.mode)) return { mode: 'shadow', version, fallback: 'unknown_mode' };
    return { mode: p.mode, version, fallback: null };
  }

  /** ATO-4: the resolved mode of any ATO policy (the same forced-shadow fallbacks as an action), for the model blend. */
  modeOf(policyId) { return this._mode(policyId); }

  /** Final fix m7: the kill-switch reading the executor acts on (true = everything forced to shadow), for /status. */
  killSwitchOn() { return this._killSwitchOn(); }

  /** Kill switch (phase a): every policy runs in shadow. Only consulted once a registry is present. No controls (null or
   *  undefined: safety not bootstrapped, or not wired) count as ON, as do controls that cannot be read (the getter throws,
   *  no isKillSwitchOn function, or it throws): fail safe (review T7 Minor 6; controller ruling, Task 7 re-review). */
  _killSwitchOn() {
    try {
      const controls = this.getControls?.() ?? null;
      if (controls === null) return true;
      if (typeof controls.isKillSwitchOn !== 'function') return true;
      return controls.isKillSwitchOn() !== false;
    } catch {
      return true;
    }
  }

  async execute({ rule, event, decision }) {
    try {
      return await this._execute(rule, event, decision);
    } catch (err) {
      this.stats.failed++;
      this.stats.lastFailureCode = errorCode(err);
      this.log(`[ato] action ${rule?.policyId} failed for ${event?.eventId}: ${errorCode(err)}`);
      return null;
    }
  }

  async _execute(rule, event, d) {
    const { mode, version, fallback } = this._mode(rule.policyId);
    if (mode === 'draft' || mode === 'retired') { this.stats.policyOff++; return null; }
    const sellerId = event[ACCOUNT_FIELD];
    const key = dedupeKeyFor(rule.action, { eventId: event.eventId, sessionId: event.sessionId ?? null, sellerId, chainKey: d.chain?.key ?? null, chainStartedAt: d.chain?.startedAt ?? null });
    const actionId = actionIdFor(rule.policyId, outcomeScopedKey(key, outcomeFor(mode, rule.action)));
    const db = this.getDb();
    if (await db.getById(TABLE, PK, actionId)) { this.stats.deduped++; return null; }
    const record = {
      actionId, policyId: rule.policyId, policyVersion: version, mode, action: rule.action, outcome: null,
      [ACCOUNT_FIELD]: sellerId, sessionId: event.sessionId ?? null, eventId: event.eventId, eventType: event.type,
      score: d.score, effectiveBand: d.effectiveBand, chainScore: d.chain?.score ?? 0, killChainStage: d.chain?.stage ?? 'NONE',
      killChainVersion: d.chain?.version ?? KILL_CHAIN_CONFIG.version, weightsVersion: d.weightsVersion ?? null, watchVersion: d.watchVersion ?? null, model: d.model ?? null,
      campaignVersion: d.campaignVersion ?? null, campaignHits: Array.isArray(d.campaignHits) ? [...d.campaignHits] : [],
      reasonCodes: [...(d.reasonCodes || []).map(reasonCode), ...(fallback ? [fallback] : [])],
      agentReview: d.agentReview ?? null, caseId: null, holdId: null, challengeId: null,
      ts: event.ts, decidedAt: this._now(), runId: event.runId ?? null, simulated: event.simulated === true
    };
    const deferred = [];   // audit entries that must follow the action record (emitted only once it is written)
    if (mode === 'shadow') record.outcome = 'would_have';
    else if (mode === 'flag') record.outcome = 'flagged';
    else if (mode === 'escalate' || (mode === 'block' && rule.action === 'LOCK')) {
      if (rule.action === 'LOCK') record.reasonCodes.push('lock_never_automatic');
      record.outcome = 'case_opened';
      record.caseId = await this._openCase(record);
    } else if (mode === 'block') {
      record.outcome = 'applied';
      await this._apply(record, event, deferred);
    }
    if (!OUTCOMES.includes(record.outcome)) throw Object.assign(new Error('invalid outcome'), { code: 'invalid_outcome' });
    await db.insert(TABLE, PK, actionId, record);
    this.stats.decided++;
    this.stats[STAT_OF[record.outcome]]++;
    for (const fn of deferred) fn();
    this._audit(record);
    return record;
  }

  async _openCase(record) {
    const db = this.getDb();
    const caseId = `CASE-ATO-${hash(`case:${record.actionId}`, 12).toUpperCase()}`;
    if (!(await db.getById('cases', 'case_id', caseId))) {
      await db.insert('cases', 'case_id', caseId, {
        caseId, type: CASE_TYPE, checkpoint: CASE_CHECKPOINT,
        priority: record.action === 'LOCK' ? 'CRITICAL' : record.effectiveBand === 'high' ? 'HIGH' : 'MEDIUM',
        status: 'OPEN', [ACCOUNT_FIELD]: record[ACCOUNT_FIELD], entityId: record.eventId, entityType: 'AUTH_EVENT',
        decision: record.action, recommendedAction: record.action, riskScore: record.score, reasoning: record.reasonCodes.join(', '),
        reasonCodes: [...record.reasonCodes], agentId: 'ATO_PREVENTION', policyId: record.policyId, policyVersion: record.policyVersion,
        actionId: record.actionId, mode: record.mode, effectiveBand: record.effectiveBand, killChainStage: record.killChainStage,
        killChainVersion: record.killChainVersion, weightsVersion: record.weightsVersion, runId: record.runId, simulated: record.simulated,
        createdAt: record.decidedAt
      });
    }
    return caseId;
  }

  /** Plan ATO-3 ruling 13: the seller hears about a step-up only when a challenge was actually issued (block mode). */
  _notifyStepUp(challenge, identity) {
    try { this.notifier?.onStepUpIssued?.({ challenge, identity }); } catch { this.stats.notifyFailed++; }
  }

  async _apply(record, event, deferred) {
    const sellerId = record[ACCOUNT_FIELD];
    if (record.action === 'STEP_UP') {
      const identity = await this.identities.get(sellerId);
      const method = identity?.mfa?.enabled && identity.mfa.method ? identity.mfa.method : 'sms';
      const { challenge, created } = await this.stepUp.issue({ accountId: sellerId, sessionId: record.sessionId, eventId: record.eventId, method, ts: event.ts, runId: record.runId, simulated: record.simulated });
      record.challengeId = challenge.challengeId;
      if (created) this._notifyStepUp(challenge, identity);
      if (created && this.onChallengeIssued) {
        try { await this.onChallengeIssued(challenge); } catch (err) { record.reasonCodes.push(reasonCode(`responder_error_${errorCode(err)}`)); }
      }
    } else if (record.action === 'REVOKE_SESSION') {
      const s = await this.sessions.get(record.sessionId);
      if (s && s.status !== 'REVOKED') await this.sessions.save({ ...s, status: 'REVOKED', revokedReason: 'ato_policy', revokedAt: event.ts });
    } else if (record.action === 'PAYOUT_HOLD') {
      const { hold, created } = await this.holds.create({
        sellerId, eventId: record.eventId, amount: event.amount, ts: event.ts, runId: record.runId, simulated: record.simulated,
        actionId: record.actionId, policyId: record.policyId, policyVersion: record.policyVersion, mode: record.mode, score: record.score,
        weightsVersion: record.weightsVersion, killChainStage: record.killChainStage, killChainVersion: record.killChainVersion, reasonCodes: record.reasonCodes
      });
      record.holdId = hold.holdId;
      if (created) deferred.push(() => this._notify('account_security.payout_hold_changed', record, { ...this._summary(record), holdStatus: 'HELD' }, [record.actionId, hold.holdId]));
    } else {
      throw Object.assign(new Error('action is not automatic'), { code: 'action_not_automatic' });
    }
  }

  _summary(r) {
    return { policyId: r.policyId, policyVersion: r.policyVersion, mode: r.mode, action: r.action, outcome: r.outcome, score: r.score, effectiveBand: r.effectiveBand, chainScore: r.chainScore, stage: r.killChainStage, killChainVersion: r.killChainVersion, weightsVersion: r.weightsVersion, reasonCodes: [...r.reasonCodes] };
  }

  /** The audit object, resolved inside a try: a throwing getter never reaches the action path (review T7 Minor 1). Audit
   *  failures are counted in stats.auditFailed, never in stats.failed, and never change a written action's outcome. */
  _auditor() {
    try {
      return this.getAudit?.() ?? null;
    } catch {
      this.stats.auditFailed++;
      return undefined;
    }
  }

  _emit(event) {
    const audit = this._auditor();
    if (audit === undefined) return;
    if (!audit || typeof audit.record !== 'function') return;
    // notifyAudit swallows synchronous throws and rejections; wrap record() so both are counted as audit failures.
    const stats = this.stats;
    notifyAudit({
      record: (e) => {
        let pending;
        try { pending = audit.record(e); } catch (err) { stats.auditFailed++; throw err; }
        if (pending && typeof pending.then === 'function') return pending.then(undefined, (err) => { stats.auditFailed++; throw err; });
        return pending;
      }
    }, event);
  }

  _notify(type, record, summary, refs) {
    this._emit({ type, actor: ACTOR, subject: { kind: 'account', id: record[ACCOUNT_FIELD] }, summary, refs });
  }

  /** Audit for a hold that changed outside an action (sweeper expiry, analyst release/extension). Ids and codes only;
   *  never awaited (notifyAudit), failure-isolated like every other audit entry. */
  auditHoldChange(hold) {
    this._emit(holdChangeAuditEvent(hold, { actor: ACTOR }));
  }

  _audit(record) {
    if (record.outcome === 'would_have') { this._rollup(record); return; }
    this._notify(AUDIT_TYPE_OF[record.outcome], record, this._summary(record), [record.actionId, record.eventId, ...(record.caseId ? [record.caseId] : [])]);
  }

  _rollup(record) {
    if (this.rollup.since === null) this.rollup.since = this._now();
    const key = ROLLUP_KEYS[record.policyId];
    if (key) this.rollup.counts[key] = (this.rollup.counts[key] || 0) + 1;
    this.rollup.total++;
    if (this.rollup.total >= ROLLUP_MAX || this.clock() - Date.parse(this.rollup.since) >= ROLLUP_EVERY_MS) this.flushRollup();
  }

  /** Writes the pending would-have counts as one audit entry (counts only, no ids). Called on size/time and on stop. */
  flushRollup() {
    if (!this.rollup.total) return;
    const summary = { windowStart: this.rollup.since, windowEnd: this._now(), total: this.rollup.total, ...Object.fromEntries(Object.values(ROLLUP_KEYS).map(k => [k, this.rollup.counts[k] || 0])) };
    this.rollup = { counts: {}, total: 0, since: null };
    this._emit({ type: 'account_security.would_have_rollup', actor: ACTOR, subject: { kind: 'policy_pack', id: 'ato' }, summary, refs: [] });
  }

  status() { return { ...this.stats, rollupPending: this.rollup.total }; }
}
