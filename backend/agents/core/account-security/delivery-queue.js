// backend/agents/core/account-security/delivery-queue.js
/**
 * Bounded retry queue for outbound deliveries (ATO spec §8; plan ATO-3 ruling 14). Domain-neutral: `deliver(job, {
 * attempt })` does the work and may throw or hang; neither ever reaches the caller.
 *   enqueue(job) is synchronous: false when the queue is full (dropped: onSettled gets { ok: false, attempts: 0, code:
 *   'queue_full' }), when the job id is already queued / in flight / waiting (duplicate), or after stop(). The action
 *   that triggered the delivery never waits for it.
 *   Each attempt is bounded by attemptTimeoutMs (code delivery_timeout). A failed attempt is retried after
 *   backoffMs[attempt - 1] (the last value repeats) up to maxAttempts; then onSettled(job, { ok: false, attempts, code }).
 *   Success: onSettled(job, { ok: true, attempts, result }). onSettled runs once per job; its failure is counted
 *   (settleFailed), never thrown. status() holds counters and codes only, never payloads.
 */
import { errorCode } from './fields.js';

export const DELIVERY_DEFAULTS = Object.freeze({ maxQueued: 500, maxAttempts: 3, backoffMs: Object.freeze([2000, 10000, 60000]), attemptTimeoutMs: 10000, concurrency: 2 });
const TIMEOUT = Symbol('delivery_timeout');

export class DeliveryQueue {
  constructor({ deliver, onSettled = () => {}, config = {}, setTimer = setTimeout, clearTimer = clearTimeout }) {
    this.deliver = deliver;
    this.onSettled = onSettled;
    this.config = { ...DELIVERY_DEFAULTS, ...config };
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.ready = [];              // { job, attempt } waiting for a worker
    this.ids = new Set();         // ids queued, in flight or waiting for a retry
    this.retries = new Map();     // timer -> { job, attempt }
    this.inFlight = 0;
    this.stopped = false;
    this.idleWaiters = [];
    this.stats = { accepted: 0, delivered: 0, failed: 0, retried: 0, dropped: 0, duplicates: 0, timeouts: 0, settleFailed: 0, lastFailureCode: null };
  }

  get size() { return this.ready.length + this.inFlight + this.retries.size; }

  enqueue(job) {
    try {
      if (!job || typeof job.id !== 'string' || !job.id) return false;
      if (this.stopped) { this.stats.dropped++; this._settle(job, { ok: false, attempts: 0, code: 'stopped' }); return false; }
      if (this.ids.has(job.id)) { this.stats.duplicates++; return false; }
      if (this.size >= this.config.maxQueued) {
        this.stats.dropped++;
        this.stats.lastFailureCode = 'queue_full';
        this._settle(job, { ok: false, attempts: 0, code: 'queue_full' });
        return false;
      }
      this.ids.add(job.id);
      this.stats.accepted++;
      this.ready.push({ job, attempt: 1 });
      queueMicrotask(() => this._pump());   // never run delivery code inside enqueue
      return true;
    } catch {
      return false;
    }
  }

  _pump() {
    while (!this.stopped && this.inFlight < this.config.concurrency && this.ready.length) {
      const item = this.ready.shift();
      this.inFlight++;
      void this._run(item);
    }
    this._checkIdle();
  }

  async _run({ job, attempt }) {
    let timer;
    try {
      const timeout = new Promise((resolve) => { timer = this.setTimer(() => resolve(TIMEOUT), this.config.attemptTimeoutMs); timer?.unref?.(); });
      const work = Promise.resolve().then(() => this.deliver(job, { attempt }));
      work.catch(() => {});   // a late failure after a timeout stays isolated
      const result = await Promise.race([work, timeout]);
      if (result === TIMEOUT) {
        this.stats.timeouts++;
        throw Object.assign(new Error('delivery timed out'), { code: 'delivery_timeout' });
      }
      this.stats.delivered++;
      this._done(job, { ok: true, attempts: attempt, result });
    } catch (err) {
      const code = errorCode(err);
      this.stats.lastFailureCode = code;
      if (attempt < this.config.maxAttempts && !this.stopped) {
        this.stats.retried++;
        this._retryLater({ job, attempt: attempt + 1 });
      } else {
        this.stats.failed++;
        this._done(job, { ok: false, attempts: attempt, code });
      }
    } finally {
      this.clearTimer(timer);
      this.inFlight--;
      this._pump();
    }
  }

  _backoff(failedAttempt) {
    const b = this.config.backoffMs;
    return b[Math.min(failedAttempt - 1, b.length - 1)];
  }

  _retryLater(item) {
    const t = this.setTimer(() => {
      this.retries.delete(t);
      this.ready.push(item);
      this._pump();
    }, this._backoff(item.attempt - 1));
    t?.unref?.();
    this.retries.set(t, item);
  }

  _done(job, outcome) {
    this.ids.delete(job.id);
    this._settle(job, outcome);
  }

  _settle(job, outcome) {
    try {
      const p = this.onSettled(job, outcome);
      if (p && typeof p.then === 'function') p.then(undefined, () => { this.stats.settleFailed++; });
    } catch {
      this.stats.settleFailed++;
    }
  }

  _checkIdle() {
    if (this.size === 0 && this.idleWaiters.length) for (const w of this.idleWaiters.splice(0)) w('drained');
  }

  /** Resolves 'drained' once nothing is queued, in flight or waiting for a retry, or 'timeout' after timeoutMs. */
  drain({ timeoutMs = 30000 } = {}) {
    if (this.size === 0) return Promise.resolve('drained');
    return new Promise((resolve) => {
      let t;
      const done = (v) => { this.clearTimer(t); resolve(v); };
      t = this.setTimer(() => {
        const i = this.idleWaiters.indexOf(done);
        if (i >= 0) this.idleWaiters.splice(i, 1);
        resolve('timeout');
      }, timeoutMs);
      t?.unref?.();
      this.idleWaiters.push(done);
    });
  }

  /** Stops new work: waiting retries and not-yet-started jobs settle as failed ('stopped'); in-flight attempts finish
   *  (each bounded by attemptTimeoutMs). Later enqueues are refused. */
  stop() {
    this.stopped = true;
    for (const [t, item] of this.retries) {
      this.clearTimer(t);
      this.stats.failed++;
      this.ids.delete(item.job.id);
      this._settle(item.job, { ok: false, attempts: item.attempt - 1, code: 'stopped' });
    }
    this.retries.clear();
    for (const { job } of this.ready.splice(0)) {
      this.stats.failed++;
      this._done(job, { ok: false, attempts: 0, code: 'stopped' });
    }
    this._checkIdle();
  }

  status() {
    return { queued: this.ready.length, inFlight: this.inFlight, waitingRetry: this.retries.size, ...this.stats };
  }
}
