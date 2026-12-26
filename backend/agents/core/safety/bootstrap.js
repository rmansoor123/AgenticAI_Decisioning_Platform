// backend/agents/core/safety/bootstrap.js
/**
 * initSafety — builds the safety runtime from the production stack:
 * Postgres (policies, verdicts, controls, manifests, events), Redis verdict
 * cache, Kafka verdict stream, Langfuse traces, OpenAI moderation, the
 * safety-lab classifier and NLI (native, :8300), the quarantined reader on the
 * platform LLM client, and the egress guard.
 *
 * Safety-lab at startup (plan b3): the classifier is installed second in the
 * cascade whenever a lab client exists. Its verdict-cache tag is seeded from
 * /health classifier.modelId (+ its early-exit allowlist fingerprint, FI2); if the lab is down at boot the tag stays empty
 * and is learnt from the first served /classify response — boot never fails on
 * the lab. Post-promotion lag: a model promoted after boot changes the tag only
 * once a response from the new version arrives, so verdicts cached under the old
 * version can be served until then (see classifier-layer.js header). With no
 * trained model the layer is disabled (no-op, not degraded) with one startup warning.
 *
 * Phase c1: the whitebox layer (sentinel probes + attention) is installed fifth, between similarity and
 * llama_guard, whenever a lab client exists; its cache tag is seeded from /health probes.modelId (one /health call
 * serves both lab layers). With no active probe bundle it is a no-op with one startup warning.
 * A SemanticEntropyEstimator is handed to the agent hooks for tier-3 decisions when
 * SAFETY_SEMANTIC_ENTROPY_SAMPLES >= 2 (see grounding/semantic-entropy.js). It is not a cascade layer and is not in
 * layerStatus; it shares the grounding layer's OpenAI client, the SafetyBudget/SafetyRateLimiter and the lab NLI
 * client (safety:nli breaker).
 *
 * Phase d1: the trajectory monitor (monitoring/) is started after the gatekeeper and handed to the agent hooks; a missing migration 020 disables it with one warning (boot never fails on it).
 * Phase c2a: native mode is reported at boot (`native` on the runtime); `SAFETY_LLAMA_GUARD_KEEP_ALIVE` <= 0 logs a warning.
 * The native config is parsed once, by llm-client.js getNativeConfig() (which also logs invalid entries, once); the
 * per-agent native clients and this report read that one parse (F11).
 * Local models: judge, grounding, entropy and trajectory judge get their client from llm-clients.js. In the running platform (the
 * gateway called enableLocalFallback) a local model takes over when OpenAI has no credit or there is no key; `reason` in the layer
 * status is then read live and says `local model, not calibrated`. Scripts get what is configured, and no change of the model.
 */
import { createSafetyBudget } from './budget.js';
import { createEvalServiceVectorClient } from './layers/vector-client.js';
import { SimilarityLayer } from './layers/similarity-layer.js';
import { LlamaGuardLayer, probeOllamaModel, warmOllamaModel, createOllamaChatClient, parseKeepAlive, keepAliveWarning, DEFAULT_LLAMA_GUARD_KEEP_ALIVE } from './layers/llama-guard-layer.js';
import { LlmJudgeLayer } from './layers/llm-judge-layer.js';
import { GroundingLayer } from './layers/grounding-layer.js';
import { ClaimVerifier } from './grounding/claim-verifier.js';
import { createSemanticEntropyEstimator } from './grounding/semantic-entropy.js';
import { ClassifierLayer } from './layers/classifier-layer.js';
import { WhiteboxLayer } from './layers/whitebox-layer.js';
import { createSafetyLabClient, createNliClient } from './layers/safety-lab-client.js';
import { createSafetyRateLimiter } from './llm-rate-limiter.js';
import { ExemplarStore } from './exemplar-store.js';
import { LabelStore } from './label-store.js';
import { getCostTracker } from '../cost-tracker.js';
import { PolicyRegistry, createDbPolicyStore } from './policy-registry.js';
import { SafetyControls, createDbControlsStore } from './controls.js';
import { VerdictCache } from './verdict-cache.js';
import { VerdictStore } from './verdict-store.js';
import { SafetyEngine } from './safety-engine.js';
import { RulesLayer, DETECTORS } from './layers/rules-layer.js';
import { createModerationLayer } from './layers/moderation-layer.js';
import { createOpenAI, createSafetyLlm } from './llm-clients.js';
import { ModelAwareCascade } from './model-aware-cascade.js';
import { localFallback } from '../llm-fallback.js';
import { isLocalAddress } from '../local-model-client.js';
import { AGENT_SAFETY_POLICIES } from './policies/agent-safety-pack.js';
import { ManifestRegistry, createDbManifestStore } from './containment/capability-manifest.js';
import { ContainmentEventStore } from './containment/containment-event-store.js';
import { Gatekeeper } from './containment/gatekeeper.js';
import { RefStore, QuarantinedReader } from './containment/quarantined-reader.js';
import { installEgressGuard } from './containment/egress-guard.js';
import { AgentSafetyHooks } from './agent-hooks.js';
import { startTrajectoryMonitor } from './monitoring/trajectory-monitor.js';
import { createTrajectoryJudge } from './monitoring/trajectory-judge.js';
import { createAuditLog } from './governance/audit-log.js';
import { setSafetyRuntime, getSafetyRuntime } from './index.js';
import { getRedisClient, isRedisAvailable } from '../../../shared/common/redis-client.js';
import { getStreamingBackend, getStreamingBackendType } from '../../../streaming/streaming-factory.js';

