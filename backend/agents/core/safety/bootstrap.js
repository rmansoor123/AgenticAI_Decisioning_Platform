// backend/agents/core/safety/bootstrap.js
/**
 * initSafety — builds the safety runtime from the production stack:
 * Postgres (policies, verdicts, controls, manifests, events), Redis verdict
 * cache, Kafka verdict stream, Langfuse traces, OpenAI moderation, the
 * quarantined reader on the platform LLM client, and the egress guard.
 */
import { PolicyRegistry, createDbPolicyStore } from './policy-registry.js';
import { SafetyControls, createDbControlsStore } from './controls.js';
import { SafetyCascade } from './safety-cascade.js';
import { VerdictCache } from './verdict-cache.js';
import { VerdictStore } from './verdict-store.js';
import { SafetyEngine } from './safety-engine.js';
import { RulesLayer } from './layers/rules-layer.js';
import { createModerationLayer } from './layers/moderation-layer.js';
import { AGENT_SAFETY_POLICIES } from './policies/agent-safety-pack.js';
import { ManifestRegistry, createDbManifestStore } from './containment/capability-manifest.js';
import { ContainmentEventStore } from './containment/containment-event-store.js';
import { Gatekeeper } from './containment/gatekeeper.js';
import { RefStore, QuarantinedReader } from './containment/quarantined-reader.js';
import { installEgressGuard } from './containment/egress-guard.js';
import { AgentSafetyHooks } from './agent-hooks.js';
import { setSafetyRuntime, getSafetyRuntime } from './index.js';
import { getRedisClient, isRedisAvailable } from '../../../shared/common/redis-client.js';
import { getStreamingBackend, getStreamingBackendType } from '../../../streaming/streaming-factory.js';

const REQUIRED_TABLES = ['safety_policies', 'safety_verdicts', 'safety_controls', 'containment_events', 'capability_manifests'];

async function verifyTables(getDb) {
  const missing = [];
  for (const table of REQUIRED_TABLES) {
    try {
      await getDb().count(table);
    } catch {
      missing.push(table);
    }
  }
  if (missing.length) {
    throw new Error(`Missing safety tables: ${missing.join(', ')}. Apply backend/shared/common/init-postgres.sql (see Task 1 Step 5).`);
  }
}

export async function initSafety({ getDb }) {
  if (process.env.SAFETY_ENABLED === 'false') {
    console.warn('[safety] SAFETY_ENABLED=false — safety engine disabled; agents run without guardrails');
    return null;
  }
  await verifyTables(getDb);

  const registry = new PolicyRegistry({ store: createDbPolicyStore(getDb) });
  await registry.init();
  for (const def of AGENT_SAFETY_POLICIES) await registry.register(def);

  const controls = new SafetyControls({ store: createDbControlsStore(getDb) });
  await controls.init();

  const layers = [new RulesLayer()];
  const moderation = createModerationLayer();
  if (moderation) layers.push(moderation);
  else console.warn('[safety] OPENAI_API_KEY missing — moderation layer NOT installed');

  const cascade = new SafetyCascade({
    layers,
    cache: new VerdictCache({
      redisProvider: () => (isRedisAvailable() ? getRedisClient() : null),
      ttlSeconds: Number(process.env.SAFETY_CACHE_TTL_SECONDS || 86400)
    })
  });

  let eventBus = null;
  try {
    const mod = await import('../../../gateway/websocket/event-bus.js');
    eventBus = mod.getEventBus();
  } catch (err) {
    console.warn('[safety] event bus unavailable:', err.message);
  }

  let traceCollector = null;
  try {
    const { getObservabilityTraceCollector } = await import('../observability-factory.js');
    traceCollector = await getObservabilityTraceCollector();
  } catch (err) {
    console.warn('[safety] trace collector unavailable:', err.message);
  }

  const verdictStore = new VerdictStore({
    getDb,
    eventBus,
    traceCollector,
    getStreaming: async () => {
      const engine = await getStreamingBackend();
      return getStreamingBackendType() === 'kafka' ? engine : null;
    }
  });
  const engine = new SafetyEngine({ registry, cascade, controls, verdictStore });

  const manifests = new ManifestRegistry({ store: createDbManifestStore(getDb) });
  await manifests.init();
  const events = new ContainmentEventStore({ getDb, eventBus });
  const gatekeeper = new Gatekeeper({ manifests, controls, events });
  const refStore = new RefStore();
  const { getLLMClient } = await import('../llm-client.js');
  const reader = new QuarantinedReader({ llmClient: getLLMClient(), refStore });

  const { default: axios } = await import('axios');
  installEgressGuard(gatekeeper, { axiosInstance: axios });

  const hooks = new AgentSafetyHooks({ engine, gatekeeper, manifests, reader, refStore, eventBus });
  setSafetyRuntime({ registry, controls, engine, verdictStore, manifests, gatekeeper, events, hooks, cascade, refStore, eventBus });
  console.log(`[safety] Initialized: ${registry.list().length} policies, layers=[${cascade.installedLayerNames().join(', ')}], kill switch ${controls.isKillSwitchOn() ? 'ON' : 'off'}`);
  return getSafetyRuntime();
}
