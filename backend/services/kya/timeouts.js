// backend/services/kya/timeouts.js — bounded waits, defined once. withTimeout() stops waiting, not the work: the promise it was
// given runs on, and its late result or failure is swallowed (never an unhandled rejection). The timer is always cleared.
export const STORE_TIMEOUT_MS = 3000;
const MAX_TIMER_MS = 2 ** 31 - 1;   // a larger, zero or unreadable delay would fire at once
const fault = (code) => Object.assign(new Error(code), { code });

export function assertTimeoutMs(ms) {
  if (!Number.isInteger(ms) || ms < 1 || ms > MAX_TIMER_MS) throw fault('kya_timeout_invalid');
  return ms;
}
export function withTimeout(promise, ms, code) {
  let timer;
  const late = new Promise((_, reject) => { timer = setTimeout(() => reject(fault(code)), ms); });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}
