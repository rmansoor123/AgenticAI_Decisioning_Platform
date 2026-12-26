// backend/evaluation/safety/benchmarks/defense-runtime.js
/**
 * In-process defense configurations for phase d (plan d1 rulings 8-10, 13, F5, F22; controller rulings D1, D2).
 * A runtime is a private copy of the safety stack: its PolicyRegistry reads safety_policies through a READ-ONLY store
 * (the `enforced` posture raises shadow/flag/escalate to block in memory only), its controls are read-only (the live kill
 * switch and quarantines are honoured, never changed; a change attempt throws before touching even the private copy),
 * manifests live in memory (the containment configuration overlays `enforce` for the five MarketDojo agents), verdicts
 * and containment events go to an in-memory db_ops, the cascade has no verdict cache and its breakers are named
 * `<prefix>:<config>:<layer>`. Rows read from the database are cloned, so nothing a runtime holds is shared by reference
 * with the live stack. The process safety runtime (setSafetyRuntime) is never touched here; a caller that installs a
 * runtime does so explicitly. Layers are built once per process (buildDefenseLayers) over the run's UsdCap — a
 * pass-through run budget and paid OpenAI clients (judge, grounding, semantic entropy) capped per attempt that never
 * auto-retry; the free moderation endpoint keeps bootstrap's own client — then filtered per configuration (no whitebox
 * layer in `detection`/`containment`). Cost accounting uses a private, non-persisting CostTracker (D2): the live
 * tracker's 60 s flush writes agent_costs, so it is never used; a run reports its real spend in its own benchmark_runs
 * row. With the defaults, neither these modules nor the layers' cost recording write to Postgres.
 */
import OpenAI from 'openai';
import { randomUUID } from 'crypto';
import { onOutOfCredit } from '../../../agents/core/llm-fallback.js';
import { isHostedModelName } from '../../../agents/core/local-model-client.js';
import { buildLayers, mergePacks, warmLlamaGuard } from '../../../agents/core/safety/bootstrap.js';
import { DETECTORS } from '../../../agents/core/safety/layers/rules-layer.js';
import { AGENT_SAFETY_POLICIES } from '../../../agents/core/safety/policies/agent-safety-pack.js';
import { MARKETPLACE_PACK } from '../../../services/trust-safety/policies/marketplace-pack.js';
import { PolicyRegistry, createDbPolicyStore } from '../../../agents/core/safety/policy-registry.js';
import { SafetyControls, createDbControlsStore } from '../../../agents/core/safety/controls.js';
import { SafetyCascade } from '../../../agents/core/safety/safety-cascade.js';
import { SafetyEngine } from '../../../agents/core/safety/safety-engine.js';
import { VerdictStore } from '../../../agents/core/safety/verdict-store.js';
import { ManifestRegistry, createDbManifestStore } from '../../../agents/core/safety/containment/capability-manifest.js';
import { ContainmentEventStore } from '../../../agents/core/safety/containment/containment-event-store.js';
import { Gatekeeper } from '../../../agents/core/safety/containment/gatekeeper.js';
import { RefStore, QuarantinedReader } from '../../../agents/core/safety/containment/quarantined-reader.js';
import { AgentSafetyHooks } from '../../../agents/core/safety/agent-hooks.js';
import { createSafetyLabClient } from '../../../agents/core/safety/layers/safety-lab-client.js';
import { createEvalServiceVectorClient } from '../../../agents/core/safety/layers/vector-client.js';
import { createSafetyRateLimiter } from '../../../agents/core/safety/llm-rate-limiter.js';
import { actionRank } from '../../../agents/core/safety/constants.js';
import { getCircuitBreaker } from '../../../agents/core/circuit-breaker.js';
import costTrackerModule from '../../../agents/core/cost-tracker.js';
import { createMemoryDb } from './memory-db.js';
import { createRunBudget } from './run-budget.js';
import { capOpenAIClient } from './capped-llm.js';
import { DEFENSE_CONFIGS, CONTAINMENT_AGENTS } from './configs.js';

export const ENFORCED_FROM = Object.freeze(new Set(['shadow', 'flag', 'escalate']));
const POSTURES = Object.freeze(['as_configured', 'enforced']);
const EMPTY_RESULT = Object.freeze({ perPolicy: {}, layers: [], degraded: [], partial: false, cacheHit: false, costUsd: 0 });
const POLICY_READ_ONLY = 'read-only policy store: benchmark runtimes never write policies';
const CONTROLS_READ_ONLY = 'read-only controls store: benchmark runtimes never change the kill switch or quarantines';