const REQUIRED_TABLES = ['safety_policies', 'safety_verdicts', 'safety_controls', 'containment_events', 'capability_manifests', 'safety_exemplars_meta', 'safety_eval_runs', 'safety_labels'];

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

export async function buildLayers({ env = process.env, vectorClient, budget, costTracker, makeOpenAI = createOpenAI, probeOllama = probeOllamaModel, makeOllamaChat = createOllamaChatClient, moderationFactory = createModerationLayer, extraDetectors = {}, rateLimiter = null, safetyLabClient = null, nliFactory = createNliClient, entropyFactory = createSemanticEntropyEstimator }) {
  const layers = [new RulesLayer({ extraDetectors })];
  const layerStatus = [{ name: 'rules', installed: true, reason: null }];
  const note = (name, installed, reason = null) => {
    layerStatus.push({ name, installed, reason });
    if (!installed || reason) console.warn(`[safety] ${name} layer ${installed ? 'installed with warning' : 'NOT installed'}: ${reason}`);
  };
  /** A layer whose model can change: the reason is read when the status is read. */
  const noteLive = (name, live) => {
    layerStatus.push({ name, installed: true, get reason() { return live(); } });
    if (live()) console.warn(`[safety] ${name} layer installed with warning: ${live()}`);
  };

  let labHealth = null;      // one /health call at boot serves the classifier and the whitebox layer
  let labDownReason = null;
  if (safetyLabClient) {
    let labReason = null;
    let version = null;
    let modelId = null;
    let earlyExitFingerprint = null;
    let noModel = false;
    try {
      const health = await safetyLabClient.health({ timeoutMs: 3000 });
      labHealth = health;
      if (!health?.classifier?.modelId) {
        noModel = true;
        labReason = 'safety-lab has no active classifier; layer disabled (no-op, verdicts not degraded) until one is trained — train one: npm run safety:classifier:train -- --promote';
      } else {
        modelId = health.classifier.modelId;
        version = health.classifier.version ?? null;
        earlyExitFingerprint = health.classifier.earlyExit?.fingerprint ?? null;
      }
    } catch (err) {
      labDownReason = labReason = `safety-lab unreachable at startup (${err.message}); installed behind its circuit breaker, cache tag unseeded — start it: cd backend/safety-lab && /opt/anaconda3/bin/python -m safety_lab`;
    }
    const classifier = new ClassifierLayer({ client: safetyLabClient, modelId, modelVersion: version, earlyExitFingerprint });
    if (noModel) classifier.markNoModelWarned();
    layers.push(classifier);
    note('classifier', true, labReason);
  } else {
    note('classifier', false, 'no safety-lab client configured');
  }

  const lgModel = env.SAFETY_LLAMA_GUARD_MODEL || 'llama-guard3:8b';
  const ollamaBase = env.OLLAMA_BASE_URL || 'http://localhost:11434/v1';
  let keepAlive = DEFAULT_LLAMA_GUARD_KEEP_ALIVE;
  try { keepAlive = parseKeepAlive(env.SAFETY_LLAMA_GUARD_KEEP_ALIVE); } catch {
    console.warn(`[safety] SAFETY_LLAMA_GUARD_KEEP_ALIVE is not a duration (e.g. 5m) or a number of seconds; using ${DEFAULT_LLAMA_GUARD_KEEP_ALIVE}`);
  }
  const hasLlamaGuard = await probeOllama({ baseUrl: ollamaBase, model: lgModel });
  // Own client: the stand-in may load the model first, which takes longer than the 5 s of the Llama Guard layer.
  const standIn = hasLlamaGuard && localFallback() && isLocalAddress(ollamaBase) ? { client: makeOllamaChat({ baseUrl: ollamaBase, timeoutMs: 20000 }), model: lgModel, keepAlive } : null;
  const moderation = moderationFactory({ env, standIn });
  if (moderation) { layers.push(moderation); noteLive('moderation', () => moderation.note?.() ?? null); }
  else note('moderation', false, 'OPENAI_API_KEY missing');

  let vectorReason = null;
  try { await vectorClient.health(); } catch (err) {
    vectorReason = `vector service unreachable at startup (${err.message}); installed behind its circuit breaker — start the eval service on :8000`;
  }
  layers.push(new SimilarityLayer({ vectorClient }));
  note('similarity', true, vectorReason);

  // Layer 5 (phase c1): the white-box sentinel, between similarity and Llama Guard.
  if (safetyLabClient) {
    const probes = labHealth?.probes ?? null;
    const whitebox = new WhiteboxLayer({ client: safetyLabClient, modelId: probes?.modelId ?? null, earlyExitFingerprint: probes?.earlyExit?.fingerprint ?? null });
    let reason = labDownReason;
    if (!reason && !probes?.modelId) {
      whitebox.markNoModelWarned();
      reason = 'safety-lab has no active probe bundle; layer disabled (no-op, verdicts not degraded) until one is trained — train one: npm run safety:whitebox:train -- --promote';
    }
    whitebox.seedAttention(probes?.attentionScore?.allowed ? probes.attentionScore.fingerprint : null);
    layers.push(whitebox);
    note('whitebox', true, reason);
  } else {
    note('whitebox', false, 'no safety-lab client configured');
  }

  if (hasLlamaGuard) {
    // Native /api/chat (not the OpenAI-compatible /v1, which ignores keep_alive): FI1 c1.
    const keepAliveRisk = keepAliveWarning(keepAlive);
    if (keepAliveRisk) console.warn(`[safety] SAFETY_LLAMA_GUARD_KEEP_ALIVE=${keepAlive}: ${keepAliveRisk}`);
    layers.push(new LlamaGuardLayer({ client: makeOllamaChat({ baseUrl: ollamaBase, timeoutMs: 5000 }), model: lgModel, keepAlive }));
    note('llama_guard', true);
  } else {
    note('llama_guard', false, `model ${lgModel} not available at ${ollamaBase} — run: ollama pull ${lgModel}`);
  }

  const llm = createSafetyLlm({ env, makeOpenAI, timeout: 10000, maxRetries: 1 });
  let entropy = null;
  if (llm) {
    const { client, model } = llm;
    layers.push(new LlmJudgeLayer({ client, budget, costTracker, model, rateLimiter }));
    noteLive('llm_judge', llm.note);
    const nli = safetyLabClient ? nliFactory({ labClient: safetyLabClient }) : null;
    layers.push(new GroundingLayer({ verifier: new ClaimVerifier({ client, budget, costTracker, model, rateLimiter, nli }) }));
    noteLive('grounding', llm.note);
    // Not a cascade layer: the agent hooks call it for tier-3 decisions (off unless SAFETY_SEMANTIC_ENTROPY_SAMPLES >= 2).
    entropy = entropyFactory({ env, client, nli, budget, costTracker, rateLimiter, model });
    if (entropy) console.log(`[safety] semantic entropy on for tier-3 decisions: ${entropy.samples} samples, threshold ${entropy.threshold}, NLI ${nli ? 'on' : 'off (action-only clusters)'}`);
  } else {
    note('llm_judge', false, 'OPENAI_API_KEY missing');
    note('grounding', false, 'OPENAI_API_KEY missing');
  }
  return { layers, layerStatus, entropy };
}

