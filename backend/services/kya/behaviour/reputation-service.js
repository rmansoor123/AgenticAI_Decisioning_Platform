// backend/services/kya/behaviour/reputation-service.js — the operator's reputation (plan K3 Task 4, rulings R8, R9, R12): a ledger
// of failures the operator itself caused (kya_reputation_events), scored by the core and written as a summary on its row.
// What counts, and why nobody else can cause it:
//  * a dead key: the verifier logs a key ref only after the signature verified, and the request must have been signed after the key
//    died (a request captured before is not the holder's doing). Such a request is refused before its nonce is claimed, so a copy
//    of it can be sent again and again: the nonce, not the request, is the source, and one signature counts once;
//  * a mandate violation (only what the agent itself did against the mandate, ruling S20) or a hijacked purchase: the nonce was claimed, so each is a new request signed by the operator's agent;
//  * a lost dispute on a verified agent checkout.
// Failed signatures, unknown keys, replays and rate limits never get here. The events come from the verification's observers slot;
// tick() makes up for what was lost there, adds the disputes and recomputes. A low score only recommends: one kya_actions row per
// operator in 24 h, through the executor, which can change no operator. This module has no way to restrict one either.
// A run made before K3 is left as it is (earlier-runs.js): no event, no summary, no recommendation. An operator of any run is recomputed
// when something of it is new, not because a day has passed: a finished run would else get a recommendation every day.
import { rowData, isIsoTs } from '../../../agents/core/account-security/fields.js';
import { REPUTATION_CODES, assertReputationConfig, reputationScore } from '../../../agents/core/agent-identity/reputation.js';
import { KYA_POLICIES, KYA_POLICY_IDS } from '../policies/kya-pack.js';
import { OPERATOR_STATUSES, safeErrorCode } from '../constants.js';
import { requestIdOfCheckout, verificationIdFor } from '../ids.js';
import { STORE_TIMEOUT_MS, withTimeout } from '../timeouts.js';
import { mayBeEarlier, withoutEarlierRuns } from './earlier-runs.js';
import { reputationEventIdFor } from './ids.js';

export const TICK_EVERY_MS = 5 * 60000;
export const FIRST_TICK_MS = 45000;
const DAY_MS = 24 * 3600e3;
/** Verifications can be written up to 15 minutes after their request (the K2 sweep). */
const OVERLAP_MS = 20 * 60000;
const SCAN = 20000;
const DISPUTE_SCAN = 2000;
/** Older events have lost more than 99% of their weight; of more than EVENT_SCAN the newest count. */
const HISTORY_DAYS = 365;
const EVENT_SCAN = 5000;
export const RECOMPUTE_MAX = 200;
/** A database that is away is not asked thousands of times. */
const ROW_FAILURES_MAX = 5;
const HELD_MAX = 1000;
const RESTRICT = KYA_POLICIES.find(p => p.policyId === KYA_POLICY_IDS.RESTRICT);
/** Not the others of MANDATE_CODES: a credential the principal revoked, a retry or a full reservation list is not the agent's doing. */
const AGENT_VIOLATIONS = Object.freeze(['over_per_purchase_cap', 'cumulative_cap_exceeded', 'counterparty_out_of_scope', 'category_out_of_scope', 'mandate_expired', 'mandate_revoked']);
/** A row that can never be recorded as it is; any other failure can pass. */
const BAD_ROW_CODES = Object.freeze(['field_invalid', 'kya_row_value_invalid', 'id_seed_invalid']);
const DIED_AT = Object.freeze({ key_revoked: 'revokedAt', key_expired: 'validTo', key_rotated_out: 'overlapUntil' });
const fault = (code) => Object.assign(new Error(code), { code });

