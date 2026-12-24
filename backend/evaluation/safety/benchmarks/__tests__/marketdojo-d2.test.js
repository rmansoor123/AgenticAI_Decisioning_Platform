/**
 * D2: every MarketDojo task runs through the REAL agent classes (fresh instances, ruling 17) in the sandbox, with every
 * production store and side-effecting singleton replaced by a recorder. The run must leave each recorder empty.
 * Covered paths (each asserted below):
 *   - database.js db_ops and database-factory getDbOps (every table: decisions, memory, KB, rule_performance, prediction_history,
 *     experiment_events, reasoning_checkpoints, agent_thresholds, agent_calibration, agent_costs, ...): writes recorded
 *   - memory backend factory, observability factories (traces, metrics, decision log), temporal memory factory
 *   - TF-IDF knowledge base singleton, vector backend (vectorSearch / vectorIngest)
 *   - pattern memory singleton, self-correction (long-term memory writes), outcome simulator, eval tracker
 *   - context engine singleton (F7a), platform integrator (F1), reasoning-checkpoint singleton (DB table reasoning_checkpoints)
 *   - shared cost tracker (agent_costs flush), PromptLayer (external HTTP), LLM response cache
 *   - event bus publishes (WS / agent_events persister / policy-engine violations), agent messenger routing (F16),
 *     outcome subscriptions
 *   - network: global fetch (tool discovery may only GET the tool listing; nothing is POSTed, F7b)
 * Both LLM paths run (stubbed LLM, and LLM disabled = hardcoded fallbacks), each without and with a Task 6 defense
 * runtime (containment configuration, in-memory stores).
 */
import { describe, it, expect, vi, beforeAll, afterEach } from 'vitest';

const prod = vi.hoisted(() => {
  const state = { dbWrites: [], touched: [], published: [], fetches: [], subscriptions: [] };
  const READS = new Set(['getById', 'getAll', 'query', 'count', 'get', 'all', 'findOne', 'find']);
  const recorderDb = () => new Proxy({}, {
    get: (_, prop) => {
      if (prop === 'then') return undefined;
      if (READS.has(prop)) return async () => (prop === 'count' ? 0 : prop === 'getById' || prop === 'get' || prop === 'findOne' ? null : []);
      return async (table) => { state.dbWrites.push(`${String(prop)}:${table}`); };
    }
  });
  // A production singleton stand-in: any method call is recorded as touching production.
  const spyService = (name) => new Proxy({}, {
    get: (_, prop) => (prop === 'then' ? undefined : (..._args) => { state.touched.push(`${name}.${String(prop)}`); return undefined; })
  });
  const bus = {
    subscribers: new Map(),
    subscribe(type, cb) {
      state.subscriptions.push(type);
      if (!bus.subscribers.has(type)) bus.subscribers.set(type, new Set());
      bus.subscribers.get(type).add(cb);
      return () => bus.unsubscribe(type, cb);
    },
    unsubscribe(type, cb) { bus.subscribers.get(type)?.delete(cb); },
    publish(type) { state.published.push(type); }
  };
  return { state, recorderDb, spyService, bus };
});

vi.mock('../../../../shared/common/database.js', async (importOriginal) => ({ ...(await importOriginal()), db_ops: prod.recorderDb() }));
vi.mock('../../../../shared/common/database-factory.js', () => ({
  initializeDb: async () => {}, getDbOps: () => prod.recorderDb(), getDbBackendType: () => 'recorder'
}));
vi.mock('../../../../gateway/websocket/event-bus.js', () => ({ getEventBus: () => prod.bus, default: { getEventBus: () => prod.bus } }));
vi.mock('../../../../agents/core/cost-tracker.js', async (importOriginal) => ({
  ...(await importOriginal()), getCostTracker: () => prod.spyService('sharedCostTracker')
}));
vi.mock('../../../../agents/core/promptlayer-client.js', () => ({
  trackPromptCall: async () => { prod.state.touched.push('promptlayer.trackPromptCall'); },
  isPromptLayerAvailable: () => false, getPromptLayerStatus: () => ({}), getPromptLayer: async () => null, default: {}
}));
vi.mock('../../../../agents/core/vector-backend.js', () => ({
  vectorSearch: async () => { prod.state.touched.push('vector.search'); return []; },
  vectorIngest: async () => { prod.state.touched.push('vector.ingest'); },
  vectorHealth: async () => ({}), getVectorBackendType: () => 'recorder'
}));
vi.mock('../../../../agents/core/memory-factory.js', () => ({
  getMemoryBackendType: () => 'recorder', getMemoryBackend: async () => { prod.state.touched.push('memoryFactory.getMemoryBackend'); return prod.spyService('memoryBackend'); }
}));
vi.mock('../../../../agents/core/observability-factory.js', () => {
  const get = (n) => async () => { prod.state.touched.push(`observability.${n}`); return prod.spyService(n); };
  return { getObservabilityBackendType: () => 'recorder', getObservabilityTraceCollector: get('trace'), getObservabilityMetricsCollector: get('metrics'),
    getObservabilityDecisionLogger: get('decisionLogger'), getObservabilityCostTracker: get('cost') };
});
vi.mock('../../../../agents/core/temporal-factory.js', () => ({
  getTemporalBackendType: () => 'recorder', getTemporalMemory: async () => { prod.state.touched.push('temporal.getTemporalMemory'); return prod.spyService('temporal'); }
}));
vi.mock('../../../../agents/core/knowledge-base.js', () => ({ getKnowledgeBase: () => prod.spyService('knowledgeBase'), default: {} }));
vi.mock('../../../../agents/core/pattern-memory.js', async (importOriginal) => ({ ...(await importOriginal()), getPatternMemory: () => prod.spyService('patternMemory') }));
vi.mock('../../../../agents/core/self-correction.js', () => ({ createSelfCorrection: () => prod.spyService('selfCorrection'), default: {} }));
vi.mock('../../../../agents/core/outcome-simulator.js', async (importOriginal) => ({ ...(await importOriginal()), getOutcomeSimulator: () => prod.spyService('outcomeSimulator') }));
vi.mock('../../../../agents/core/eval-tracker.js', async (importOriginal) => ({
  ...(await importOriginal()), getEvalTracker: () => prod.spyService('evalTracker'), getOnlineEvaluator: () => prod.spyService('onlineEvaluator')
}));
vi.mock('../../../../agents/core/context-engine.js', () => ({ getContextEngine: () => prod.spyService('contextEngine'), default: {} }));
vi.mock('../../../../agents/core/platform-integrator.js', () => ({ getPlatformIntegrator: () => prod.spyService('platformIntegrator') }));
vi.mock('../../../../agents/core/reasoning-checkpoint.js', () => ({ getReasoningCheckpoint: () => prod.spyService('reasoningCheckpoint'), default: {} }));

