// backend/services/kya/overview-loader.js — keeps the open Overview from piling up database reads (plan K1 R12): anyone can
// ask for it, and Payments and ATO use the same connection pool. One load at a time over all windows; a loaded window is kept
// for ttlMs; after a failed load every window that is not fresh is refused for backoffMs without touching the stores. A read
// that timed out still occupies its connection, so no load starts while a read of an earlier one is running. Nobody waits
// longer than waitMs, and a load that takes longer is given up (its signal stops it from starting more reads).
import { withTimeout } from './timeouts.js';
import { ApiError } from './api-answers.js';

export const OVERVIEW_BACKOFF_MS = 15000;
export const OVERVIEW_WAIT_MS = 10000;
const unavailable = () => new ApiError('overview_unavailable', 503);

/** `load(key, source, { signal, watch })`: `watch(promise)` must be called with every database read it starts. */
export function createOverviewLoader({ load, ttlMs, now = Date.now, report = () => {}, backoffMs = OVERVIEW_BACKOFF_MS, waitMs = OVERVIEW_WAIT_MS }) {
  const loaded = new Map();   // key -> { value, at }; the caller bounds the keys
  let current = null; let failedAt = NaN; let running = 0;
  const within = (at, ms) => { const age = now() - at; return age >= 0 && age < ms; };
  const watch = (read) => { running++; const settled = () => { running--; }; read.then(settled, settled); };

  /** Never rejects: the outcome is in `loaded` or `failedAt`. */
  function start(key, source) {
    const stop = new AbortController();
    const work = Promise.resolve().then(() => load(key, source, { signal: stop.signal, watch }));
    return withTimeout(work, waitMs, 'overview_timeout')
      .then((value) => { loaded.set(key, { value, at: now() }); }, (err) => { stop.abort(); failedAt = now(); report(err); })
      .finally(() => { current = null; });
  }
  async function wait(key, source, caller) {
    while (!caller.gone) {
      const hit = loaded.get(key);
      if (hit && within(hit.at, ttlMs)) return hit.value;
      if (within(failedAt, backoffMs) || (!current && running > 0)) break;
      current ??= start(key, source);
      await current;   // this window's load or another's: look again
    }
    throw unavailable();
  }
  return {
    async get(key, source) {
      const caller = { gone: false };
      try { return await withTimeout(wait(key, source, caller), waitMs, 'overview_timeout'); } catch { throw unavailable(); } finally { caller.gone = true; }
    }
  };
}