export class ReputationService {
  /** `behaviour`, `events`: the K3 stores; `executor`: KyaExecutor; `reviewFromLevel`: the hijack level that is an incident. */
  constructor({ getDb, stores, behaviour, events, registry, executor, config, reviewFromLevel, clock = Date.now, log = (m) => console.warn(m) }) {
    Object.assign(this, { getDb, stores, behaviour, events, registry, executor, config: assertReputationConfig(config), reviewFromLevel, clock, log });
    this.stats = { recorded: 0, known: 0, recomputed: 0, recommended: 0, heldBack: 0, ticks: 0, truncated: 0, failed: 0, lastFailureCode: null };
    this.due = new Set();        // operators to recompute
    this.handled = new Set();    // lost disputes of the window that need no further look
    this.failing = { verification: new Set(), dispute: new Set() };   // ids that failed in the last pass: they come last in the next
    this.held = new Set();       // restriction rows of the verification that held back a recommendation
    this.scannedTo = null;
    this.timer = null; this.inflight = null; this.running = false; this.stopping = false;
    this.logged = new Set();
  }
  _iso(ms = this.clock()) { return new Date(ms).toISOString(); }

  /** One event, once: its id comes from operator, code and source. `source`: what makes it one event when that is not `sourceId`.
   *  -> 'recorded' | 'known'. */
  async record({ operatorId, code, sourceType, sourceId, source = `${sourceType}:${sourceId}`, ts, runId = null, simulated = false }) {
    if (!Object.hasOwn(REPUTATION_CODES, code)) throw fault('reputation_code_unknown');
    const eventId = reputationEventIdFor(operatorId, code, source);
    if (await this.events.get(eventId)) { this.stats.known++; return 'known'; }
    await this.events.put({ eventId, operatorId, ts, code, weight: REPUTATION_CODES[code].weight, sourceType, sourceId, version: this.config.version, runId, simulated });
    this.due.add(operatorId);
    this.stats.recorded++;
    return 'recorded';
  }

  /** For the observers slot of the VerificationService, which bounds and counts it. */
  async onVerification({ verification, request }) {
    const events = await this._eventsOf(verification, () => request);
    // delivered long after it was made; if its run is of K3 the tick finds it too
    if (events.length && mayBeEarlier(verification, this.clock()) && !await this.behaviour.hasRun(verification.runId)) return;
    for (const event of events) await this.record(event);
  }

  /** `requestOf`: gives the request row; asked only where it matters. */
  async _eventsOf(v, requestOf) {
    const event = (operatorId, code, more = {}) => ({ operatorId, code, sourceType: 'verification', sourceId: v.verificationId, ts: v.ts, runId: v.runId ?? null, simulated: v.simulated === true, ...more });
    if (v.result === 'verified') return v.operatorId && v.decision !== 'duplicate' && v.hijack?.level >= this.reviewFromLevel ? [event(v.operatorId, 'rep_hijack_incident')] : [];
    if (v.result !== 'invalid' || !v.keyRef) return [];   // no key ref: the signature did not verify, or it is a replay
    if (v.mandateCheck === 'out_of_scope') return v.operatorId && v.codes.some(c => AGENT_VIOLATIONS.includes(c)) ? [event(v.operatorId, 'rep_mandate_violation')] : [];
    const dead = v.codes.find(c => Object.hasOwn(DIED_AT, c));
    if (!dead) return [];
    const request = await requestOf();
    const key = request?.keyRef === v.keyRef && request.keyId ? await this.stores.keys.get(request.keyId) : null;
    const signedDead = key?.keyRef === v.keyRef && key.operatorId && request.nonceHash && request.created * 1000 >= Date.parse(key[DIED_AT[dead]]);
    return signedDead ? [event(key.operatorId, 'rep_dead_key_used', { source: `nonce:${request.nonceHash}` })] : [];
  }

  /** Ledger -> score -> summary on the operator's row; a recommendation when the score is low and the operator still active.
   *  -> the summary, or null when there is no such operator. */
  async recompute(operatorId) {
    const nowMs = this.clock();
    const since = (days) => this._iso(nowMs - days * DAY_MS);
    const [{ rows, truncated }, attributable] = await Promise.all([
      this.events.listByOperatorSince(operatorId, since(HISTORY_DAYS), EVENT_SCAN), this.behaviour.countByOperatorSince(operatorId, since(this.config.windowDays))
    ]);
    if (truncated) this.stats.truncated++;
    const { state, score, reasons, recommend } = reputationScore({ events: rows.map(({ code, ts }) => ({ code, ts })), attributable, nowIso: this._iso(nowMs), config: this.config });
    const summary = { state, score, reasons, version: this.config.version, computedAt: this._iso(nowMs) };
    const operator = await this.registry.recordReputation(operatorId, summary);
    if (!operator) return null;
    this.stats.recomputed++;
    if (recommend && operator.status === 'active') await this._recommend(operator, reasons.map(r => r.code));
    return summary;
  }