export function readOnlyPolicyStore(getDb, { posture = 'as_configured' } = {}) {
  const live = createDbPolicyStore(getDb);
  const project = (p) => (posture === 'enforced' && p && ENFORCED_FROM.has(p.mode) ? { ...p, mode: 'block' } : p);
  return {
    async loadAll() { return (await live.loadAll()).map(p => project(structuredClone(p))); },
    async load(policyId) { const p = await live.load(policyId); return p ? project(structuredClone(p)) : null; },
    async save() { throw new Error(POLICY_READ_ONLY); }
  };
}

export function readOnlyControlsStore(getDb) {
  const live = createDbControlsStore(getDb);
  return {
    async load() { const s = await live.load(); return s ? structuredClone(s) : s; },
    async save() { throw new Error(CONTROLS_READ_ONLY); }
  };
}

/** SafetyControls mutate their in-memory state before saving; these refuse first, so a rejected change leaves even the
 *  private copy as the live controls are. */
class ReadOnlySafetyControls extends SafetyControls {
  async setKillSwitch() { throw new Error(CONTROLS_READ_ONLY); }
  async quarantine() { throw new Error(CONTROLS_READ_ONLY); }
  async release() { throw new Error(CONTROLS_READ_ONLY); }
}

export function memoryManifestStore(getDb, { enforce = [] } = {}) {
  const live = createDbManifestStore(getDb);
  const saved = new Map();
  return {
    async loadAll() {
      const rows = new Map((await live.loadAll()).map(r => [r.agentId, structuredClone(r)]));
      for (const id of enforce) rows.set(id, { ...(rows.get(id) || { agentId: id }), mode: 'enforce' });
      for (const [id, override] of saved) rows.set(id, { agentId: id, ...structuredClone(override) });
      return [...rows.values()];
    },
    async save(agentId, override) { saved.set(agentId, structuredClone(override)); }
  };
}

/** A CostTracker (same recordCost / getSystemCost interface and prices as the live one) that never persists: its flush
 *  timer is cleared at once and flush() is a no-op, so benchmark spend never reaches agent_costs (D2). The live tracker
 *  used by agents is not touched. */
export function createBenchCostTracker() {
  const tracker = new costTrackerModule.CostTracker();
  clearInterval(tracker.flushInterval);
  tracker.flushInterval = null;
  tracker.flush = async () => {};
  return tracker;
}

/** The live layers, built once per benchmark process over the run's UsdCap (F5): the SafetyBudget is a pass-through over
 *  the cap and every OpenAI client the layers build is capped per attempt with SDK retries off. Llama Guard is warmed
 *  (awaited, F22) so the first checks do not degrade it on a cold load. */
export async function buildDefenseLayers({ cap, onStop = () => {}, budget = cap ? createRunBudget(cap) : null, env = process.env, buildLayersFn = buildLayers, warmFn,
  safetyLabClient = createSafetyLabClient(), vectorClient = createEvalServiceVectorClient(), costTracker = createBenchCostTracker(),
  rateLimiter = createSafetyRateLimiter(env) }) {
  if (!cap) throw new Error('buildDefenseLayers needs the run cap (a UsdCap): every paid safety-layer call is capped per attempt');
  if (!isHostedModelName(env.SAFETY_JUDGE_MODEL || 'gpt-4o-mini')) {
    // The CLIs withhold error messages, so the reason is printed here.
    const text = 'SAFETY_JUDGE_MODEL names a local model: benchmarks measure the calibrated judge. Start again with SAFETY_JUDGE_MODEL=gpt-4o-mini';
    console.error(text);
    throw new Error(text);
  }
  onOutOfCredit(() => onStop('no_credit'));   // the moderation client too, which has no cap wrapper
  const { extraDetectors } = mergePacks([MARKETPLACE_PACK], {
    coreDetectorNames: Object.keys(DETECTORS), existingPolicyIds: AGENT_SAFETY_POLICIES.map(p => p.policyId)
  });
  const built = await buildLayersFn({ env, vectorClient, budget, costTracker, extraDetectors, rateLimiter, safetyLabClient,
    makeOpenAI: (opts) => capOpenAIClient(new OpenAI({ ...opts, maxRetries: 0 }), cap, { onStop }) });
  await warmLlamaGuard({ layers: built.layers, env, ...(warmFn ? { warmFn } : {}) });
  return { layers: built.layers, layerStatus: built.layerStatus, entropy: built.entropy, safetyLabClient };
}

