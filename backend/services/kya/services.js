// backend/services/kya/services.js — the one composition of the KYA K1 services (plan K1 ruling 17), used by boot (live
// stack) and by the integration test (production stack, in process). Reached by boot only through a dynamic import, so a
// bad module or data file is config_invalid:<code>, never a gateway crash.
import { createKeyedHasher } from '../../agents/core/agent-identity/hashing.js';
import { createKyaStores, createCheckoutRead } from './stores.js';
import { KyaPublisher } from './events.js';
import { RegistryService } from './registry.js';
import { PrincipalService } from './principals.js';
import { MandateService } from './mandates.js';
import { RedisNonceStore } from './nonce-store.js';
import { RateLimiter } from './rate-limit.js';
import { reconnectingRedis } from './redis-reconnect.js';
import { PendingCap } from './pending-cap.js';
import { KyaVerifier } from './verifier.js';
import { KyaStreamMonitor } from './monitor.js';
import { loadKybData } from './kyb.js';
import { PageScanner, SCAN_POLICY_ID } from './page-scan.js';
import { HijackDetector, HIJACK_CONFIG } from './hijack.js';

export function buildKyaServices({ getDb, secret, origin, config, getStreaming, getRedis, isRedisAvailable, getAudit, getSafetyRuntime = () => null, simRunTags = false, clock = Date.now, nonceStore = null }) {
  const hasher = createKeyedHasher(secret);
  const stores = createKyaStores({ getDb });
  const publisher = new KyaPublisher({ getStreaming });
  const redis = reconnectingRedis({ getRedis, isRedisAvailable });
  const nonces = nonceStore ?? new RedisNonceStore({ getRedis: redis.getRedis, isAvailable: redis.isRedisAvailable, timeoutMs: config.redisTimeoutMs });
  const rateLimiter = new RateLimiter({ getRedis: redis.getRedis, isAvailable: redis.isRedisAvailable, limits: config.rateLimits, timeoutMs: config.redisTimeoutMs, clock });
  const registry = new RegistryService({ stores, hasher, publisher, getAudit, kybData: loadKybData(), pendingCap: new PendingCap({ stores, max: config.maxPendingOperators }), clock });
  const principals = new PrincipalService({ stores, hasher, publisher, clock });
  const mandates = new MandateService({ stores, hasher, publisher, nonceStore: nonces, clock });
  const verifier = new KyaVerifier({ stores, hasher, nonceStore: nonces, rateLimiter, registry, mandates, checkoutRead: createCheckoutRead({ getDb, stores }), publisher, origin, simRunTags, clock });
  // The safety runtime is asked at each scan: it can start after KYA, and without it a scan is degraded.
  const scanner = new PageScanner({ stores, getCascade: () => getSafetyRuntime?.()?.cascade ?? null, getPolicy: () => getSafetyRuntime?.()?.registry?.get(SCAN_POLICY_ID) ?? null, config: HIJACK_CONFIG, clock });
  const hijack = new HijackDetector({ stores, scanner, config: HIJACK_CONFIG, clock });
  return { verifier, publisher, nonceStore: nonces, rateLimiter, stopRedisReconnect: redis.stop, services: { stores, hasher, registry, principals, mandates, scanner, hijack } };
}
export const createKyaMonitor = ({ stores, streaming }) => new KyaStreamMonitor({ stores, streaming });
