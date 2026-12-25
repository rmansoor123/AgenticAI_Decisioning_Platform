// backend/services/kya/services.js — the one composition of the KYA services (plan K1 ruling 17), used by boot (live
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
import { SteerScanner, steerOff } from './steer-scan.js';
import { LaterAssessments } from './later-assessment.js';
import { HijackDetector, HIJACK_CONFIG } from './hijack.js';
import { KYA_ACTIONS_CONFIG } from './actions.js';
import { KyaExecutor } from './executor.js';
import { createKyaRiskEvents } from './risk-events.js';
import { VerificationService } from './verification-service.js';
import { SettlementService } from './settlement.js';

/** `pageScoreClient` (plan K5): asks the safety lab's page classifier; null leaves it off. Only boot passes one, so an offline replay or a
 *  test never calls the lab. */
export function buildKyaServices({ getDb, secret, origin, config, getStreaming, getRedis, isRedisAvailable, getAudit, getSafetyRuntime = () => null, simRunTags = false, clock = Date.now, nonceStore = null, pageScoreClient = null }) {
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
  const steer = pageScoreClient ? new SteerScanner({ stores, client: pageScoreClient, config: HIJACK_CONFIG, clock }) : null;
  const scanner = new PageScanner({ stores, getCascade: () => getSafetyRuntime?.()?.cascade ?? null, getPolicy: () => getSafetyRuntime?.()?.registry?.get(SCAN_POLICY_ID) ?? null, config: HIJACK_CONFIG, clock, steer });
  const hijack = new HijackDetector({ stores, scanner, config: HIJACK_CONFIG, clock, steer });
  return { verifier, publisher, nonceStore: nonces, rateLimiter, stopRedisReconnect: redis.stop, services: { stores, hasher, registry, principals, mandates, scanner, hijack, steer: steer ?? steerOff(HIJACK_CONFIG) } };
}
/** What needs migration 031, built apart so that K1 runs without it. `services` are those of buildKyaServices: the settlement
 *  must use the same MandateService (its lock). The safety runtime is asked at each decision; without it every action is shadow. */
export function buildKyaVerification({ getDb, services, getSafetyRuntime = () => null, clock = Date.now, observers = [] }) {
  const { stores, hijack, mandates } = services;
  const { reviewFromLevel } = HIJACK_CONFIG;
  const safety = (part) => () => getSafetyRuntime?.()?.[part] ?? null;
  const executor = new KyaExecutor({ stores, getRegistry: safety('registry'), getControls: safety('controls'), getAudit: safety('audit'), clock });
  const riskEvents = createKyaRiskEvents({ getDb, reviewFromLevel, clock });
  const config = { ...KYA_ACTIONS_CONFIG, reviewFromLevel };
  const settlement = new SettlementService({ stores, mandates, clock });
  const later = hijack.steer ? new LaterAssessments({ stores, hijack, steer: hijack.steer, executor, config, withLock: settlement.withLock, clock }) : null;
  return { verification: new VerificationService({ stores, hijack, executor, riskEvents, config, clock, observers, later }), settlement };
}
export const createKyaMonitor = ({ stores, streaming, verification = null, settlement = null, steer = null }) => new KyaStreamMonitor({ stores, streaming, verification, settlement, steer });