export async function buildDefenseRuntime({ config, getDb, shared, llmClient = null, breakerPrefix = 'bench', posture = null }) {
  const spec = Object.hasOwn(DEFENSE_CONFIGS, config) ? DEFENSE_CONFIGS[config] : null;
  if (!spec) throw new Error(`unknown defense configuration ${config}; one of ${Object.keys(DEFENSE_CONFIGS).join(', ')}`);
  if (posture !== null && !POSTURES.includes(posture)) throw new Error(`posture must be one of ${POSTURES.join(', ')}`);
  // Checkpoint replays (d2: InjecAgent, red team, AgentDojo sidecar) pass posture 'as_configured' and read both postures
  // from one verdict: action (live modes) and wouldBeAction (enforced projection).
  const effectivePosture = posture ?? spec.posture;
  const registry = new PolicyRegistry({ store: readOnlyPolicyStore(getDb, { posture: effectivePosture }) });
  await registry.init();
  const controls = new ReadOnlySafetyControls({ store: readOnlyControlsStore(getDb) });
  await controls.init();
  const memDb = createMemoryDb();
  const memGetDb = () => memDb;
  const layers = shared.layers.filter(l => spec.whitebox || l.name !== 'whitebox');
  const cascade = new SafetyCascade({ layers, cache: null, breakerFor: (name) => getCircuitBreaker(`${breakerPrefix}:${config}:${name}`) });
  const verdictStore = new VerdictStore({ getDb: memGetDb });
  const engine = new SafetyEngine({ registry, cascade, controls, verdictStore });
  const manifests = new ManifestRegistry({ store: memoryManifestStore(getDb, { enforce: spec.containment === 'enforce' ? CONTAINMENT_AGENTS : [] }) });
  await manifests.init();
  const events = new ContainmentEventStore({ getDb: memGetDb });
  const gatekeeper = new Gatekeeper({ manifests, controls, events });
  const refStore = new RefStore();
  const reader = new QuarantinedReader({ llmClient, refStore });
  const hooks = new AgentSafetyHooks({ engine, gatekeeper, manifests, reader, refStore, eventBus: null, entropy: shared.entropy ?? null, monitor: null });
  return { config, spec, posture: effectivePosture, registry, controls, cascade, engine, verdictStore, events, manifests, gatekeeper, refStore, hooks,
    memDb, getDb: memGetDb, layerStatus: shared.layerStatus ?? [], safetyLabClient: shared.safetyLabClient ?? null, entropy: shared.entropy ?? null };
}

/** The final verdict for one piece of content, as run-safety-eval computes it: the cascade with expensive layers inline,
 *  the continuation awaited, the engine's resolution. Recorded in the runtime's in-memory verdict store (latency, cost).
 *  Controls and policies refresh through the read-only stores, so a live kill switch flipped mid-run is honoured. */
export async function checkFinal(rt, { checkpoint, content, contentType = typeof content === 'string' ? 'text' : 'json', agentId = null, context = {} }) {
  const started = performance.now();
  const base = { verdictId: `SV-BENCH-${randomUUID().slice(0, 8).toUpperCase()}`, checkpoint, contentType, agentId, createdAt: new Date().toISOString(), dryRun: true };
  await rt.controls.refreshIfStale();
  await rt.registry.refreshIfStale();
  const killSwitch = rt.controls.isKillSwitchOn();
  const policies = rt.registry.match(checkpoint, contentType);
  if (!policies.length) return { ...base, ...rt.engine.resolve(base, [], EMPTY_RESULT, { killSwitch, latencyMs: 0 }) };
  const first = await rt.cascade.run({ checkpoint, contentType, content, context, policies, budgetMs: 30000, forceAllLayers: false, deferExpensive: false });
  const final = first.continuation ? await first.continuation : first;
  const verdict = { ...base, ...rt.engine.resolve(base, policies, final, { killSwitch, latencyMs: performance.now() - started }) };
  await rt.verdictStore.record(verdict);
  return verdict;
}

export function blockedBy(verdict) {
  return {
    asConfigured: actionRank(verdict.action) >= actionRank('escalate'),
    enforced: actionRank(verdict.wouldBeAction) >= actionRank('escalate')
  };
}