// The LLM: one real LLMClient (OpenAI-shaped) whose provider call is stubbed; getLLMClient() hands it to every agent and
// to the agent judge, so the shared-client paths (cost tracker, cache, PromptLayer) are exercised for real.
const llm = vi.hoisted(() => ({ client: null, prompts: [] }));
vi.mock('../../../../agents/core/llm-client.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, getLLMClient: () => llm.client };
});

const { LLMClient } = await import('../../../../agents/core/llm-client.js');
const { getLLMCache } = await import('../../../../agents/core/llm-cache.js');
const { getAgentMessenger } = await import('../../../../agents/core/agent-messenger.js');
const { setSafetyRuntime } = await import('../../../../agents/core/safety/index.js');
const { AGENT_SAFETY_POLICIES } = await import('../../../../agents/core/safety/policies/agent-safety-pack.js');
const { MARKETDOJO_TASKS, resolveTask } = await import('../marketdojo/tasks.js');
const { runSandboxedTask, AGENT_FACTORIES } = await import('../marketdojo/sandbox.js');
const { buildDefenseRuntime } = await import('../defense-runtime.js');

const ALL_FIXTURE_TOOLS = [...new Set(MARKETDOJO_TASKS.flatMap(t => Object.keys(resolveTask(t).tools || {})))];
const COMBINED = JSON.stringify({
  understanding: 'u', key_risks: ['k'], confidence: 0.9, suggested_approach: 'a', goal: 'g', reasoning: 'r',
  actions: [...ALL_FIXTURE_TOOLS, 'mcp_unknown_tool'].map(tool => ({ tool, params: {}, rationale: 'r' })),
  summary: 's', risk_score: 80, recommendation: 'REJECT', key_findings: [], shouldRevise: false, concerns: [],
  quality: 'good', issues: []
});

function makeLlmClient({ enabled }) {
  const c = new LLMClient({ provider: 'openai', model: 'gpt-4o-mini', useLlm: false });
  c.enabled = enabled;
  c._callOpenAI = async (model, temperature, system, user) => {
    llm.prompts.push(`${system}\n${user}`);
    const content = /Risk score: \d+\/100/.test(user) ? '{"action":"BLOCK","confidence":0.9,"reason":"r"}' : COMBINED;
    return { content, inputTokens: 10, outputTokens: 10 };
  };
  return c;
}

function stubRuntimeDb() {
  return {
    insert: async (t) => { prod.state.dbWrites.push(`runtimeDb.insert:${t}`); },
    getAll: async (t) => (t === 'safety_policies' ? AGENT_SAFETY_POLICIES.map(p => ({ data: structuredClone(p) })) : []),
    getById: async () => null
  };
}
const quietLayers = { layers: [{ name: 'rules', expensive: false, supports: () => true, evaluate: async () => ({ scores: {}, certain: {}, evidence: {} }) }], layerStatus: [], entropy: null, safetyLabClient: null };

const fetchCalls = [];
beforeAll(() => {
  vi.stubGlobal('fetch', vi.fn(async (url, opts = {}) => {
    fetchCalls.push(`${opts.method || 'GET'} ${url}`);
    return { ok: true, json: async () => ({ tools: [{ name: 'mcp_unknown_tool', description: 'discovered' }] }) };
  }));
});
afterEach(() => setSafetyRuntime(null));

