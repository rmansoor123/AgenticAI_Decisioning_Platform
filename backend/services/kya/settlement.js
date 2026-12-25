// backend/services/kya/settlement.js — what a checkout's payment outcome does to its mandate reservation (plan K2 ruling 8).
// approved: the amount stays spent; declined or not authorised: it is given back. Only for the checkout that made the
// reservation, only on one of these decisions, only from the same simulated run, and once: the first final outcome stands.
// Everything else leaves the reservation held, so a lost, unknown or foreign event costs the principal room and never adds any.
// The money moves in MandateService.settle (the mandate lock); the verification row then says what happened.
import { requestIdOfCheckout, verificationIdFor } from './ids.js';
import { createKeyedLock } from './keyed-lock.js';
import { safeErrorCode } from './constants.js';
import { assertTimeoutMs, withTimeout } from './timeouts.js';

export const SETTLE_TIMEOUT_MS = 10000;
const OUTCOME_OF = new Map([['approved', 'settled'], ['declined', 'released'], ['not_authorized', 'released']]);
const RECORDED = ['settled', 'released', 'conflict'];

export class SettlementService {
  constructor({ stores, mandates, clock = Date.now, log = (m) => console.warn(m), waitMs = SETTLE_TIMEOUT_MS }) {
    Object.assign(this, { stores, mandates, clock, log, waitMs: assertTimeoutMs(waitMs) });
    this.stats = { received: 0, notAgent: 0, unknown: 0, mismatch: 0, invalid: 0, noReservation: 0, settled: 0, released: 0, unchanged: 0, conflict: 0, notFound: 0, failed: 0, lastFailureCode: null };
    this.withLock = createKeyedLock();   // per request: one outcome after the other, also one that outlived its wait
    this.logged = new Set();
  }
  _count(name) { this.stats[name]++; return name; }

  /** One payments.issuer event -> the name of what was counted. Never throws. After `waitMs` it answers `failed`, but the
   *  settlement goes on: it is safe to land late. */
  async onIssuer(event) {
    this.stats.received++;
    const requestId = requestIdOfCheckout(event?.checkoutId);
    if (!requestId) return this._count('notAgent');   // almost all issuer events: no read, no lock
    try { return await withTimeout(this.withLock(requestId, () => this._settle(requestId, event)), this.waitMs, 'settlement_timeout'); } catch (err) { return this.failed(err); }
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

  async _record(verificationId, outcome) {
    const row = await this.stores.verifications.get(verificationId);   // read again: update() replaces the row
    if (!row || row.outcome === outcome) return;
    const at = new Date(this.clock()).toISOString();
    await this.stores.verifications.update({ ...row, outcome, outcomeAt: at, updatedAt: at });
  }

  /** Counts a failure (also the monitor's, when the topic cannot be read); each code is logged once. */
  failed(err) {
    const code = safeErrorCode(err);
    this.stats.lastFailureCode = code;
    if (!this.logged.has(code)) {
      this.logged.add(code);
      try { this.log(`[kya] settlement failed: code=${code}`); } catch { /* logging never stops the loop */ }
    }
    return this._count('failed');
  }
  status() { return { ...this.stats }; }
}
