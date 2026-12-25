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
 * deliveries never double-write a row or place a second active hold on a target; each queued item is bounded (decide_timeout).
 * Every policy's mode is resolved once per decision (one registry + kill-switch snapshot). The action row is written before
 * its holds and audited at once, so no hold exists without its row and audit entry; a timed-out run writes and audits
 * nothing more (one abort guard before every write), and the hold list is merged onto a fresh read of the row. Holds are scoped by run for simulated checkouts. Every row carries the liability carrier
 * under the 3-D Secure liability shift and the amount at risk; rows decided before the issuer result are 'pending' and
 * settled once by settleLiability (ruling 5). Fail safe on the core's null / false returns: an unpriceable amount records
 * amount_invalid, an unusable hold instant or ttl places no hold (hold_invalid_<kind>), an unknown issuer decision stays
 * pending. Rows carry the checkout id and codes only: no account, merchant, card, device, IP, BIN or last-4 value. Never throws.
 * P4 (ruling 8): the snapshot also resolves the scoring-layer TS-PAY-MODEL; on pass 1 a pay-risk-v1 result blends raise-only
 * (at most high) when that mode enforces, otherwise it is recorded as a would-raise code. Records carry `model` only when a
 * model result was passed.
 * P4 (ruling 15, A7, A23): on pass 1 the campaign boost runs BEFORE the model blend: hot counter seeds re-band score +
 * counterPoints, ACTIVE campaign membership lifts to grey, both capped at grey (core applyBoost). The boost parameters ride with
 * the hook result (campaign.boost); this module never imports the campaign config, so a bad campaign file can never break
 * prevention, and without parameters the boost is skipped. record.campaign keeps codes only (version code + hit codes).
 * Final review M5: the boost and the blend run in their own try; a throw there keeps the deterministic band (reason
 * intelligence_error, counted intelligenceFailed) and never drops the deterministic action records.
 */
import { notifyAudit } from '../../agents/core/safety/governance/notify.js';
import { MODE_RANK } from '../../agents/core/safety/policy-registry.js';
import { HOLD_KINDS, PREVENTION_STATE_OF, outcomeFor, liabilityOf, centsOf, usdOf, selectActions, holdActive } from '../../agents/core/payment-risk/actions.js';
import { PARAMS } from '../../agents/core/payment-risk/features.js';
import { killSwitchOn } from '../ato/constants.js';
import { errorCode, CODE_RE } from './constants.js';
import { BANDS } from '../../agents/core/payment-risk/bands.js';
import { POLICY_BY_ACTION, PAYMENTS_POLICY_IDS as P, PAYMENTS_MODEL_POLICY_ID } from './policies/payments-pack.js';
import { applyModel, applyBoost, isBoostHit } from '../../agents/core/payment-risk/band-raise.js';
import { ACTIONS_CONFIG } from './actions-config.js';
import { ActionStore, HoldStore, actionIdFor } from './action-store.js';

export const ROLLUP_EVERY_MS = 300000;
export const ROLLUP_MAX = 200;
/** Upper bound of one queued decision or settle (review M2): a hung query fails it with decide_timeout, never the queue. */
export const DECIDE_TIMEOUT_MS = 10000;
const ACTOR = 'payments-prevention';
const AUDIT_TYPE_OF = Object.freeze({ flagged: 'payments.action_flagged', review_queued: 'payments.review_queued', executed: 'payments.action_executed' });
const STAT_OF = Object.freeze({ would_have: 'wouldHave', flagged: 'flagged', review_queued: 'reviewQueued', executed: 'executed' });
const ROLLUP_KEYS = Object.freeze({ [P.THREE_DS]: 'threeDs', [P.DECLINE]: 'decline', [P.VELOCITY_HOLD]: 'velocityHold', [P.REVIEW]: 'review' });
/** The stored value each hold kind targets (ruling 8): keyed card fingerprint, keyed device key, or the BIN. */
const HOLD_TARGET = Object.freeze({ card: (c) => c.cardFingerprint ?? null, device: (c) => c.deviceKey ?? null, bin: (c) => c.bin ?? null });
const invalid = (code) => Object.assign(new Error(code), { code });
const MODEL_STATUS = Object.freeze(['ok', 'unavailable']);
/** Model fields reach the record as codes only (never free text from a backend). */
const codeOrNull = (v) => (typeof v === 'string' && CODE_RE.test(v) ? v : null);
/** The policies one decision reads in ONE registry + kill-switch snapshot: the four action policies and the scoring-layer
 *  TS-PAY-MODEL (plan P4 ruling 8; P2 review I1). */
