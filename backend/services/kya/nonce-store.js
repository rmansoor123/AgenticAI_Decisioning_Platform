// backend/services/kya/nonce-store.js — replay protection (spec §5, plan K1 R4, ruling 8): one Redis key per nonce hash,
// SET NX PX with TTL = NONCE_TTL_MS (70 s, longer than the acceptance window). claim() -> 'claimed' (first sight), 'seen'
// (a replay) or 'unavailable' (Redis not configured / not ready / error / unexpected reply / slower than timeoutMs, or a hash
// or TTL that could not protect anything): the verifier maps 'unavailable' to unverified replay_check_unavailable — never
// verified. A claim that timed out may still have been stored: the caller signs again with a new nonce. Keys hold keyed
// hashes only. Logs codes only, each once; never a value.
import { safeErrorCode } from './constants.js';
import { withTimeout as bounded } from './timeouts.js';

export const NONCE_PREFIX = 'kya:nonce:v1';
/** The claim and the key's rate count in one step: only a nonce that is new is counted, so copies cannot use up a key's
 *  limit. Answers 0 for a replay, else the count. */
export const CLAIM_AND_COUNT = `if not redis.call('SET', KEYS[1], '1', 'PX', ARGV[1], 'NX') then return 0 end
local n = redis.call('INCR', KEYS[2])
redis.call('PEXPIRE', KEYS[2], ARGV[2])
return n`;

/** A wait for Redis; the longer waits for the database are in timeouts.js. */
export const withTimeout = (p, ms) => bounded(p, ms, 'redis_timeout');

export class RedisNonceStore {
  constructor({ getRedis, isAvailable, prefix = NONCE_PREFIX, timeoutMs = 50, log = (m) => console.warn(m) }) {
    Object.assign(this, { getRedis, isAvailable, prefix, timeoutMs, log });
    this.logged = new Set();
    this.stats = { claimed: 0, seen: 0, unavailable: 0, lastFailureCode: null };
  }
  _unavailable(code) {
    this.stats.unavailable++;
    this.stats.lastFailureCode = code;
    return 'unavailable';
  }
  /** The open status shows a Redis or network code as dependency_error: the log keeps it. */
  _logged(code) {
    if (!this.logged.has(code)) {
      this.logged.add(code);
      try { this.log(`[kya] replay store failed: code=${code}`); } catch { /* logging never changes an answer */ }
    }
    return code;
  }
  /** `counter` (rate-limit.js counterFor, optional) is counted in the same step when the nonce is new: `counter.count`. */
  async claim(hash, ttlMs, counter = null) {
    if (typeof hash !== 'string' || hash === '' || !Number.isSafeInteger(ttlMs) || ttlMs < 1) return this._unavailable('claim_invalid');
    try {
      const client = this.isAvailable?.() ? this.getRedis?.() : null;
      if (!client) return this._unavailable('redis_unavailable');
      if (counter) {
        const n = await withTimeout(client.eval(CLAIM_AND_COUNT, 2, `${this.prefix}:${hash}`, counter.key, ttlMs, counter.ttlMs), this.timeoutMs);
        if (!Number.isSafeInteger(n) || n < 0) return this._unavailable('redis_unexpected_reply');
        if (n === 0) { this.stats.seen++; return 'seen'; }
        counter.count = n;
        this.stats.claimed++;
        return 'claimed';
      }
      const r = await withTimeout(client.set(`${this.prefix}:${hash}`, '1', 'PX', ttlMs, 'NX'), this.timeoutMs);
      if (r === 'OK') { this.stats.claimed++; return 'claimed'; }
      if (r === null) { this.stats.seen++; return 'seen'; }
      return this._unavailable('redis_unexpected_reply');
    } catch (err) { return this._unavailable(this._logged(safeErrorCode(err))); }
  }
  status() {
    let available = false;
    try { available = Boolean(this.isAvailable?.()); } catch { /* not available */ }
    return { backend: 'redis', available, ...this.stats };
  }
}
