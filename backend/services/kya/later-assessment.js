// backend/services/kya/later-assessment.js — the second look at a verified checkout that was assessed while pages were not scored yet (plan
// K5 Task 5). Once all its pages have a result, or after 30 minutes of an answering lab (at the latest after 22 hours) with what is known, the detector looks at the same pages again, and
// the row gets `hijackLater` beside `hijack`, once. Only the row and the policy action change: no risk event, no observer, nothing Payments
// or the liability rules read. Waiting checkouts are kept in memory; after a start they are read from the rows of the last 24 hours.
import { hijackTrace } from './hijack.js';
import { selectKyaActions } from './actions.js';
import { safeErrorCode } from './constants.js';
import { KYA_POLICY_IDS as P } from './policies/kya-pack.js';
import { hijackOf } from './verification-service.js';
import { withTimeout } from './timeouts.js';

/** With pages still open the checkout waits this long, counted from its verification, or from when the lab answers (again). */
export const WAIT_MS = 30 * 60000;
/** An older checkout is left as it is. */
export const LATER_WINDOW_MS = 24 * 3600 * 1000;
/** From this age on it is made with what is known, whatever the lab does: two hours are over 200 sweeps, enough for each to have a turn. */
export const LAST_CALL_MS = LATER_WINDOW_MS - 2 * 3600 * 1000;
/** Most rows read after a start, and most checkouts that wait (the oldest is dropped, and counted). */
export const LATER_SCAN = 2000;
export const MAX_LATER = 5000;
/** A sweep starts nothing more after this long: the monitor's loop waits. */
const SWEEP_BUDGET_MS = 5000;
const ONE_TIMEOUT_MS = 10000;
const fault = (code) => Object.assign(new Error(code), { code });

export class LaterAssessments {
  /** `config`: that of the verification service. `withLock(requestId, work)`: the settlement's, which replaces the same rows. */
  constructor({ stores, hijack, steer, executor, config, withLock, clock = Date.now }) {
    Object.assign(this, { stores, hijack, steer, executor, config, withLock, clock });
    this.stats = { scored: 0, waited: 0, raised: 0, expired: 0, dropped: 0, truncated: 0, failed: 0, lastFailureCode: null };
    this.waiting = new Map();   // verification id -> { ts, madeAt, pages: Set of page ids, or null while not known, busy, triedAt, seen: `written` of the scanner at the last look }
    this.loaded = false;
    steer.waiting = () => new Set([...this.waiting.values()].flatMap(e => [...(e.pages ?? [])]));
  }

  /** A stored verification; it waits when pages were pending. `pages`: their ids. */
  add(v, pages = null) {
    if (!(v.hijack?.pagesPending > 0) || v.hijackLater || this.waiting.has(v.verificationId)) return;
    this.waiting.set(v.verificationId, { ts: Date.parse(v.ts), madeAt: Date.parse(v.createdAt), pages, busy: false, triedAt: 0 });
    if (this.waiting.size <= MAX_LATER) return;
    this.waiting.delete(this.waiting.keys().next().value);
    this.stats.dropped++;
  }

  /** Assesses the checkouts that are due, the longest wait first; those that were tried in vain come last, so that they do not use up
   *  the time of all others. Never throws. */
  async sweep({ stopped = () => false } = {}) {
    const started = this.clock();
    if (!this.loaded) await this._load(started);
    for (const [id, entry] of [...this.waiting].sort(([, a], [, b]) => a.triedAt - b.triedAt || a.madeAt - b.madeAt)) {
      if (stopped() || this.clock() - started >= SWEEP_BUDGET_MS) return;
      if (entry.busy) continue;   // outlived its timeout
      if (started - entry.ts > LATER_WINDOW_MS && entry.triedAt - entry.ts >= LAST_CALL_MS) {   // one that slept past the end is still tried once
        this.waiting.delete(id); this.stats.expired++;
        continue;
      }
      const waited = started - entry.ts >= LAST_CALL_MS || started - Math.max(entry.madeAt, this.steer.answeringSince) >= WAIT_MS;
      const { written } = this.steer;   // new results since the last look?
      const early = !waited && started - entry.madeAt >= WAIT_MS && entry.seen !== written;
      if (!waited && !early && entry.pages && [...entry.pages].some(p => this.steer.isOpen(p))) continue;
      entry.busy = true;
      entry.triedAt = started;
      const work = this._assess(id, entry, { waited, early }).then(() => { if (early) entry.seen = written; }).finally(() => { entry.busy = false; });
      try { await withTimeout(work, ONE_TIMEOUT_MS, 'verification_timeout'); } catch (err) { this._failed(err); }
    }
  }
  async _load(now) {
    try {
      const { rows, truncated } = await this.stores.verifications.listPendingSince(new Date(now - LATER_WINDOW_MS).toISOString(), LATER_SCAN);
      if (truncated) this.stats.truncated++;
      for (const v of rows.reverse()) this.add(v);
      this.loaded = true;
    } catch (err) { this._failed(err); }
  }
  _failed(err) { this.stats.failed++; this.stats.lastFailureCode = safeErrorCode(err); }

  /** `early`: the 30 minutes are over but the lab does not answer; then only a stored score that raises the level to a review ends the wait. */
  async _assess(id, entry, { waited, early }) {
    const { verifications, requests, agents, mandates } = this.stores;
    const v = await verifications.get(id);
    const request = v && !v.hijackLater ? await requests.get(v.requestId) : null;
    if (!request) { this.waiting.delete(id); return; }   // deleted, or done
    const [agent, mandate] = await Promise.all([v.agentId ? agents.get(v.agentId) : null, v.mandateId ? mandates.get(v.mandateId) : null]);
    const reservation = Object.hasOwn(mandate?.reservations ?? {}, v.reservationId ?? '') ? mandate.reservations[v.reservationId] : null;
    const trace = hijackTrace({ again: true });
    const found = hijackOf(await this.hijack.assess({ request, agent, reservation, trace }));
    if (trace.failed) throw fault(trace.failed);   // what could not be read is no result
    const raised = found.level >= this.config.reviewFromLevel && v.hijack.level < this.config.reviewFromLevel;
    if (found.pagesPending > 0 && !waited && !(early && raised)) { entry.pages = trace.pending; return; }
    const reason = found.pagesPending > 0 ? 'waited' : 'scored';
    const at = new Date(this.clock()).toISOString();
    if (raised) await this._record({ ...v, hijack: found });   // before the row, which says that it is done
    if (await this._store(v, { ...found, at, reason })) { this.stats[reason]++; if (raised) this.stats.raised++; }
    this.waiting.delete(id);
  }
  /** The review the later level fires, marked as late. The first one of a checkout stands, so a repeat adds none. */
  async _record(v) {
    const picked = selectKyaActions(v, { operatorFailures: 0 }, this.config).filter(p => p.policyId === P.REVIEW).map(p => ({ ...p, late: true }));
    const { failed } = await this.executor.decide({ verification: v, picked });
    if (failed) throw fault(failed);
  }
  _store({ verificationId, requestId }, hijackLater) {
    return this.withLock(requestId, async () => {
      const row = await this.stores.verifications.get(verificationId);   // read again: update() replaces the row
      if (!row || row.hijackLater) return false;
      await this.stores.verifications.update({ ...row, hijackLater, updatedAt: hijackLater.at });
      return true;
    });
  }

  /** `raised`: later results that reached the review level when the first had not. */
  status() { return { waiting: this.waiting.size, ...this.stats }; }
}
