// backend/services/payments/executor.js
/**
 * Payments action executor (spec §6; plan P2 rulings 3-8, 11; R2). For each action a checkout fires it reads the policy's
 * mode and version from the registry and does exactly what the mode says:
 *   shadow -> would_have (record only; a velocity hold also places a would_have hold) | flag -> flagged (record + audit)
 *   | escalate -> review_queued (record, derived state review_required, audit; no case-queue write in P2)
 *   | block -> executed (record with the action's prevention state; a velocity hold places an executed hold) | draft/retired -> nothing.
 * Forced shadow: no registry (registry_unavailable), an unreadable registry (registry_unreadable), a missing policy
 * (policy_not_registered), kill switch on / null or unreadable controls while a registry is present (kill_switch); an unknown
 * mode records would_have (unknown_mode). "Executed" changes payments tables only: the executor writes pay_actions and
 * pay_holds and nothing else (no checkout row, no case, no risk event, no processor; ruling 4). One row per (checkout,
 * policy): first decision wins (ruling 6); decide and settleLiability run one at a time per executor, so concurrent
 * deliveries never double-write a row or place a second active hold on a target. Every row carries the liability carrier
 * under the 3-D Secure liability shift and the amount at risk; rows decided before the issuer result are 'pending' and
 * settled once by settleLiability (ruling 5). Fail safe on the core's null / false returns: an unpriceable amount records
 * amount_invalid, an unusable hold instant or ttl places no hold (hold_invalid_<kind>), an unknown issuer decision stays
 * pending. Rows carry the checkout id and codes only: no account, merchant, card, device, IP, BIN or last-4 value. Never throws.
 */
import { notifyAudit } from '../../agents/core/safety/governance/notify.js';
import { MODE_RANK } from '../../agents/core/safety/policy-registry.js';
import { HOLD_KINDS, PREVENTION_STATE_OF, outcomeFor, liabilityOf, centsOf, usdOf, selectActions, holdActive } from '../../agents/core/payment-risk/actions.js';
import { PARAMS } from '../../agents/core/payment-risk/features.js';
import { killSwitchOn } from '../ato/constants.js';
import { errorCode } from './constants.js';
import { POLICY_BY_ACTION, PAYMENTS_POLICY_IDS as P } from './policies/payments-pack.js';
import { ACTIONS_CONFIG } from './actions-config.js';
import { ActionStore, HoldStore, actionIdFor } from './action-store.js';

export const ROLLUP_EVERY_MS = 300000;
export const ROLLUP_MAX = 200;
const ACTOR = 'payments-prevention';
const AUDIT_TYPE_OF = Object.freeze({ flagged: 'payments.action_flagged', review_queued: 'payments.review_queued', executed: 'payments.action_executed' });
const STAT_OF = Object.freeze({ would_have: 'wouldHave', flagged: 'flagged', review_queued: 'reviewQueued', executed: 'executed' });
const ROLLUP_KEYS = Object.freeze({ [P.THREE_DS]: 'threeDs', [P.DECLINE]: 'decline', [P.VELOCITY_HOLD]: 'velocityHold', [P.REVIEW]: 'review' });
/** The stored value each hold kind targets (ruling 8): keyed card fingerprint, keyed device key, or the BIN. */
const HOLD_TARGET = Object.freeze({ card: (c) => c.cardFingerprint ?? null, device: (c) => c.deviceKey ?? null, bin: (c) => c.bin ?? null });
const invalid = (code) => Object.assign(new Error(code), { code });

