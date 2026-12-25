// backend/services/kya/settlement.js — what a checkout's payment outcome does to its mandate reservation (plan K2 ruling 8).
// approved: the amount stays spent; declined or not authorised: it is given back. Only for the checkout that made the
// reservation, only on one of these decisions, only from the same simulated run, and once: the first final outcome stands.
// Everything else leaves the reservation held, so a lost, unknown or foreign event costs the principal room and never adds any.
// The money moves in MandateService.settle (the mandate lock); the verification row then says what happened. An event whose
// settlement failed is kept in memory and tried again (retry); sweep() completes a row from the state its mandate already has.
// Kept events are lost with the process: after a crash or a stop the reservation of an event that was not applied stays held.
import { requestIdOfCheckout, verificationIdFor } from './ids.js';
import { createKeyedLock } from './keyed-lock.js';
import { safeErrorCode } from './constants.js';
import { SWEEP_SCAN, SWEEP_WINDOW_MS } from './verification-service.js';
import { assertTimeoutMs, withTimeout } from './timeouts.js';

export const SETTLE_TIMEOUT_MS = 10000;
/** Most checkouts whose failed events are kept (the one tried longest ago is dropped, and counted), and most events of one of them. */
export const MAX_KEPT = 500;
const KEPT_EACH = 10;
/** A retry that failed makes the next one wait. */
export const RETRY_AFTER_MS = 5000;
/** A pass over the kept events, or over the recent rows, starts nothing more after this long: the monitor's loop waits. */
const PASS_BUDGET_MS = 5000;
const OUTCOME_OF = new Map([['approved', 'settled'], ['declined', 'released'], ['not_authorized', 'released']]);
const FINAL = ['settled', 'released'];
const RECORDED = [...FINAL, 'conflict'];

export class SettlementService {
  constructor({ stores, mandates, clock = Date.now, log = (m) => console.warn(m), waitMs = SETTLE_TIMEOUT_MS }) {
    Object.assign(this, { stores, mandates, clock, log, waitMs: assertTimeoutMs(waitMs) });
    this.stats = { received: 0, notAgent: 0, unknown: 0, mismatch: 0, invalid: 0, noReservation: 0, settled: 0, released: 0, unchanged: 0, conflict: 0, notFound: 0, failed: 0, lastFailureCode: null, retried: 0, retryDropped: 0, reconciled: 0, sweepTruncated: 0 };
    this.withLock = createKeyedLock();   // per request: one outcome after the other, also one that outlived its wait
    this.logged = new Set();
    this.kept = new Map();       // request id -> its events that were not applied, in the order they came
    this.running = new Set();    // request ids with a settlement in progress
    this.retryAt = 0;
    this.sweepLast = new Set();  // mandates with a failure in the last sweep: the next one takes them after the others
    this.issuerReady = () => false;   // set by the monitor, which owns the consumer
  }
  _count(name) { this.stats[name]++; return name; }

  /** One payments.issuer event -> the name of what was counted. Never throws. After `waitMs` it answers `failed`, but the
   *  settlement goes on: it is safe to land late. */
  async onIssuer(event) {
    this.stats.received++;
    const requestId = requestIdOfCheckout(event?.checkoutId);
    if (!requestId) return this._count('notAgent');   // almost all issuer events: no read, no lock
    const { checkoutId, decision, runId, simulated } = event;   // what may be kept: no account id
    try { return await this._run(requestId, () => this._apply(requestId, { checkoutId, decision, runId, simulated })); } catch (err) { return this.failed(err); }
  }

  /** `work` under the request's lock; the wait for it is bounded. */
  _run(requestId, work) {
    this.running.add(requestId);
    return withTimeout(this.withLock(requestId, work).finally(() => this.running.delete(requestId)), this.waitMs, 'settlement_timeout');
  }
  /** The kept events of this request and then `event`, in that order: the first final outcome must stand. What fails is kept
   *  with everything behind it. */
  async _apply(requestId, event = null) {
    const todo = [...(this.kept.get(requestId) ?? []), ...(event ? [event] : [])];
    this.kept.delete(requestId);
    let status = null;
    try { while (todo.length) { status = await this._settle(requestId, todo[0]); todo.shift(); } } catch (err) { this._keep(requestId, todo); throw err; }
    this.logged.clear();
    return status;
  }
  _keep(requestId, events) {
    this.stats.retryDropped += Math.max(0, events.length - KEPT_EACH);
    this.kept.set(requestId, events.slice(0, KEPT_EACH));
    if (this.kept.size <= MAX_KEPT) return;
    const [oldest] = this.kept.keys();
    this.stats.retryDropped += this.kept.get(oldest).length;
    this.kept.delete(oldest);
  }