const SNAPSHOT_IDS = Object.freeze([...Object.values(POLICY_BY_ACTION), PAYMENTS_MODEL_POLICY_ID]);
const MAX_CAMPAIGN_HITS = 16;
/** A23: the campaign hook result reduced to codes only (version code + well-formed hit codes, sorted, deduplicated); null when
 *  no valid hit remains. Keys and any other field never reach a record. */
export function sanitizeCampaign(campaign) {
  const hits = Array.isArray(campaign?.hits) ? [...new Set(campaign.hits.filter(isBoostHit))].sort().slice(0, MAX_CAMPAIGN_HITS) : [];
  return hits.length ? { version: codeOrNull(campaign.version), hits } : null;
}

export class PaymentsExecutor {
  constructor({ getDb, getRegistry = () => null, getControls = () => null, getAudit = () => null, config = ACTIONS_CONFIG, clock = Date.now, log = (m) => console.warn(m), timeoutMs = DECIDE_TIMEOUT_MS }) {
    Object.assign(this, { getDb, getRegistry, getControls, getAudit, config, clock, log, timeoutMs });
    this.actions = new ActionStore({ getDb });
    this.holds = new HoldStore({ getDb });
    this.stats = { decided: 0, wouldHave: 0, flagged: 0, reviewQueued: 0, executed: 0, deduped: 0, policyOff: 0, failed: 0, lastFailureCode: null, holdsPlaced: 0, holdsExisting: 0, holdFailed: 0, heldMatches: 0, liabilitySettled: 0, liabilityConflicts: 0, auditFailed: 0, intelligenceFailed: 0 };
    this.rollup = { counts: {}, total: 0, since: null };
    this._queue = Promise.resolve();
    this._depth = 0;
  }

  _now() { return new Date(this.clock()).toISOString(); }

  /** One decision or settle at a time: the get-then-put idempotency check and the one-active-hold rule hold under
   *  concurrent deliveries (db_ops.insert is an upsert, so a lost race would otherwise overwrite the first decision).
   *  Each item is bounded by timeoutMs: on timeout it fails with code decide_timeout, answers `fallback` and the queue moves
   *  on; the abandoned run is marked aborted, so it writes no action row or hold later (ctx checks before every write).
   *  hooks.onStart (optional) is called when the item itself starts, i.e. after every item queued before it finished, so a
   *  caller can time the step's own duration (final fix I1: the breaker never counts time spent waiting in the queue). */
  _serial(fn, fallback, hooks = null) {
    this._depth++;
    const ctx = { aborted: false, checkoutId: null };
    const run = this._queue.then(() => new Promise((resolve) => {
      try { hooks?.onStart?.(); } catch { /* a caller's hook never breaks the queue */ }
      let done = false;
      const finish = (v) => { if (!done) { done = true; clearTimeout(timer); resolve(v); } };
      const timer = setTimeout(() => {
        if (done) return;
        ctx.aborted = true;
        this._fail(ctx.checkoutId, invalid('decide_timeout'));
        finish(fallback);
      }, this.timeoutMs);
      timer.unref?.();
      Promise.resolve().then(() => fn(ctx)).then(finish, () => finish(fallback));
    })).finally(() => { this._depth--; });
    this._queue = run.then(() => {}, () => {});
    return run;
  }

  /** The one abort guard (re-review N1): called before every write and after every await on a write path. */
  _guard(ctx) { if (ctx?.aborted) throw invalid('decide_timeout'); }

  /** Kill switch: null/undefined controls, a throwing getter, or a missing/throwing/non-false isKillSwitchOn count as ON. */
  _killSwitchOn() {
    let controls;
    try { controls = this.getControls?.() ?? null; } catch { return true; }
    return killSwitchOn(controls);
  }
  killSwitchOn() { return this._killSwitchOn(); }

