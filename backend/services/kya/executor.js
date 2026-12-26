// backend/services/kya/executor.js
/**
 * KYA action executor (plan K2 Task 2). For each policy a verification fires it reads the policy's mode and version from the
 * safety registry and records what the mode says, in kya_actions and nowhere else:
 *   shadow -> would_have | flag -> flagged | escalate -> review_queued | block -> executed | draft, retired -> no row.
 * Forced shadow, with a fallback code on the row: no registry (registry_unavailable), an unreadable one (registry_unreadable),
 * a policy it does not hold (policy_not_registered), kill switch on or unreadable (kill_switch), an unknown mode (unknown_mode).
 * Modes and kill switch are read once per decision. Only an executed REFUSE or STEPUP changes the decision. RESTRICT is a
 * recommendation in every mode: at block it is review_queued, and the executor keeps only the actions store, so it could not
 * change an operator. One row per subject and policy (RESTRICT: per operator and UTC day); the first one stands and a
 * redelivery answers from it, whatever the mode is by then. Decisions run one at a time, because the store's put is an upsert,
 * each at most `timeoutMs`; a timed-out run starts no further write. A write that outlives the timeout can still land, so until
 * it settles its action is not decided again (action_write_pending: the caller retries). A stored row is always audited.
 */
import { notifyAudit } from '../../agents/core/safety/governance/notify.js';
import { MODE_RANK } from '../../agents/core/safety/policy-registry.js';
import { isIsoTs } from '../../agents/core/account-security/fields.js';
import { killSwitchOn } from '../ato/constants.js';
import { safeErrorCode } from './constants.js';
import { actionIdFor } from './ids.js';
import { createKeyedLock } from './keyed-lock.js';
import { KYA_POLICY_IDS as P } from './policies/kya-pack.js';
import { assertTimeoutMs, withTimeout } from './timeouts.js';

export const ROLLUP_EVERY_MS = 300000;
export const ROLLUP_MAX = 200;
export const DECIDE_TIMEOUT_MS = 10000;
const ACTOR = 'kya-verification';
const OUTCOME_OF = Object.freeze({ shadow: 'would_have', flag: 'flagged', escalate: 'review_queued', block: 'executed' });
const AUDIT_TYPE_OF = Object.freeze({ flagged: 'kya.action_flagged', review_queued: 'kya.review_queued', executed: 'kya.action_executed' });
const STAT_OF = Object.freeze({ would_have: 'wouldHave', flagged: 'flagged', review_queued: 'reviewQueued', executed: 'executed' });
const ROLLUP_KEYS = Object.freeze({ [P.REFUSE]: 'refuse', [P.STEPUP]: 'stepUp', [P.REVIEW]: 'review', [P.RESTRICT]: 'restrict' });
const isOff = (mode) => mode === 'draft' || mode === 'retired';
const fault = (code) => Object.assign(new Error(code), { code });

/** What happens to the checkout: refuse > confirm > duplicate (its reservation exists already; that does not say the
 *  purchase was submitted: the first answer, or its request row, may have been lost) > submit. */
function decisionOf(verification, actions) {
  const executed = (policyId) => actions.some(a => a.policyId === policyId && a.outcome === 'executed');
  if (executed(P.REFUSE)) return 'refuse';
  if (executed(P.STEPUP)) return 'confirm';
  return verification.codes.includes('reservation_existing') ? 'duplicate' : 'submit';
}

export class KyaExecutor {
  constructor({ stores, getRegistry = () => null, getControls = () => null, getAudit = () => null, clock = Date.now, log = (m) => console.warn(m), timeoutMs = DECIDE_TIMEOUT_MS }) {
    Object.assign(this, { actions: stores.actions, getRegistry, getControls, getAudit, clock, log, timeoutMs: assertTimeoutMs(timeoutMs) });
    this.stats = { decided: 0, wouldHave: 0, flagged: 0, reviewQueued: 0, executed: 0, deduped: 0, policyOff: 0, failed: 0, lastFailureCode: null, auditFailed: 0 };
    this.rollup = { counts: {}, total: 0, since: null };
    this._withLock = createKeyedLock();
    this._depth = 0;
    this.rollupsWritten = Promise.resolve();   // settles with the audit writes of every flush so far
    this._pending = new Map();   // action id -> its write, until that settles
  }

  _now() { return new Date(this.clock()).toISOString(); }

  _killSwitchOn() {
    try { return killSwitchOn(this.getControls?.() ?? null); } catch { return true; }
  }

  /** policyId -> { mode, version, fallback }, from one reading of the registry and at most one of the kill switch. */
  _snapshot() {
    const shadow = (fallback, version = null) => ({ mode: 'shadow', version, fallback });
    const all = (fallback) => Object.fromEntries(Object.values(P).map(id => [id, shadow(fallback)]));
    let registry;
    try { registry = this.getRegistry?.() ?? null; } catch { return all('registry_unreadable'); }
    if (!registry) return all('registry_unavailable');
    let killSwitch;
    const resolve = (policyId) => {
      let policy;
      try { policy = registry.get(policyId); } catch { return shadow('registry_unreadable'); }
      if (!policy) return shadow('policy_not_registered');
      const { mode, version = null } = policy;
      if (isOff(mode)) return { mode, version, fallback: null };
      killSwitch ??= this._killSwitchOn();
      if (killSwitch) return shadow('kill_switch', version);
      return typeof mode === 'string' && Object.hasOwn(MODE_RANK, mode) ? { mode, version, fallback: null } : shadow('unknown_mode', version);
    };
    return Object.fromEntries(Object.values(P).map(id => [id, resolve(id)]));
  }