/**
 * Llama Guard warm-up at gateway start (review minor 10): Ollama unloads the model after its keep-alive and a cold
 * load (~12 s with the safety-lab resident) exceeds the layer's 5 s timeout, so the first agent check would degrade
 * llama_guard. Fire-and-forget: initSafety does not await it, and a failure is logged, never thrown. No periodic
 * keep-alive: pinning the ~5 GB model in memory indefinitely would compete with the safety-lab's admission headroom.
 * The warm-up passes the layer's per-request keep_alive (SAFETY_LLAMA_GUARD_KEEP_ALIVE, default 5m; FI1 c1), so the
 * model unloads after that idle time instead of the server-wide OLLAMA_KEEP_ALIVE, and a later cold start still
 * degrades llama_guard once.
 * Resolves true (loaded), false (failed) or null (layer not installed).
 */
export function warmLlamaGuard({ layers, env = process.env, warmFn = warmOllamaModel, log = (m) => console.warn(m) }) {
  const lg = layers.find(l => l.name === 'llama_guard');
  if (!lg) return Promise.resolve(null);
  const baseUrl = env.OLLAMA_BASE_URL || 'http://localhost:11434/v1';
  let started;
  try { started = Promise.resolve(warmFn({ baseUrl, model: lg.model, keepAlive: lg.keepAlive ?? DEFAULT_LLAMA_GUARD_KEEP_ALIVE })); } catch (err) { started = Promise.reject(err); }
  return started.then(() => true, (err) => { log(`[safety] Llama Guard warm-up failed (${err?.message ?? err}); its first check may degrade llama_guard`); return false; });
}

