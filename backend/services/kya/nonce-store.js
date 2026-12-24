// backend/services/kya/nonce-store.js — replay protection (spec §5, plan K1 R4, ruling 8): one Redis key per nonce hash,
// SET NX PX with TTL = NONCE_TTL_MS (70 s, longer than the acceptance window). claim() -> 'claimed' (first sight), 'seen'
// (a replay) or 'unavailable' (Redis not configured / not ready / error / unexpected reply / slower than timeoutMs, or a hash
// or TTL that could not protect anything): the verifier maps 'unavailable' to unverified replay_check_unavailable — never
// verified. A claim that timed out may still have been stored: the caller signs again with a new nonce. Keys hold keyed
// hashes only. Never logs a value.
import { errorCode } from './constants.js';

export const NONCE_PREFIX = 'kya:nonce:v1';

export const withTimeout = (p, ms) => {
  let timer;
  const t = new Promise((_, rej) => { timer = setTimeout(() => rej(Object.assign(new Error('redis_timeout'), { code: 'redis_timeout' })), ms); timer.unref?.(); });
  return Promise.race([p, t]).finally(() => clearTimeout(timer));
};

export class RedisNonceStore {
  constructor({ getRedis, isAvailable, prefix = NONCE_PREFIX, timeoutMs = 50 }) {
    Object.assign(this, { getRedis, isAvailable, prefix, timeoutMs });
    this.stats = { claimed: 0, seen: 0, unavailable: 0, lastFailureCode: null };
  }
  _unavailable(code) {
    this.stats.unavailable++;
    this.stats.lastFailureCode = code;
    return 'unavailable';
  }
  async claim(hash, ttlMs) {
    if (typeof hash !== 'string' || hash === '' || !Number.isSafeInteger(ttlMs) || ttlMs < 1) return this._unavailable('claim_invalid');
    try {
      const client = this.isAvailable?.() ? this.getRedis?.() : null;
      if (!client) return this._unavailable('redis_unavailable');
      const r = await withTimeout(client.set(`${this.prefix}:${hash}`, '1', 'PX', ttlMs, 'NX'), this.timeoutMs);
      if (r === 'OK') { this.stats.claimed++; return 'claimed'; }
      if (r === null) { this.stats.seen++; return 'seen'; }
      return this._unavailable('redis_unexpected_reply');
    } catch (err) { return this._unavailable(errorCode(err)); }
  }
  status() {
    let available = false;
    try { available = Boolean(this.isAvailable?.()); } catch { /* not available */ }
    return { backend: 'redis', available, ...this.stats };
  }
}