export class PaymentsExecutor {
  constructor({ getDb, getRegistry = () => null, getControls = () => null, getAudit = () => null, config = ACTIONS_CONFIG, clock = Date.now, log = (m) => console.warn(m) }) {
    Object.assign(this, { getDb, getRegistry, getControls, getAudit, config, clock, log });
    this.actions = new ActionStore({ getDb });
    this.holds = new HoldStore({ getDb });
    this.stats = { decided: 0, wouldHave: 0, flagged: 0, reviewQueued: 0, executed: 0, deduped: 0, policyOff: 0, failed: 0, lastFailureCode: null, holdsPlaced: 0, holdsExisting: 0, heldMatches: 0, liabilitySettled: 0, liabilityConflicts: 0, auditFailed: 0 };
    this.rollup = { counts: {}, total: 0, since: null };
    this._queue = Promise.resolve();
  }

  _now() { return new Date(this.clock()).toISOString(); }

  /** One decision or settle at a time: the get-then-put idempotency check and the one-active-hold rule hold under
   *  concurrent deliveries (db_ops.insert is an upsert, so a lost race would otherwise overwrite the first decision). */
  _serial(fn) {
    const run = this._queue.then(fn);
    this._queue = run.then(() => {}, () => {});
    return run;
  }

  /** Kill switch: null/undefined controls, a throwing getter, or a missing/throwing/non-false isKillSwitchOn count as ON. */
  _killSwitchOn() {
    let controls;
    try { controls = this.getControls?.() ?? null; } catch { return true; }
    return killSwitchOn(controls);
  }
  killSwitchOn() { return this._killSwitchOn(); }

  _mode(policyId) {
    let reg;
    try { reg = this.getRegistry?.() ?? null; } catch { return { mode: 'shadow', version: null, fallback: 'registry_unreadable' }; }
    if (!reg) return { mode: 'shadow', version: null, fallback: 'registry_unavailable' };
    let p;
    try { p = reg.get(policyId); } catch { return { mode: 'shadow', version: null, fallback: 'registry_unreadable' }; }
    if (!p) return { mode: 'shadow', version: null, fallback: 'policy_not_registered' };
    const version = p.version ?? null;
    if (p.mode === 'draft' || p.mode === 'retired') return { mode: p.mode, version, fallback: null };
    if (this._killSwitchOn()) return { mode: 'shadow', version, fallback: 'kill_switch' };
    if (typeof p.mode !== 'string' || !Object.hasOwn(MODE_RANK, p.mode)) return { mode: 'shadow', version, fallback: 'unknown_mode' };
    return { mode: p.mode, version, fallback: null };
  }
  modeOf(policyId) { return this._mode(policyId); }

  /** Logs the checkout id and an error code only (never the message: no identity values, no secrets). */
  _fail(checkoutId, err) {
    this.stats.failed++;
    this.stats.lastFailureCode = errorCode(err);
    const id = typeof checkoutId === 'string' && checkoutId ? checkoutId : 'a checkout';
    this.log(`[payments] prevention failed for ${id}: ${errorCode(err)}`);
  }

  /** Pass 1 (basis deterministic, raw features in memory) or pass 2 (basis agent_raise, raw null). Never throws. */
  decide(args) { return this._serial(() => this._decide(args)); }

  async _decide(args) {
    let checkoutId = null;
    try {
      const { checkout, score, band, basis = 'deterministic', raw = null } = args || {};
      checkoutId = checkout?.checkoutId ?? null;
      if (!checkout || typeof checkout.checkoutId !== 'string' || !checkout.checkoutId) throw invalid('checkout_invalid');
      const picked = selectActions({ band, amount: checkout.amount, raw }, this.config).map(p => ({ ...p, reasonCodes: [...p.reasonCodes], holds: [...p.holds] }));
      if (basis === 'deterministic') await this._matchHolds(checkout, picked);
      const out = [];
      for (const item of picked) {
        const rec = await this._one(checkout, score, band, basis, item);
        if (rec) out.push(rec);
      }
      return out;
    } catch (err) {
      this._fail(checkoutId, err);
      return [];
    }
  }