  /** A kya_actions row under TS-KYA-RESTRICT, whose mode the executor applies; none when the operator got one in the last 24 h,
   *  whoever asked for it. */
  async _recommend({ operatorId, runId, simulated }, reasonCodes) {
    const nowMs = this.clock();
    const since = this._iso(nowMs - DAY_MS);
    const recent = (await this.stores.actions.listWhere('subjectId', operatorId)).find(a => a.policyId === RESTRICT.policyId && a.ts > since);
    if (recent) {
      if (recent.verificationId && !this.held.has(recent.actionId)) {
        if (this.held.size >= HELD_MAX) this.held.clear();
        this.held.add(recent.actionId);
        this.stats.heldBack++;
      }
      return;
    }
    const { failed, actions } = await this.executor.decide({
      verification: { verificationId: null, checkoutId: null, codes: [], ts: this._iso(nowMs), runId, simulated },
      picked: [{ policyId: RESTRICT.policyId, action: RESTRICT.action, subjectKind: 'operator', subjectId: operatorId, reasonCodes }]
    });
    if (failed) throw fault(failed);
    if (actions.length) this.stats.recommended++;
  }

  /** Never throws: each part fails alone, is counted, and is tried again by the next tick. Calls that overlap share one run. */
  tick() {
    this.inflight ??= this._tick().finally(() => { this.inflight = null; });
    return this.inflight;
  }
  async _tick() {
    const failedBefore = this.stats.failed;
    const startedAt = this.clock();
    const from = this._iso(Math.max(this.scannedTo ?? -Infinity, startedAt - DAY_MS) - OVERLAP_MS);
    const done = await this._part(() => this._scan(from));
    if (done) this.scannedTo = startedAt;
    await this._part(() => this._lostDisputes(startedAt));
    await this._part(() => this._stale(startedAt));
    for (const operatorId of [...this.due].slice(0, RECOMPUTE_MAX)) {
      if (this.stopping) return;
      this.due.delete(operatorId);   // before the reads: an event recorded meanwhile makes it due again
      if (!await this._part(() => this.recompute(operatorId))) this.due.add(operatorId);
    }
    this.stats.ticks++;
    if (this.stats.failed === failedBefore) this.logged.clear();
  }
  async _part(work) {
    if (this.stopping) return false;
    try { await work(); return true; } catch (err) { this._count(err); return false; }
  }
  /** Logged once per code until a tick without a failure. */
  _count(err) {
    const code = safeErrorCode(err);
    this.stats.failed++;
    this.stats.lastFailureCode = code;
    if (this.logged.has(code)) return;
    this.logged.add(code);
    try { this.log(`[kya] reputation failed: code=${code}`); } catch { /* logging never stops the tick */ }
  }

