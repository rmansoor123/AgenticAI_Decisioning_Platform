// backend/services/kya/redis-reconnect.js — the shared Redis client gives up for good after three failed retries (ioredis
// status `end`) and is never replaced, so one Redis restart would refuse signed requests until the gateway restarts. Whoever
// asks here whether Redis is available also starts a new connection of that client when it has ended: one at a time, at most
// one per everyMs, never awaited (the caller is answered "not available" as before), its rejection swallowed (the client logs
// its own errors). connect() works from `end` (ioredis 5.10: it rejects only while connecting, connected or ready), and one
// that fails ends again at once, because the client's retry count is reset only by a success. stop(), at shutdown, is final:
// asking the shared module for its client after closeRedis() would create a new one.
import { performance } from 'perf_hooks';

export const RECONNECT_EVERY_MS = 5000;

export function reconnectingRedis({ getRedis, isRedisAvailable, now = () => performance.now(), everyMs = RECONNECT_EVERY_MS }) {
  let stopped = false; let connecting = false; let lastAt = -Infinity;
  const connect = async () => {
    connecting = true;
    lastAt = now();
    try { await getRedis().connect(); } catch { /* Redis is still away: tried again later */ } finally { connecting = false; }
  };
  return {
    getRedis,
    isRedisAvailable() {
      if (isRedisAvailable?.()) return true;
      if (stopped || connecting || now() - lastAt < everyMs) return false;
      let ended = false;
      try { ended = getRedis?.()?.status === 'end'; } catch { /* no client */ }
      if (ended) connect();
      return false;
    },
    stop() { stopped = true; }
  };
}