  /** A checkout touching an active hold of the velocity policy's class gets (or extends) its velocity-hold action (ruling 8).
   *  Only shadow (would_have holds) and block (executed holds) match: flag / escalate place no holds and match none (A7). */
  async _matchHolds(checkout, picked) {
    const { mode } = this._mode(POLICY_BY_ACTION.velocity_hold);
    if (mode !== 'shadow' && mode !== 'block') return;
    const outcome = mode === 'block' ? 'executed' : 'would_have';
    const heldBy = [];
    for (const kind of HOLD_KINDS) {
      const active = await this.holds.activeFor({ kind, targetRef: HOLD_TARGET[kind](checkout), ts: checkout.ts, outcome });
      for (const h of active) if (holdActive(h, { ts: checkout.ts, amount: checkout.amount, smallAmount: PARAMS.smallAmount })) heldBy.push({ holdId: h.holdId, kind });
    }
    if (!heldBy.length) return;
    this.stats.heldMatches++;
    let item = picked.find(p => p.action === 'velocity_hold');
    if (!item) { item = { ruleId: 'velocity_hold', action: 'velocity_hold', reasonCodes: [], holds: [] }; picked.push(item); }
    item.heldBy = heldBy;
    for (const kind of [...new Set(heldBy.map(h => h.kind))]) item.reasonCodes.push(`held_target_${kind}`);
  }

  async _one(checkout, score, band, basis, item) {
    const policyId = POLICY_BY_ACTION[item.action];
    const { mode, version, fallback } = this._mode(policyId);
    if (mode === 'draft' || mode === 'retired') { this.stats.policyOff++; return null; }
    const actionId = actionIdFor(policyId, checkout.checkoutId);
    if (await this.actions.get(actionId)) { this.stats.deduped++; return null; }
    const outcome = outcomeFor(mode);
    const cents = centsOf(checkout.amount);
    const liability = liabilityOf(checkout.issuer ?? null);
    const pending = liability.carrier === 'pending';
    const record = {
      actionId, checkoutId: checkout.checkoutId, policyId, policyVersion: version, mode, action: item.action, outcome, wouldHave: outcome === 'would_have',
      basis, band, deterministicBand: score?.band ?? null, score: Number.isFinite(score?.value) ? score.value : null, weightsVersion: score?.weightsVersion ?? null,
      actionsVersion: this.config.version, amountAtRisk: usdOf(cents), currency: 'USD',
      liability: { ...liability, issuerEventId: pending ? null : checkout.issuer?.eventId ?? null, settledAt: pending ? null : this._now() },
      preventionState: outcome === 'executed' ? PREVENTION_STATE_OF[item.action] : outcome === 'review_queued' ? 'review_required' : null,
      holds: [], heldBy: [...(item.heldBy || [])],
      reasonCodes: [...item.reasonCodes, ...(cents === null ? ['amount_invalid'] : []), ...(fallback ? [fallback] : [])],
      ts: checkout.ts ?? null, decidedAt: this._now(), runId: checkout.runId ?? null, simulated: checkout.simulated === true
    };
    if (item.action === 'velocity_hold' && (outcome === 'would_have' || outcome === 'executed')) await this._placeHolds(record, checkout, item, outcome);
    await this.actions.put(record);
    this.stats.decided++;
    this.stats[STAT_OF[outcome]]++;
    this._audit(record);
    return record;
  }

  async _placeHolds(record, checkout, item, outcome) {
    for (const h of item.holds || []) {
      const ref = HOLD_TARGET[h.kind](checkout);
      if (!ref) { record.reasonCodes.push(`hold_target_missing_${h.kind}`); continue; }
      const active = await this.holds.activeFor({ kind: h.kind, targetRef: ref, ts: checkout.ts, outcome });
      if (active.length) {
        this.stats.holdsExisting++;
        record.holds.push({ holdId: active[0].holdId, kind: h.kind, expiresAt: active[0].expiresAt, existing: true });
        continue;
      }
      const placed = await this.holds.place({ kind: h.kind, targetRef: ref, outcome, ttlMinutes: h.ttlMinutes, smallAmountOnly: h.smallAmountOnly, heldAt: checkout.ts, actionId: record.actionId, policyId: record.policyId, checkoutId: record.checkoutId, actionsVersion: record.actionsVersion, runId: record.runId, simulated: record.simulated });
      if (!placed.hold) { record.reasonCodes.push(`hold_invalid_${h.kind}`); continue; }   // no hold rather than a mis-boxed one
      if (placed.created) this.stats.holdsPlaced++;
      record.holds.push({ holdId: placed.hold.holdId, kind: h.kind, expiresAt: placed.hold.expiresAt, existing: !placed.created });
    }
  }