  /** One reading of the registry and the kill switch for a set of policies (review I1): a decision resolves every policy's
   *  mode once, at its start, so a promotion or a kill-switch change between two reads can never mix hold classes or
   *  execute on shadow-only evidence. The kill switch is read at most once per snapshot. */
  _snapshot(policyIds = SNAPSHOT_IDS) {
    let reg = null;
    let regFail = null;
    try { reg = this.getRegistry?.() ?? null; } catch { regFail = 'registry_unreadable'; }
    if (!regFail && !reg) regFail = 'registry_unavailable';
    let ks;
    const ksOn = () => (ks === undefined ? (ks = this._killSwitchOn()) : ks);
    const out = {};
    for (const policyId of policyIds) {
      if (regFail) { out[policyId] = { mode: 'shadow', version: null, fallback: regFail }; continue; }
      let p;
      try { p = reg.get(policyId); } catch { out[policyId] = { mode: 'shadow', version: null, fallback: 'registry_unreadable' }; continue; }
      if (!p) { out[policyId] = { mode: 'shadow', version: null, fallback: 'policy_not_registered' }; continue; }
      const version = p.version ?? null;
      if (p.mode === 'draft' || p.mode === 'retired') out[policyId] = { mode: p.mode, version, fallback: null };
      else if (ksOn()) out[policyId] = { mode: 'shadow', version, fallback: 'kill_switch' };
      else if (typeof p.mode !== 'string' || !Object.hasOwn(MODE_RANK, p.mode)) out[policyId] = { mode: 'shadow', version, fallback: 'unknown_mode' };
      else out[policyId] = { mode: p.mode, version, fallback: null };
    }
    return out;
  }
  modeOf(policyId) { return this._snapshot([policyId])[policyId]; }

  /** Logs the checkout id and an error code only (never the message: no identity values, no secrets). */
  _fail(checkoutId, err) {
    this.stats.failed++;
    this.stats.lastFailureCode = errorCode(err);
    const id = typeof checkoutId === 'string' && checkoutId ? checkoutId : 'a checkout';
    this.log(`[payments] prevention failed for ${id}: ${errorCode(err)}`);
  }

  /** Pass 1 (basis deterministic, raw features in memory) or pass 2 (basis agent_raise, raw null). Never throws. The item is
   *  enqueued synchronously, in call order (hold matching relies on it); `hooks` as in _serial. */
  decide(args, hooks = null) { return this._serial((ctx) => this._decide(args, ctx), [], hooks); }

  async _decide(args, ctx) {
    try {
      const { checkout, score, band: given, basis = 'deterministic', raw = null, model = null, campaign = null } = args || {};
      ctx.checkoutId = checkout?.checkoutId ?? null;
      if (!checkout || typeof checkout.checkoutId !== 'string' || !checkout.checkoutId) throw invalid('checkout_invalid');
      const modes = this._snapshot();   // ONE registry + kill-switch reading for the four actions AND TS-PAY-MODEL (P2 review I1)
      const scope = { runId: checkout.runId ?? null, simulated: checkout.simulated === true };
      // Plan P4 ruling 8: the model blends on pass 1 only, raise-only, at most high, and only when TS-PAY-MODEL's resolved
      // mode enforces (flag / escalate / block); shadow, draft, retired, unknown and every forced-shadow fallback record a
      // would-raise code and never change the band.
      const { eff, modelInfo, camp } = this._intelligence({ given, basis, score, model, campaign, modes, checkoutId: ctx.checkoutId });
      const extra = { model: modelInfo, campaign: camp };
      const picked = selectActions({ band: eff.band, amount: checkout.amount, raw }, this.config).map(p => ({ ...p, reasonCodes: [...p.reasonCodes, ...eff.reasons], holds: [...p.holds] }));
      if (basis === 'deterministic') await this._matchHolds(checkout, picked, modes, scope);
      const out = [];
      for (const item of picked) {
        const rec = await this._one(checkout, score, eff.band, basis, item, modes, scope, ctx, extra);
        if (rec) out.push(rec);
      }
      return out;
    } catch (err) {
      if (!ctx.aborted) this._fail(ctx.checkoutId, err);   // a timed-out run was already counted
      return [];
    }
  }

  /** The intelligence steps of pass 1 in their OWN try (final review M5): the campaign boost first (ruling 15; pass 1 only,
   *  capped at grey, raise-only; skipped without parameters, A7), then the model blend (ruling 8). Any throw here falls back to
   *  the deterministic band with reason intelligence_error and no campaign / model key, counts intelligenceFailed and logs a
   *  code only; it never reaches the deterministic decision's try, so the action records still land (fail-open). */
  _intelligence({ given, basis, score, model, campaign, modes, checkoutId }) {
    try {
      let eff = { band: given, reasons: [] };
      const camp = basis === 'deterministic' ? sanitizeCampaign(campaign) : null;
      if (camp && campaign?.boost) {
        const b = applyBoost(eff, { hits: camp.hits, score: Number.isFinite(score?.value) ? score.value : null, bands: score?.bands ?? null, boost: campaign.boost });
        eff = { band: b.band, reasons: b.reasons };
      }
      let modelInfo = null;
      if (basis === 'deterministic' && model) {
        const m = modes[PAYMENTS_MODEL_POLICY_ID];
        const r = applyModel(eff, { model, mode: m.mode });
        eff = { band: r.band, reasons: r.reasons };
        modelInfo = { version: codeOrNull(model.version), value: Number.isFinite(model.value) ? model.value : null, band: BANDS.includes(model.band) ? model.band : null, status: MODEL_STATUS.includes(model.status) ? model.status : null, reason: codeOrNull(model.reason), mode: m.mode, fallback: m.fallback ?? null, wouldRaise: r.wouldRaise, raised: r.raised };
      }
      return { eff, modelInfo, camp };
    } catch (err) {
      this.stats.intelligenceFailed++;
      const id = typeof checkoutId === 'string' && checkoutId ? checkoutId : 'a checkout';
      this.log(`[payments] intelligence step failed for ${id}: ${errorCode(err)}`);
      return { eff: { band: given, reasons: ['intelligence_error'] }, modelInfo: null, camp: null };
    }
  }

