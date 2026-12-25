// backend/evaluation/kya/memory-redis.js — evaluation and tests only (never production: memory-query-db-guard): the counters
// of services/kya/rate-limit.js (MULTI INCR + PEXPIRE) in memory, so that limits without a memory fallback (applications) can
// be replayed offline. `available` false reads as a Redis that is not ready.
export class MemoryRedis {
  constructor({ clock = Date.now, available = true } = {}) {
    Object.assign(this, { clock, available });
    this.counters = new Map();   // key -> { n, until }
  }
  multi() {
    const ops = [];
    const chain = {
      incr: (key) => { ops.push(() => { const now = this.clock(); const c = this.counters.get(key); const n = c && c.until > now ? c.n + 1 : 1; this.counters.set(key, { n, until: c?.until > now ? c.until : Infinity }); return n; }); return chain; },
      pexpire: (key, ms) => { ops.push(() => { this.counters.get(key).until = this.clock() + ms; return 1; }); return chain; },
      exec: async () => ops.map(op => [null, op()])
    };
    return chain;
  }
}
