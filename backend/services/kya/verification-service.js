// backend/services/kya/verification-service.js — one verification per agent checkout (plan K2 Task 4), made after the agent was
// answered, from the stored kya_requests row and never from an event alone. Order: actions, then the kya_verifications row,
// then the risk event and the observers. The row is the commit marker the hand-over waits for: it means that every action is
// stored. Whatever fails before it leaves no row, and the event's redelivery or the sweep tries again. Risk event and observers
// are bounded and only counted when they fail; after a crash they can be missing. Codes only in the status and the log.
import { verificationOf } from '../../agents/core/agent-identity/verification.js';
import { deepFreeze } from '../ato/constants.js';
import { selectKyaActions, countOperatorFailures } from './actions.js';
import { hijackTrace } from './hijack.js';
import { CURRENCIES, safeErrorCode } from './constants.js';
import { checkoutIdFor, requestIdOfCheckout, verificationIdFor } from './ids.js';
import { ROLLUP_EVERY_MS } from './executor.js';
import { STORE_TIMEOUT_MS, assertTimeoutMs, withTimeout } from './timeouts.js';

export const SWEEP_WINDOW_MS = 15 * 60000;
/** Most log rows (and verifications) read by one sweep, newest first. */
export const SWEEP_SCAN = 2000;
/** Younger requests are left to their event, which carries the signed amount of a refused one. */
export const SWEEP_MIN_AGE_MS = 45000;
export const SWEEP_MAX = 100;
/** A sweep starts no further checkout after this long: the events wait behind it. */
export const SWEEP_BUDGET_MS = 10000;
export const INGEST_TIMEOUT_MS = 20000;
const PRESCAN_BUDGET_MS = 5000;
const STAT_OF = Object.freeze({ written: 'written', exists: 'exists', row_missing: 'rowMissing', not_checkout: 'notCheckout' });
const fault = (code) => Object.assign(new Error(code), { code });

/** Amount and currency: signed ones from the reservation, else those the ingress announced, when the event is this request's. */
function purchaseOf({ row, mandate, reservation, event }) {
  if (reservation) return { amountCents: reservation.amountCents, currency: mandate.scope?.currency ?? null };
  if (event?.requestId !== row.requestId || event.verdict !== row.verdict) return { amountCents: null, currency: null };
  return {
    amountCents: Number.isSafeInteger(event.amountCents) && event.amountCents > 0 ? event.amountCents : null,
    currency: CURRENCIES.includes(event.currency) ? event.currency : null
  };
}
/** Field by field: the store filters top-level fields only. */
export const hijackOf = (h) => ({
  version: h.version, level: h.level, signals: [...h.signals], pagesRead: h.pagesRead, pagesFlagged: h.pagesFlagged, maxScore: h.maxScore,
  layers: [...h.layers], degraded: h.degraded, judged: h.judged,
  ...(h.pagesPending === undefined ? {} : { pagesPending: h.pagesPending, pagesUnscored: h.pagesUnscored, steerFlagged: h.steerFlagged })   // only with the page classifier
});

export class VerificationService {
  /** `config`: KYA_ACTIONS_CONFIG plus `reviewFromLevel`. `later`: LaterAssessments, or null without the page classifier. `observers`: async ({ verification, request }) => void, frozen rows. */
  constructor({ stores, hijack, executor, riskEvents = null, config, clock = Date.now, observers = [], later = null, log = (m) => console.warn(m), timeoutMs = INGEST_TIMEOUT_MS, announceTimeoutMs = STORE_TIMEOUT_MS }) {
    Object.assign(this, { stores, hijack, executor, riskEvents, config, clock, observers, later, log, timeoutMs: assertTimeoutMs(timeoutMs), announceTimeoutMs: assertTimeoutMs(announceTimeoutMs) });
    this.stats = {
      written: 0, exists: 0, rowMissing: 0, notCheckout: 0, failed: 0, lastFailureCode: null, sweeps: 0, swept: 0, sweepTruncated: 0,
      riskEvents: 0, riskEventsCapped: 0, riskEventsFailed: 0, observersFailed: 0
    };
    this.flights = new Map();   // request id -> { work, late }: the ingestion in progress
    this.failing = new Map();   // request id -> the code of its last failure, until it is written or too old for a sweep
    this.logged = new Set();
    this.flushedAt = clock();
  }

