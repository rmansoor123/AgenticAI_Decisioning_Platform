// backend/agents/core/payment-risk/velocity-counters.js
/**
 * Real-time distinct-member counters over an injected store (plan P4 ruling 12; Redis in production, an in-memory double in
 * evaluation). Each seed counts the distinct members (keyed infrastructure keys) seen with one keyed value inside its window,
 * scored by event time; a value is hot when the count reaches minDistinct. A seed with smallAmountOnly adds only small
 * checkouts (others are counted, never added). Members and counter keys are keyed hashes only. Never throws: a failing or
 * slow store answers { hits: [], status: 'unavailable', reason } within timeoutMs; while maxInFlight observations are still
 * pending a new observe answers 'overloaded' at once. Reasons are codes (a store error's message is never read). The
 * counter-key prefix belongs to the wiring that builds the store, not to this module. Domain-neutral.
 */
const TIMEOUT = Symbol('timeout');
const code = (err) => String(err?.code || 'store_error').replace(/[^a-z0-9_]/gi, '_').slice(0, 40);

export class VelocityCounters {
  constructor({ store, config }) {
    this.store = store;
    this.config = config;
    this.timeoutMs = config.counters.timeoutMs;
    this.maxInFlight = config.counters.maxInFlight;
    this.inFlight = 0;
    this.stats = { countersObserved: 0, countersUnavailable: 0, countersTimeouts: 0, countersOverloaded: 0, countersLastFailureCode: null, hotHits: {} };
  }

  async _observe({ ts, keys, small }) {
    const tsMs = Date.parse(ts);
    const counts = {};
    await Promise.all(Object.entries(this.config.seeds).map(async ([seed, s]) => {
      const value = keys?.[s.key];
      if (!value) return;
      const windowMs = s.windowMinutes * 60000;
      const counterKey = `${seed}:${value}`;
      const member = keys?.[s.member];
      counts[seed] = member && (!s.smallAmountOnly || small === true)
        ? await this.store.addAndCount(counterKey, member, tsMs, { windowMs, ttlSec: (s.windowMinutes + this.config.counters.ttlSlackMinutes) * 60, cap: this.config.counters.cap })
        : await this.store.count(counterKey, tsMs - windowMs);
    }));
    const hits = Object.entries(this.config.seeds).filter(([seed, s]) => (counts[seed] ?? 0) >= s.minDistinct).map(([seed]) => seed).sort();
    for (const h of hits) this.stats.hotHits[h] = (this.stats.hotHits[h] || 0) + 1;
    return { hits, counts, status: 'ok', reason: null };
  }

  async observe(input) {
    this.stats.countersObserved++;
    // an unparseable event time would write a NaN score: refused before any store call
    if (!Number.isFinite(Date.parse(input?.ts))) return this._unavailable('ts_invalid');
    if (this.inFlight >= this.maxInFlight) { this.stats.countersOverloaded++; return this._unavailable('overloaded'); }
    let timer;
    try {
      const late = new Promise((resolve) => { timer = setTimeout(() => resolve(TIMEOUT), this.timeoutMs); timer.unref?.(); });
      this.inFlight++;
      const work = Promise.resolve().then(() => this._observe(input)).finally(() => { this.inFlight--; });
      work.catch(() => {});
      const r = await Promise.race([work, late]);
      if (r === TIMEOUT) { this.stats.countersTimeouts++; return this._unavailable('timeout'); }
      return r;
    } catch (err) {
      return this._unavailable(code(err));
    } finally {
      clearTimeout(timer);
    }
  }

  _unavailable(reason) {
    this.stats.countersUnavailable++;
    this.stats.countersLastFailureCode = reason;
    return { hits: [], counts: {}, status: 'unavailable', reason };
  }

  status() { return { ...this.stats, countersInFlight: this.inFlight, hotHits: { ...this.stats.hotHits } }; }
}