  /** `picked` as selectKyaActions returns it (`late`: fired by a later assessment, plan K5) -> { actions, decision }, the stored row of an earlier decision included (for
   *  RESTRICT it can belong to another checkout of that day). Never throws: { failed: code } means not everything is stored,
   *  so the caller writes no verification row and tries again. */
  async decide(args) {
    this._depth++;
    const ctx = { aborted: false };
    try {
      return await this._withLock('decide', async () => {
        try { return await withTimeout(this._decide(args, ctx), this.timeoutMs, 'decide_timeout'); } catch (err) { ctx.aborted = true; return this._failed(err); }
      });
    } finally { this._depth--; }
  }

  async _decide(args, ctx) {
    const { verification, picked } = args ?? {};
    if (!verification || !Array.isArray(verification.codes) || !isIsoTs(verification.ts) || !Array.isArray(picked)) throw fault('decide_input_invalid');
    const modes = this._snapshot();
    const actions = [];
    for (const item of picked) {
      const row = await this._one(verification, item, modes, ctx);
      if (row) actions.push(row);
    }
    return { actions, decision: decisionOf(verification, actions) };
  }

  async _one(v, item, modes, ctx) {
    if (!Object.hasOwn(modes, item.policyId)) throw fault('policy_unknown');
    const restrict = item.policyId === P.RESTRICT;
    if (!item.subjectId) throw fault('id_seed_invalid');
    const actionId = actionIdFor(restrict ? `${item.subjectId}:${v.ts.slice(0, 10)}` : item.subjectId, item.policyId);
    this._guard(ctx);
    if (this._pending.has(actionId)) throw fault('action_write_pending');
    const stored = await this.actions.get(actionId);
    if (stored) { this.stats.deduped++; return stored; }
    const { mode, version, fallback } = modes[item.policyId];
    if (isOff(mode)) { this.stats.policyOff++; return null; }
    this._guard(ctx);
    const outcome = restrict && mode === 'block' ? 'review_queued' : OUTCOME_OF[mode];
    const row = await this._put({
      actionId, verificationId: v.verificationId, checkoutId: v.checkoutId, subjectKind: item.subjectKind, subjectId: item.subjectId, policyId: item.policyId, policyVersion: version,
      mode, fallback, action: item.action, outcome, reasonCodes: [...item.reasonCodes], ...(item.late ? { late: true } : {}), ts: v.ts, createdAt: this._now(), runId: v.runId ?? null, simulated: v.simulated === true
    });
    this.stats.decided++;
    this.stats[STAT_OF[outcome]]++;
    this._audit(row);
    return row;
  }

  async _put(row) {
    const write = this.actions.put(row);
    this._pending.set(row.actionId, write);
    try { return await write; } finally { this._pending.delete(row.actionId); }
  }

  _guard(ctx) { if (ctx.aborted) throw fault('decide_timeout'); }

  /** A code only, never the message: it may hold a value. */
  _failed(err) {
    const code = safeErrorCode(err);
    this.stats.failed++;
    this.stats.lastFailureCode = code;
    try { this.log(`[kya] action decision failed: ${code}`); } catch { /* a logger never breaks a decision */ }
    return { failed: code };
  }

  /** notifyAudit never waits and swallows errors; failures are counted here. Returns the write (never rejects), or undefined. */
  _emit(event) {
    let audit;
    try { audit = this.getAudit?.() ?? null; } catch { this.stats.auditFailed++; return undefined; }
    if (typeof audit?.record !== 'function') return undefined;
    let written;
    const record = (e) => { written = (async () => { try { return await audit.record(e); } catch { this.stats.auditFailed++; return null; } })(); return written; };
    notifyAudit({ record }, event);
    return written;
  }

  _audit(row) {
    if (row.outcome === 'would_have') { this._count(row.policyId); return; }
    const { policyId, policyVersion, mode, action, outcome, reasonCodes } = row;
    this._emit({ type: AUDIT_TYPE_OF[outcome], actor: ACTOR, subject: { kind: row.subjectKind, id: row.subjectId }, summary: { policyId, policyVersion, mode, action, outcome, reasonCodes: [...reasonCodes] }, refs: [row.actionId, row.verificationId].filter(Boolean) });   // a recommendation of the reputation has no verification
  }

  _count(policyId) {
    this.rollup.since ??= this._now();
    const key = ROLLUP_KEYS[policyId];
    this.rollup.counts[key] = (this.rollup.counts[key] ?? 0) + 1;
    this.rollup.total++;
    if (this.rollup.total >= ROLLUP_MAX || this.clock() - Date.parse(this.rollup.since) >= ROLLUP_EVERY_MS) this.flushRollup();
  }

  /** One audit entry with the pending would-have counts (no ids). Also for the owner's timer and at stop. The returned promise
   *  never rejects and settles when this and every earlier rollup is written, or has failed and was counted. */
  flushRollup() {
    const { counts, total, since } = this.rollup;
    if (!total) return this.rollupsWritten;
    this.rollup = { counts: {}, total: 0, since: null };
    const summary = { windowStart: since, windowEnd: this._now(), total, ...Object.fromEntries(Object.values(ROLLUP_KEYS).map(k => [k, counts[k] ?? 0])) };
    const written = this._emit({ type: 'kya.would_have_rollup', actor: ACTOR, subject: { kind: 'policy_pack', id: 'kya' }, summary, refs: [] });
    this.rollupsWritten = Promise.all([this.rollupsWritten, written]).then(() => {});
    return this.rollupsWritten;
  }

  status() { return { ...this.stats, rollupPending: this.rollup.total, queueDepth: this._depth }; }
}