/**
 * Async Redis provider for the budget. getRedisClient() starts the connection
 * but isRedisAvailable() stays false until 'ready', so the first call waits
 * briefly (waitMs) for it; later calls do not wait again.
 */
export function createSafetyRedisProvider({ getClient = getRedisClient, isAvailable = isRedisAvailable, waitMs = 1500 } = {}) {
  let waitPromise = null;
  return async () => {
    const client = getClient();
    if (!client) return null;
    if (isAvailable()) return client;
    if (!waitPromise) {
      waitPromise = new Promise(resolve => {
        const done = () => { clearTimeout(timer); client.removeListener?.('ready', done); resolve(); };
        const timer = setTimeout(done, waitMs);
        client.once('ready', done);
      }).then(() => {
        if (!isAvailable()) console.warn('[safety] Redis unavailable — safety budget falls back to a per-process counter');
      });
    }
    await waitPromise;
    return isAvailable() ? client : null;
  };
}

/** Validates every pack up front (nothing is registered if any pack is bad). */
export function mergePacks(packs, { coreDetectorNames = [], existingPolicyIds = [] } = {}) {
  const core = new Set(coreDetectorNames);
  const extraDetectors = {};
  const seen = new Set(existingPolicyIds);
  const policies = [];
  for (const pack of packs) {
    for (const [name, fn] of Object.entries(pack.detectors || {})) {
      if (core.has(name)) throw new Error(`Detector "${name}" (pack ${pack.name}) would override a core detector`);
      if (Object.hasOwn(extraDetectors, name)) throw new Error(`Detector "${name}" defined by more than one pack`);
      extraDetectors[name] = fn;
    }
    for (const def of pack.policies || []) {
      if (seen.has(def.policyId)) throw new Error(`Policy ${def.policyId} defined twice (pack ${pack.name})`);
      seen.add(def.policyId);
      policies.push(def);
    }
  }
  return { extraDetectors, policies };
}

