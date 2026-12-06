// backend/agents/core/safety/verdict-cache.js
/**
 * Verdict cache — Redis when available (shared across instances), with a
 * bounded in-memory fallback. Keys include policy versions, so editing a
 * policy naturally invalidates its cached verdicts.
 */
import { createHash } from 'crypto';

export class VerdictCache {
  constructor({ redisProvider = () => null, ttlSeconds = 86400, maxMemoryEntries = 5000 } = {}) {
    this.redisProvider = redisProvider;
    this.ttlSeconds = ttlSeconds;
    this.maxMemoryEntries = maxMemoryEntries;
    this.memory = new Map();
  }

  static key(parts) {
    return 'safety:verdict:' + createHash('sha256').update(parts.join('␟')).digest('hex');
  }

  async get(key) {
    const redis = this.redisProvider();
    if (redis) {
      try {
        const raw = await redis.get(key);
        return raw ? JSON.parse(raw) : null;
      } catch (err) {
        console.warn('[safety-cache] Redis get failed, using memory:', err.message);
      }
    }
    const entry = this.memory.get(key);
    if (!entry) return null;
    if (entry.expiresAt < Date.now()) {
      this.memory.delete(key);
      return null;
    }
    return structuredClone(entry.value);
  }

  async set(key, value) {
    const redis = this.redisProvider();
    if (redis) {
      try {
        await redis.set(key, JSON.stringify(value), 'EX', this.ttlSeconds);
        return;
      } catch (err) {
        console.warn('[safety-cache] Redis set failed, using memory:', err.message);
      }
    }
    if (this.memory.size >= this.maxMemoryEntries) {
      this.memory.delete(this.memory.keys().next().value);
    }
    this.memory.set(key, { value: structuredClone(value), expiresAt: Date.now() + this.ttlSeconds * 1000 });
  }
}