  /** A checkout touching an active hold of the velocity policy's class gets (or extends) its velocity-hold action (ruling 8).
   *  Only shadow (would_have holds) and block (executed holds) match: flag / escalate place no holds and match none (A7).
   *  Holds are scoped by run (controller ruling M4): a simulated checkout matches its own run's holds, a live one live holds. */
  async _matchHolds(checkout, picked, modes, scope) {
    const { mode } = modes[POLICY_BY_ACTION.velocity_hold];
    if (mode !== 'shadow' && mode !== 'block') return;
    const outcome = mode === 'block' ? 'executed' : 'would_have';
    const heldBy = [];
    for (const kind of HOLD_KINDS) {
      const active = await this.holds.activeFor({ kind, targetRef: HOLD_TARGET[kind](checkout), ts: checkout.ts, outcome, scope });
      for (const h of active) if (holdActive(h, { ts: checkout.ts, amount: checkout.amount, smallAmount: PARAMS.smallAmount })) heldBy.push({ holdId: h.holdId, kind });
    }
    if (!heldBy.length) return;
    this.stats.heldMatches++;
    let item = picked.find(p => p.action === 'velocity_hold');
    if (!item) { item = { ruleId: 'velocity_hold', action: 'velocity_hold', reasonCodes: [], holds: [] }; picked.push(item); }
    item.heldBy = heldBy;
    for (const kind of [...new Set(heldBy.map(h => h.kind))]) item.reasonCodes.push(`held_target_${kind}`);
  }

  async _one(checkout, score, band, basis, item, modes, scope, ctx, extra = {}) {
    const policyId = POLICY_BY_ACTION[item.action];
    const { mode, version, fallback } = modes[policyId];
    if (mode === 'draft' || mode === 'retired') { this.stats.policyOff++; return null; }
    const actionId = actionIdFor(policyId, checkout.checkoutId);
    this._guard(ctx);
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
    // P4: keys present only when a model result / campaign hit was passed, so every P2 record shape is unchanged. record.band
    // is the effective band; deterministicBand is the stored score's band: for a checkout made by an agent that is
    // the band after the agent-trust overlay (plan K2); the band before it is `agentTrust.baseBand` on the score.
    if (extra.model) record.model = { ...extra.model };
    if (extra.campaign) record.campaign = { ...extra.campaign, hits: [...extra.campaign.hits] };
    // The action row first (review M3), then its audit entry at once (synchronous, no await in between), then the holds:
    // no hold can exist without its row and audit entry. Every write and the audit pass the abort guard (re-review N1):
    // once the queue timed this run out, it writes and audits nothing more. A row whose insert was already in flight when
    // the timeout fired can land without an audit entry; it then places no hold and is counted as failed only.
    this._guard(ctx);
    await this.actions.put(record);
    this._guard(ctx);
    this.stats.decided++;
    this.stats[STAT_OF[outcome]]++;
    this._audit(record);
    if (item.action === 'velocity_hold' && (outcome === 'would_have' || outcome === 'executed') && (item.holds || []).length) {
      const codes = record.reasonCodes.length;
      await this._placeHolds(record, checkout, item, outcome, scope, ctx);
      if (record.holds.length || record.reasonCodes.length !== codes) await this._mergeHolds(record, record.reasonCodes.slice(codes), ctx);
    }
    return record;
  }

  /** Writes the hold list and the hold reason codes onto a fresh read of the row (never the whole in-memory record), so a
   *  field written by anyone else meanwhile, e.g. a settled liability, is never reverted. Guarded; a failure is logged by
   *  code and marked on the returned record (row_update_failed). */
  async _mergeHolds(record, addedCodes, ctx) {
    try {
      this._guard(ctx);
      const cur = await this.actions.get(record.actionId);
      this._guard(ctx);
      if (!cur) throw invalid('row_missing');
      const reasonCodes = [...(cur.reasonCodes || [])];
      for (const c of addedCodes) if (!reasonCodes.includes(c)) reasonCodes.push(c);
      await this.actions.replace({ ...cur, holds: [...record.holds], reasonCodes });
    } catch (err) {
      if (ctx?.aborted) throw err;
      record.reasonCodes.push('row_update_failed');
      this.log(`[payments] prevention row update failed for ${record.checkoutId}: ${errorCode(err)}`);
    }
  }