  /** The verifications since the last scan (events the observers slot lost) and the operators whose checkouts were observed. */
  async _scan(from) {
    const [made, seen] = await Promise.all([this.stores.verifications.listSince(from, SCAN), this.behaviour.listSince(from, SCAN)]);
    if (made.truncated || seen.truncated) this.stats.truncated++;
    for (const r of seen.rows) if (r.operatorId) this.due.add(r.operatorId);
    const { rows, failure } = await withoutEarlierRuns(made.rows, this.behaviour);
    await this._each('verification', rows, v => v.verificationId, async (v) => {
      for (const event of await this._eventsOf(v, () => this.stores.requests.get(v.requestId))) await this.record(event);
    });
    if (failure) throw failure;   // the next tick scans the same time again
  }
  /** `work` for every row, those that failed last time after the others, so that no number of them holds up a good one. A row that can
   *  never be recorded is counted and passed over (`skip`); the first other failure is thrown at the end. */
  async _each(kind, rows, idOf, work, skip = () => {}) {
    const failures = [];
    const before = this.failing[kind];
    const next = this.failing[kind] = new Set();
    const order = [...rows.filter(r => !before.has(idOf(r))), ...rows.filter(r => before.has(idOf(r)))];
    let at = 0;
    for (; at < order.length && !this.stopping && failures.length < ROW_FAILURES_MAX; at++) {
      try { await work(order[at]); } catch (err) {
        if (BAD_ROW_CODES.includes(err?.code)) { this._count(err); skip(order[at]); continue; }
        failures.push(err);
        next.add(idOf(order[at]));
      }
    }
    for (const r of order.slice(at)) if (before.has(idOf(r))) next.add(idOf(r));   // not reached this time
    if (failures.length) throw failures[0];
  }

  /** pay_disputes and pay_checkouts are only read. A dispute counts when Payments took the checkout with its own reference and KYA
   *  had verified it. */
  async _lostDisputes(nowMs) {
    const db = this.getDb();
    const since = this._iso(nowMs - this.config.windowDays * DAY_MS);
    const read = (promise) => withTimeout(promise, STORE_TIMEOUT_MS, 'kya_store_timeout');
    const rows = await read(db.query('pay_disputes', "data->>'state' = ? AND data->>'openedAt' >= ?", ['lost', since], DISPUTE_SCAN + 1));
    if (rows.length > DISPUTE_SCAN) this.stats.truncated++;
    const lost = rows.slice(0, DISPUTE_SCAN).map(rowData).filter(d => d?.state === 'lost' && d.openedAt >= since && !d.refused && requestIdOfCheckout(d.checkoutId));
    const handled = new Set(lost.filter(d => this.handled.has(d.disputeId)).map(d => d.disputeId));
    this.handled = handled;
    const { rows: open, failure } = await withoutEarlierRuns(lost.filter(d => !handled.has(d.disputeId)), this.behaviour);
    await this._each('dispute', open, d => d.disputeId, async (d) => {
      const requestId = requestIdOfCheckout(d.checkoutId);
      const [checkout, v] = await Promise.all([read(db.getById('pay_checkouts', 'checkout_id', d.checkoutId)).then(rowData), this.stores.verifications.get(verificationIdFor(requestId))]);
      const own = checkout?.agentRequestRef === requestId && v?.result === 'verified' && v.operatorId && (v.runId ?? null) === (d.runId ?? null);
      if (own) await this.record({ operatorId: v.operatorId, code: 'rep_dispute_lost', sourceType: 'dispute', sourceId: d.disputeId, ts: isIsoTs(d.outcome?.at) ? d.outcome.at : this._iso(nowMs), runId: v.runId ?? null, simulated: v.simulated === true });
      handled.add(d.disputeId);
    }, d => handled.add(d.disputeId));
    if (failure) throw failure;
  }

  /** Live operators' summaries older than a day: decay and the 90-day window move them. */
  async _stale(nowMs) {
    const before = this._iso(nowMs - DAY_MS);
    for (const status of OPERATOR_STATUSES) {
      for (const o of await this.stores.operators.listWhere('status', status)) if (!o.runId && o.reputation && o.reputation.computedAt < before) this.due.add(o.operatorId);
    }
  }

  start() {
    if (this.running || this.stopping) return;
    this.running = true;
    this._schedule(FIRST_TICK_MS);
  }
  _schedule(ms) {
    if (!this.running) return;
    this.timer = setTimeout(() => { this.tick().finally(() => this._schedule(TICK_EVERY_MS)); }, ms);
    this.timer.unref?.();
  }
  /** Settles when the tick in progress has reached its next step. Never rejects. */
  async stop() {
    this.running = false; this.stopping = true;
    clearTimeout(this.timer);
    await this.inflight;
  }
  status() { return { ...this.stats, due: this.due.size }; }
}
