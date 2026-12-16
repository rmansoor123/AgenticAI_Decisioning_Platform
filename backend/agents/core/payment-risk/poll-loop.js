// backend/agents/core/payment-risk/poll-loop.js
/** A serial poll loop (plan P1 amendment A5). The next tick is armed only after the current one settles, so at most one
 *  tick is ever in flight. A failing tick doubles the delay (starting at the interval, capped at backoff.maxMs); a
 *  success resets it. One log line per backoff step or code change, carrying the error code only (never a message).
 *  stop() prevents any further tick and waits for the one in flight. Domain-neutral; Node built-ins and fields.js only. */
import { errorCode } from '../account-security/fields.js';

export const DEFAULT_MAX_BACKOFF_MS = 10000;

export function createSerialPollLoop({ tick, onError = null, backoff = {}, logPrefix = '[poll]', log = (m) => console.warn(m) } = {}) {
  if (typeof tick !== 'function') throw Object.assign(new Error('tick must be a function'), { code: 'tick_required' });
  const maxMs = Number.isFinite(backoff?.maxMs) && backoff.maxMs > 0 ? backoff.maxMs : DEFAULT_MAX_BACKOFF_MS;
  let running = false;
  let timer = null;
  let inflight = null;
  let intervalMs = 0;
  let backoffMs = 0;
  let lastErrorCode = null;
  let loggedStep = null;

  const schedule = (ms) => {
    if (!running) return;
    timer = setTimeout(run, ms);
    timer.unref?.();
  };

  function failed(err) {
    const code = errorCode(err);
    backoffMs = backoffMs ? Math.min(backoffMs * 2, maxMs) : Math.min(intervalMs, maxMs);
    lastErrorCode = code;
    const step = `${backoffMs}:${code}`;
    if (step !== loggedStep) { loggedStep = step; try { log(`${logPrefix} poll failed: ${code}`); } catch { /* a broken logger must not stop the loop */ } }
    try { onError?.(err); } catch { /* a broken hook must not stop the loop */ }
  }

  function run() {
    timer = null;
    inflight = Promise.resolve().then(tick).then(
      () => { backoffMs = 0; lastErrorCode = null; loggedStep = null; },
      failed
    ).finally(() => {
      inflight = null;
      schedule(backoffMs || intervalMs);
    });
  }

  return {
    start(ms) {
      if (running) return;
      intervalMs = Number.isFinite(ms) && ms > 0 ? ms : 250;
      running = true;
      backoffMs = 0;
      lastErrorCode = null;
      loggedStep = null;
      schedule(intervalMs);
    },
    async stop() {
      running = false;
      if (timer) clearTimeout(timer);
      timer = null;
      if (inflight) await inflight;
    },
    status: () => ({ running, backoffMs, lastErrorCode })
  };
}
