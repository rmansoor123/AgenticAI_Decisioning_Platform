// backend/evaluation/kya/memory-nonce-store.js — evaluation and tests only (never production: memory-query-db-guard). The
// same claim() contract as services/kya/nonce-store.js.
export class MemoryNonceStore {
  constructor({ clock = Date.now, available = true } = {}) {
    Object.assign(this, { clock, available });
    this.keys = new Map();
    this.stats = { claimed: 0, seen: 0, unavailable: 0 };
  }
  async claim(hash, ttlMs) {
    if (!this.available || typeof hash !== 'string' || hash === '' || !Number.isSafeInteger(ttlMs) || ttlMs < 1) { this.stats.unavailable++; return 'unavailable'; }
    const now = this.clock();
    for (const [k, exp] of this.keys) if (exp <= now) this.keys.delete(k);
    if (this.keys.has(hash)) { this.stats.seen++; return 'seen'; }
    this.keys.set(hash, now + ttlMs);
    this.stats.claimed++;
    return 'claimed';
  }
  status() { return { backend: 'memory', available: this.available, ...this.stats }; }
}
