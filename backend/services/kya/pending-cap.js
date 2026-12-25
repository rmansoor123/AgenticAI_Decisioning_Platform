// backend/services/kya/pending-cap.js — how many operators may be pending (final review I2): the number of rows an anonymous
// caller can create, which the open overview reads. Deciding is arithmetic in memory: the count of one read, plus every place
// taken since. The read is indexed (status), ends at `max` rows, and is asked for by applications only: one at a time however
// many wait for it, at most one per refreshMs, also after a failure, and none while an earlier one still runs. The count is never too low (a
// place is taken before its row is written, and one still in flight when a read starts is added to what it finds); it can be
// too high for refreshMs after a review. One gateway instance, like the locks.
import { performance } from 'perf_hooks';

export const PENDING_REFRESH_MS = 10000;
const fault = (code) => Object.assign(new Error(code), { code });

export class PendingCap {
  constructor({ stores, max, now = () => performance.now(), refreshMs = PENDING_REFRESH_MS }) {
    if (!Number.isSafeInteger(max) || max < 1) throw fault('pending_cap_invalid');
    Object.assign(this, { stores, max, now, refreshMs });
    this.counted = 0;       // the last read
    this.taken = 0;         // places taken since that read started, and those in flight at that moment
    this.inFlight = 0;      // places whose row may not be written yet
    this.askedAt = NaN;     // when the last read ended, failed or not
    this.known = false;     // whether that read succeeded
    this.reading = null;
    this.running = 0;       // reads that have not settled, also those nobody waits for any more
  }

  /** Takes a place: a function to call once the row is written or given up; null when there is none. Throws (the caller
   *  refuses) while the count is not known. */
  async reserve() {
    if (!(this.known && this._recent())) await this._read();
    if (this.counted + this.taken >= this.max) return null;
    this.taken++;
    this.inFlight++;
    let open = true;
    return () => { if (open) { open = false; this.inFlight--; } };
  }

  _recent() { return this.now() - this.askedAt < this.refreshMs; }
  _read() {
    if (!this.reading) {
      if (this._recent() || this.running > 0) return Promise.reject(fault('pending_count_unavailable'));
      this.reading = this._count().finally(() => { this.askedAt = this.now(); this.reading = null; });
    }
    return this.reading;
  }
  /** Nobody takes a place while it runs: whoever wants one waits for it. */
  async _count() {
    this.known = false;
    const inFlight = this.inFlight;
    const watch = (read) => { this.running++; const settled = () => { this.running--; }; read.then(settled, settled); };
    this.counted = await this.stores.operators.countUpTo('status', 'pending', this.max, { watch });
    this.taken = inFlight;
    this.known = true;
  }
}