  /** Settles every 'pending' liability of a checkout from its merged issuer result, once (ruling 5). An issuer result
   *  the core cannot price (unknown decision) settles nothing. Never throws. */
  settleLiability(checkout) { return this._serial(() => this._settle(checkout)); }

  async _settle(checkout) {
    try {
      const issuer = checkout?.issuer;
      if (!issuer || typeof checkout.checkoutId !== 'string' || !checkout.checkoutId) return 0;
      const liability = liabilityOf(issuer);
      if (liability.carrier === 'pending') return 0;
      let n = 0;
      for (const r of await this.actions.listByCheckout(checkout.checkoutId)) {
        if (r.liability?.carrier !== 'pending') {
          if (r.liability?.issuerEventId && issuer.eventId && r.liability.issuerEventId !== issuer.eventId) this.stats.liabilityConflicts++;
          continue;
        }
        await this.actions.replace({ ...r, liability: { ...liability, issuerEventId: issuer.eventId ?? null, settledAt: this._now() } });
        n++;
      }
      this.stats.liabilitySettled += n;
      return n;
    } catch (err) {
      this._fail(checkout?.checkoutId, err);
      return 0;
    }
  }

  _summary(r) {
    return { policyId: r.policyId, policyVersion: r.policyVersion, mode: r.mode, action: r.action, outcome: r.outcome, band: r.band, basis: r.basis, amountAtRisk: r.amountAtRisk, carrier: r.liability.carrier, reasonCodes: [...r.reasonCodes] };
  }

  _auditor() {
    try { return this.getAudit?.() ?? null; } catch { this.stats.auditFailed++; return undefined; }
  }

  /** notifyAudit never awaits and swallows errors; record() is wrapped so synchronous and async failures are counted. */
  _emit(event) {
    const audit = this._auditor();
    if (!audit || typeof audit.record !== 'function') return;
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

  _audit(record) {
    if (record.outcome === 'would_have') { this._rollup(record); return; }
    this._emit({ type: AUDIT_TYPE_OF[record.outcome], actor: ACTOR, subject: { kind: 'checkout', id: record.checkoutId }, summary: this._summary(record), refs: [record.actionId, record.checkoutId] });
  }

  _rollup(record) {
    if (this.rollup.since === null) this.rollup.since = this._now();
    const key = ROLLUP_KEYS[record.policyId];
    if (key) this.rollup.counts[key] = (this.rollup.counts[key] || 0) + 1;
    this.rollup.total++;
    if (this.rollup.total >= ROLLUP_MAX || this.clock() - Date.parse(this.rollup.since) >= ROLLUP_EVERY_MS) this.flushRollup();
  }

  /** One audit entry with the pending would-have counts (no ids). On size/time, on the prevention timer and at stop. */
  flushRollup() {
    if (!this.rollup.total) return;
    const summary = { windowStart: this.rollup.since, windowEnd: this._now(), total: this.rollup.total, ...Object.fromEntries(Object.values(ROLLUP_KEYS).map(k => [k, this.rollup.counts[k] || 0])) };
    this.rollup = { counts: {}, total: 0, since: null };
    this._emit({ type: 'payments.would_have_rollup', actor: ACTOR, subject: { kind: 'policy_pack', id: 'payments' }, summary, refs: [] });
  }

  status() { return { ...this.stats, rollupPending: this.rollup.total }; }
}