  /** Applies the kept events again; stops at the first failure. Never throws. The monitor calls it on every tick. */
  async retry({ stopped = () => false } = {}) {
    const started = this.clock();
    if (started < this.retryAt) return;
    for (const requestId of [...this.kept.keys()]) {
      if (stopped() || this.clock() - started >= PASS_BUDGET_MS) return;
      if (this.running.has(requestId)) continue;
      try { await this._run(requestId, () => this._apply(requestId)); this.stats.retried++; } catch (err) {
        this.failed(err);
        this.retryAt = this.clock() + RETRY_AFTER_MS;
        return;
      }
    }
  }

  /** Recent submitted rows without an outcome whose reservation already has a final state: the row gets it. It only reads the
   *  mandates and never moves money. A row that fails is counted and does not stop those behind it. Never throws.
   *  `sweepTruncated`: sweeps that saw only the newest SWEEP_SCAN rows. */
  async sweep({ stopped = () => false } = {}) {
    const started = this.clock();
    const over = () => stopped() || this.clock() - started >= PASS_BUDGET_MS;
    const open = new Map();   // mandate id -> its rows
    try {
      const { rows, truncated } = await this.stores.verifications.listSince(new Date(started - SWEEP_WINDOW_MS).toISOString(), SWEEP_SCAN);
      if (truncated) this.stats.sweepTruncated++;
      for (const v of rows) {
        if (v.decision !== 'submit' || v.outcome !== null || !v.reservationId) continue;
        if (!open.has(v.mandateId)) open.set(v.mandateId, []);
        open.get(v.mandateId).push(v);
      }
    } catch (err) { this.failed(err); return; }
    const last = this.sweepLast;
    this.sweepLast = new Set();
    for (const mandateId of [...open.keys()].sort((a, b) => last.has(a) - last.has(b))) {
      if (over()) return;
      const failed = (err) => { this.failed(err); this.sweepLast.add(mandateId); };
      let reservations;
      try { reservations = (await this.stores.mandates.get(mandateId))?.reservations ?? {}; } catch (err) { failed(err); continue; }
      for (const { requestId, reservationId, verificationId } of open.get(mandateId)) {
        const r = Object.hasOwn(reservations, reservationId) ? reservations[reservationId] : null;
        if (r?.requestId !== requestId || !FINAL.includes(r.state) || this.running.has(requestId)) continue;
        if (over()) return;
        try { if (await this._run(requestId, () => this._record(verificationId, r.state, { onlyOpen: true }))) this.stats.reconciled++; } catch (err) { failed(err); }
      }
    }
  }

  async _settle(requestId, event) {
    const v = await this.stores.verifications.get(verificationIdFor(requestId));
    if (!v) return this._count('unknown');   // the hold stays: never release on a guess
    if (event.simulated !== true || v.simulated !== true || event.runId !== v.runId) return this._count('mismatch');
    const outcome = OUTCOME_OF.get(event.decision);
    if (!outcome) return this._count('invalid');
    if (!v.reservationId || v.decision === 'duplicate') return this._count('noReservation');
    const status = await this.mandates.settle({ mandateId: v.mandateId, reservationId: v.reservationId, requestId, outcome });
    if (RECORDED.includes(status)) await this._record(v.verificationId, status);
    else if (status === 'unchanged' && v.outcome === null) await this._record(v.verificationId, outcome);   // the row's update failed last time
    return this._count(status === 'not_found' ? 'notFound' : status);
  }

  /** Resolves true when the row was changed. `onlyOpen`: not when it has an outcome by now. */
  async _record(verificationId, outcome, { onlyOpen = false } = {}) {
    const row = await this.stores.verifications.get(verificationId);   // read again: update() replaces the row
    if (!row || row.outcome === outcome || (onlyOpen && row.outcome !== null)) return false;
    const at = new Date(this.clock()).toISOString();
    await this.stores.verifications.update({ ...row, outcome, outcomeAt: at, updatedAt: at });
    return true;
  }

  /** Counts a failure (also the monitor's, when the topic cannot be read); each code is logged once until a
   *  settlement succeeds. */
  failed(err) {
    const code = safeErrorCode(err);
    this.stats.lastFailureCode = code;
    if (!this.logged.has(code)) {
      this.logged.add(code);
      try { this.log(`[kya] settlement failed: code=${code}`); } catch { /* logging never stops the loop */ }
    }
    return this._count('failed');
  }
  /** `retryPending`: checkouts with kept events. */
  status() { return { ...this.stats, retryPending: this.kept.size, issuerReady: this.issuerReady() }; }
}