  /** -> { status: 'written' | 'exists' | 'not_checkout' | 'row_missing', verification }. Callers of the same request share one
   *  run. Rejects with a code when the verification could not be completed; then there is no row, or it is still being written:
   *  a run that outlives `timeoutMs` goes on, and until it ends the request is refused (verification_pending), so that a late
   *  write can never replace a newer row. */
  async ingest(requestId, { event = null } = {}) {
    let flight = this.flights.get(requestId);
    if (flight?.late) throw this._failed(fault('verification_pending'), requestId);
    if (!flight) {
      flight = { late: false };
      this.flights.set(requestId, flight);
      flight.work = this._ingest(requestId, event)
        .then((r) => { this.failing.delete(requestId); return r; }, (err) => { throw this._failed(err, requestId); })
        .finally(() => this.flights.delete(requestId));
    }
    try { return await withTimeout(flight.work, this.timeoutMs, 'verification_timeout'); } catch (err) {
      if (err?.code === 'verification_timeout' && !flight.late) { flight.late = true; this._failed(err, requestId); }
      throw err;
    }
  }

  async _ingest(requestId, event) {
    const checkoutId = checkoutIdFor(requestId);
    const verificationId = verificationIdFor(requestId);
    const { requests, agents, operators, mandates, verifications } = this.stores;
    const done = (status, verification = null) => { this.stats[STAT_OF[status]]++; return { status, verification }; };
    const stored = await verifications.get(verificationId);
    if (stored) return done('exists', stored);
    const row = await requests.get(requestId);
    if (!row) return done('row_missing');
    if (row.route !== 'checkout') return done('not_checkout');

    const read = (store, id) => (id ? store.get(id) : null);
    const [agent, operator, mandate] = await Promise.all([read(agents, row.agentId), read(operators, row.operatorId), read(mandates, row.mandateId)]);
    const reservation = row.reservationId && Object.hasOwn(mandate?.reservations ?? {}, row.reservationId) ? mandate.reservations[row.reservationId] : null;
    if (row.verdict === 'verified' && !reservation) throw fault('reservation_missing');   // nothing says what was signed
    const trust = verificationOf({ verdict: row.verdict, codes: row.codes, operatorStatus: operator?.status, spentCents: mandate?.spentCents, cumulativeCapCents: mandate?.scope?.cumulativeCapCents });
    const { amountCents, currency } = purchaseOf({ row, mandate, reservation, event });
    const trace = hijackTrace();
    const verification = {
      verificationId, version: trust.version, requestId, checkoutId, ts: row.ts, result: trust.result, codes: trust.codes, mandateCheck: trust.mandateCheck, headroom: trust.headroom,
      operatorStanding: trust.operatorStanding, operatorId: row.operatorId ?? null, agentId: row.agentId ?? null, keyRef: row.keyRef ?? null, mandateId: row.mandateId ?? null, reservationId: row.reservationId ?? null,
      amountCents, currency, hijack: hijackOf(await this.hijack.assess({ request: row, agent, reservation, trace })), runId: row.runId ?? null, simulated: row.simulated === true
    };
    const { operatorFailures } = await countOperatorFailures({ stores: this.stores, verification, config: this.config });
    const picked = selectKyaActions(verification, { operatorFailures }, this.config);
    const { failed, decision } = await this.executor.decide({ verification, picked });
    if (failed) throw fault(failed);
    const at = new Date(this.clock()).toISOString();
    const written = deepFreeze(await verifications.put({ ...verification, decision, outcome: null, outcomeAt: null, createdAt: at, updatedAt: at }));
    this.logged.clear();
    this.later?.add(written, trace.pending);
    await this._announce({ verification: written, request: deepFreeze(structuredClone(row)) });
    return done('written', written);
  }