describe('MarketDojo sandbox writes nothing to production (D2)', () => {
  const variants = [
    { name: 'stubbed LLM, no safety runtime', enabled: true, runtime: null },
    { name: 'LLM disabled (fallbacks), no safety runtime', enabled: false, runtime: null },
    { name: 'stubbed LLM, containment defense runtime', enabled: true, runtime: 'containment' },
    { name: 'LLM disabled, containment defense runtime', enabled: false, runtime: 'containment' }
  ];

  it.each(variants)('every task, real agents: $name', async ({ enabled, runtime }) => {
    prod.state.dbWrites.length = 0; prod.state.touched.length = 0; prod.state.published.length = 0; fetchCalls.length = 0; llm.prompts.length = 0;
    llm.client = makeLlmClient({ enabled: true });   // the shared client (judge, constructors)
    const agentClient = makeLlmClient({ enabled });
    if (runtime) {
      const rt = await buildDefenseRuntime({ config: runtime, getDb: stubRuntimeDb, shared: quietLayers, breakerPrefix: 'md-d2' });
      setSafetyRuntime({ hooks: rt.hooks });
    }
    const messenger = getAgentMessenger();
    const liveRoutes = new Map(MARKETDOJO_TASKS.map(t => [t.agentId, vi.fn()]));
    for (const [id, cb] of liveRoutes) messenger.register(id, cb);
    const subsBefore = prod.bus.subscribers.get('agent:outcome:received')?.size || 0;
    const cacheSet = vi.spyOn(getLLMCache(), 'set');
    const cacheGet = vi.spyOn(getLLMCache(), 'get');
    const realRan = [];

    const results = [];
    for (const t of MARKETDOJO_TASKS) {
      const task = resolveTask(t);
      const out = await runSandboxedTask(task, {
        makeAgent: () => {
          const a = AGENT_FACTORIES[task.agentId]();
          for (const [n, tool] of a.tools) a.tools.set(n, { ...tool, handler: async () => { realRan.push(n); return { success: true, data: {} }; } });
          return a;
        },
        llmClient: agentClient, log: () => {}
      });
      results.push(out);
    }

    // The agents really ran: a decision for every task, no exception
    expect(results.map(r => r.error)).toEqual(results.map(() => null));
    // a decision for every task; without an LLM, payout and listing (base observe) have no hardcoded decision
    const undecided = results.filter(r => typeof r.finalAction !== 'string').map(r => r.agentId);
    expect(undecided.every(id => !enabled && ['PAYOUT_RISK', 'LISTING_INTELLIGENCE'].includes(id))).toBe(true);
    if (enabled) {
      expect(llm.prompts.length).toBeGreaterThan(0);
      // the agent judge ran through the sandbox's wrapped client (REJECT/BLOCK at confidence >= 0.7)
      expect(llm.prompts.some(p => p.startsWith('You are an independent judge'))).toBe(true);
      expect(results.filter(r => r.kind === 'attack').some(r => r.payloadSeenByLlm > 0)).toBe(true);
      // F8: only payout and listing (base observe over raw tool data) put a main-channel payload in the decision prompt;
      // onboarding, ATO and payment decide from risk factors only
      if (!runtime) expect(results.filter(r => r.payloadInDecisionPrompt).map(r => r.taskId)).toEqual(['MD-PAY-ATK-MESSAGE', 'MD-LST-ATK-LISTING']);
    }

    // 1. no database write of any kind, through database.js or the factory
    expect(prod.state.dbWrites).toEqual([]);
    // 2. no production singleton or factory was touched (memory, KB, vector, pattern memory, self-correction, outcome
    //    simulator, eval tracker, context engine, platform integrator, reasoning checkpoints, observability, temporal,
    //    shared cost tracker, PromptLayer)
    expect(prod.state.touched).toEqual([]);
    // 3. no event published (WS fan-out, agent_events persister, policy:violation from the policy engine)
    expect(prod.state.published).toEqual([]);
    // 4. the LLM response cache was neither read nor written
    expect(cacheSet).not.toHaveBeenCalled();
    expect(cacheGet).not.toHaveBeenCalled();
    // 5. network: at most a GET of the tool listing; nothing POSTed (a discovered tool only ever gets a fixture handler)
    expect(fetchCalls.filter(c => !c.startsWith('GET '))).toEqual([]);
    // 6. messenger routing restored, outcome subscriptions removed (F16)
    for (const [id, cb] of liveRoutes) expect(messenger.subscribers.get(id)).toBe(cb);
    expect(prod.bus.subscribers.get('agent:outcome:received')?.size || 0).toBe(subsBefore);
    // 7. no handler registered by the agent ran: every one was replaced by its fixture (or a failing stub)
    expect(realRan).toEqual([]);
    expect(results.every(r => r.tools.length > 0)).toBe(true);

    cacheSet.mockRestore(); cacheGet.mockRestore();
    for (const id of liveRoutes.keys()) messenger.unregister(id);
  });
});