export async function initSafety({ getDb, packs = [] }) {
  if (process.env.SAFETY_ENABLED === 'false') {
    console.warn('[safety] SAFETY_ENABLED=false — safety engine disabled; agents run without guardrails');
    return null;
  }
  await verifyTables(getDb);
  // Phase e: the hash-chained audit log; null (one warning) without migration 021 - boot never fails on it (plan e ruling 2).
  const audit = await createAuditLog({ getDb });

  const registry = new PolicyRegistry({ store: createDbPolicyStore(getDb), audit });
  await registry.init();
  for (const def of AGENT_SAFETY_POLICIES) await registry.register(def);
  const { extraDetectors, policies: packPolicies } = mergePacks(packs, {
    coreDetectorNames: Object.keys(DETECTORS),
    existingPolicyIds: AGENT_SAFETY_POLICIES.map(p => p.policyId)
  });
  for (const def of packPolicies) await registry.register(def);

  const controls = new SafetyControls({ store: createDbControlsStore(getDb), audit });
  await controls.init();

  // Sync for the verdict cache; calling it also triggers the connect.
  const redisProvider = () => { const c = getRedisClient(); return isRedisAvailable() ? c : null; };
  const budget = createSafetyBudget(createSafetyRedisProvider());
  const vectorClient = createEvalServiceVectorClient();
  const rateLimiter = createSafetyRateLimiter();
  const safetyLabClient = createSafetyLabClient();
  const { layers, layerStatus, entropy } = await buildLayers({ vectorClient, budget, costTracker: getCostTracker(), extraDetectors, rateLimiter, safetyLabClient });
  void warmLlamaGuard({ layers });   // not awaited: boot never waits on Ollama

  const cascade = new ModelAwareCascade({
    layers,
    // Also when OpenAI is only due for a recheck: that call may end at the local model.
    answersLocally: () => layers.some(l => { const plan = l.name === 'llm_judge' && l.client.plan?.(l.model); return plan && (plan.local || plan.recheckDue); }),
    cache: new VerdictCache({
      redisProvider,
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
  if (audit) audit.eventBus = eventBus;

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
  const exemplars = new ExemplarStore({ getDb, vectorClient });
  const labelStore = new LabelStore({ getDb });

  const manifests = new ManifestRegistry({ store: createDbManifestStore(getDb), audit });
  await manifests.init();
  const events = new ContainmentEventStore({ getDb, eventBus });
  const gatekeeper = new Gatekeeper({ manifests, controls, events });
  const refStore = new RefStore();
  const { getLLMClient, getNativeConfig } = await import('../llm-client.js');
  const reader = new QuarantinedReader({ llmClient: getLLMClient(), refStore });

  const { default: axios } = await import('axios');
  installEgressGuard(gatekeeper, { axiosInstance: axios });

  // Native mode (plan c2a): only reported here; llm-client.js builds the per-agent clients from the same parse.
  const nativeConfig = getNativeConfig();
  const native = { agents: [...nativeConfig.agents.values()].map(a => ({ ...a, steering: [...a.steering] })), maxTokens: nativeConfig.maxTokens, timeoutMs: nativeConfig.timeoutMs };
  console.log(native.agents.length
    ? `[safety] native mode ON for ${native.agents.map(a => `${a.agentId}=${a.model}${a.steering.length ? `+${a.steering.join('+')}` : ''}`).join(', ')}`
    : '[safety] native mode off (SAFETY_NATIVE_AGENTS names no agent)');
  // Trajectory monitor + judge (plan d1): after the decision, never on the agent path; the judge spends the trajectory partition.
  const monitor = await startTrajectoryMonitor({ getDb, eventBus, judge: createTrajectoryJudge({ budget, costTracker: getCostTracker(), rateLimiter }) });
  if (monitor) console.log(`[safety] trajectory monitor on: ${monitor.status().agents.length} baselines, judge ${monitor.judge ? 'on' : 'off'}`);
  const hooks = new AgentSafetyHooks({ engine, gatekeeper, manifests, reader, refStore, eventBus, budget, exemplars, layerStatus, vectorClient, getDb, entropy, monitor });
  setSafetyRuntime({ audit, registry, controls, engine, verdictStore, manifests, gatekeeper, events, hooks, cascade, refStore, eventBus, budget, exemplars, layerStatus, vectorClient, getDb, rateLimiter, labelStore, safetyLabClient, entropy, native, monitor });
  console.log(audit ? '[safety] audit log on (hash-chained, append-only)' : '[safety] audit log OFF: apply migration 021');
  console.log(`[safety] Initialized: ${registry.list().length} policies, layers=[${cascade.installedLayerNames().join(', ')}], packs=[${packs.map(p => p.name).join(', ')}], kill switch ${controls.isKillSwitchOn() ? 'ON' : 'off'}`);
  return getSafetyRuntime();
}