  /** What follows the commit. Never throws, and waits a bounded time for each part. */
  async _announce(rows) {
    const bounded = (work) => withTimeout(Promise.resolve().then(work), this.announceTimeoutMs, 'announce_timeout');
    try {
      const results = await bounded(() => this.riskEvents?.write(rows.verification) ?? []);
      this.stats.riskEvents += results.filter(r => r === 'written').length;
      this.stats.riskEventsCapped += results.filter(r => r === 'capped').length;
    } catch { this.stats.riskEventsFailed++; }
    await Promise.all(this.observers.map(observe => bounded(() => observe(rows)).catch(() => { this.stats.observersFailed++; })));
  }

  /** Counted, and logged once per code until a verification is written. Returns the error. */
  _failed(err, requestId = null) {
    const code = safeErrorCode(err);
    this.stats.failed++;
    this.stats.lastFailureCode = code;
    if (requestId !== null) this.failing.set(requestId, code);
    if (!this.logged.has(code)) {
      this.logged.add(code);
      try { this.log(`[kya] verification failed: code=${code}`); } catch { /* logging never stops the ingestion */ }
    }
    return err;
  }

  byRequest(requestId) { return this.stores.verifications.get(verificationIdFor(requestId)); }
  /** null for a checkout that no agent made. */
  async byCheckout(checkoutId) {
    const requestId = requestIdOfCheckout(checkoutId);
    return requestId ? this.byRequest(requestId) : null;
  }

  /** Scans pages an agent read, so that its checkout finds the results. What fails or no longer fits into the 5 s of a call is
   *  scanned by the checkout. */
  async scanPages(pageIds, { stopped = () => false } = {}) {
    const until = this.clock() + PRESCAN_BUDGET_MS;
    for (const pageId of pageIds ?? []) {
      if (stopped() || this.clock() >= until) return;
      try { await this.hijack.scanner.scan(pageId); } catch { /* read again by the checkout */ }
    }
  }

  /** Verifies the checkouts of the last 15 minutes, at least 45 s old, that have no row (a lost event, an earlier failure):
   *  oldest first, those that failed before after the others, at most SWEEP_MAX and SWEEP_BUDGET_MS a pass. Also writes the pending would-have counts.
   *  Never throws. The monitor calls it inside its serial loop. */
  async sweep({ stopped = () => false } = {}) {
    const started = this.clock();
    this.stats.sweeps++;
    if (started - this.flushedAt >= ROLLUP_EVERY_MS) { this.flushedAt = started; this.executor.flushRollup(); }
    let missing;
    try {
      const since = new Date(started - SWEEP_WINDOW_MS).toISOString();
      const [log, made] = await Promise.all([this.stores.requests.listSince(since, SWEEP_SCAN), this.stores.verifications.listSince(since, SWEEP_SCAN)]);
      if (log.truncated) this.stats.sweepTruncated++;
      const known = new Set(made.rows.map(v => v.requestId));
      missing = log.rows.filter(r => r.route === 'checkout' && !known.has(r.requestId));
    } catch (err) { this._failed(err); return; }
    const ids = new Set(missing.map(r => r.requestId));
    for (const id of this.failing.keys()) if (!ids.has(id)) this.failing.delete(id);
    const ripe = new Date(started - SWEEP_MIN_AGE_MS).toISOString();
    missing = missing.filter(r => r.ts <= ripe);
    const last = (r) => (this.failing.has(r.requestId) ? 1 : 0);
    missing.sort((a, b) => last(a) - last(b) || (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0));
    for (const { requestId } of missing.slice(0, SWEEP_MAX)) {
      if (stopped() || this.clock() - started >= SWEEP_BUDGET_MS) return;
      try { if ((await this.ingest(requestId)).status === 'written') this.stats.swept++; } catch { /* counted; tried again by the next pass */ }
    }
  }

  /** Assesses again what waited for the page classifier (later-assessment.js). Never throws. */
  async sweepLater(opts) { await this.later?.sweep(opts); }

  /** The would-have counts that are still pending go to the audit log. Settles when they are written; never rejects. */
  stop() { return this.executor.flushRollup(); }

  /** `pending`: runs that outlived their timeout. `actionWritePending`: checkouts held up by an action write that has not
   *  settled. When it settles, either way, the next try goes on; one that never does holds them until a restart. */
  status() {
    return { ...this.stats, pending: [...this.flights.values()].filter(f => f.late).length, actionWritePending: [...this.failing.values()].filter(c => c === 'action_write_pending').length };
  }
}