  /** Places (or references) each hold of the velocity action. A failing hold read or write is recorded on the row as
   *  hold_write_failed_<kind> and places nothing (fail safe); an aborted run throws out of the loop (abort guard). */
  async _placeHolds(record, checkout, item, outcome, scope, ctx) {
    for (const h of item.holds || []) {
      const ref = HOLD_TARGET[h.kind](checkout);
      if (!ref) { record.reasonCodes.push(`hold_target_missing_${h.kind}`); continue; }
      this._guard(ctx);
      try {
        const active = await this.holds.activeFor({ kind: h.kind, targetRef: ref, ts: checkout.ts, outcome, scope });
        if (active.length) {
          this.stats.holdsExisting++;
          record.holds.push({ holdId: active[0].holdId, kind: h.kind, expiresAt: active[0].expiresAt, existing: true });
          continue;
        }
        this._guard(ctx);
        const placed = await this.holds.place({ kind: h.kind, targetRef: ref, outcome, ttlMinutes: h.ttlMinutes, smallAmountOnly: h.smallAmountOnly, heldAt: checkout.ts, actionId: record.actionId, policyId: record.policyId, checkoutId: record.checkoutId, actionsVersion: record.actionsVersion, runId: record.runId, simulated: record.simulated }, { beforeWrite: () => this._guard(ctx) });
        this._guard(ctx);
        if (!placed.hold) { record.reasonCodes.push(`hold_invalid_${h.kind}`); continue; }   // no hold rather than a mis-boxed one
        if (placed.created) this.stats.holdsPlaced++;
        record.holds.push({ holdId: placed.hold.holdId, kind: h.kind, expiresAt: placed.hold.expiresAt, existing: !placed.created });
      } catch (err) {
        if (ctx?.aborted) throw err;   // an aborted run stops here: no further hold, update or count
        this.stats.holdFailed++;
        record.reasonCodes.push(`hold_write_failed_${h.kind}`);
        this.log(`[payments] prevention hold failed for ${record.checkoutId}: ${errorCode(err)}`);
      }
    }
  }

  /** Settles every 'pending' liability of a checkout from its merged issuer result, once (ruling 5). An issuer result
   *  the core cannot price (unknown decision) settles nothing. Never throws. */
  settleLiability(checkout, hooks = null) { return this._serial((ctx) => this._settle(checkout, ctx), 0, hooks); }

  async _settle(checkout, ctx) {
    try {
      ctx.checkoutId = checkout?.checkoutId ?? null;
      const issuer = checkout?.issuer;
      if (!issuer || typeof checkout.checkoutId !== 'string' || !checkout.checkoutId) return 0;
      const liability = liabilityOf(issuer);
      if (liability.carrier === 'pending') return 0;
      let n = 0;
      const rows = await this.actions.listByCheckout(checkout.checkoutId);
      this._guard(ctx);
      for (const r of rows) {
        if (r.liability?.carrier !== 'pending') {
          if (r.liability?.issuerEventId && issuer.eventId && r.liability.issuerEventId !== issuer.eventId) this.stats.liabilityConflicts++;
          continue;
        }
        this._guard(ctx);
        await this.actions.replace({ ...r, liability: { ...liability, issuerEventId: issuer.eventId ?? null, settledAt: this._now() } });
        n++;
        this._guard(ctx);
      }
      this.stats.liabilitySettled += n;
      return n;
    } catch (err) {
      if (!ctx.aborted) this._fail(checkout?.checkoutId, err);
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

  /** Waits for every item queued before this call (each is itself bounded by timeoutMs of the queue), at most timeoutMs
   *  here: 'drained' | 'timeout'. Used by prevention.stop before the final rollup flush (review M2). Never throws. */
  async drain({ timeoutMs = this.timeoutMs } = {}) {
    let timer;
    const r = await Promise.race([this._queue.then(() => 'drained', () => 'drained'), new Promise((resolve) => { timer = setTimeout(() => resolve('timeout'), timeoutMs); timer.unref?.(); })]);
    clearTimeout(timer);
    return r;
  }

  status() { return { ...this.stats, rollupPending: this.rollup.total, queueDepth: this._depth }; }
}
