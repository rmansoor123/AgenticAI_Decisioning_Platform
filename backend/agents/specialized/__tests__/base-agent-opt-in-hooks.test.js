// Payments P2 Task 6 fix round 1: base-agent.js gained two opt-in instance fields, `rateLimitKey` (own decision rate-limit
// window) and `allowToolDiscovery` (false = never ask the shared discovery service). An agent that sets neither behaves
// exactly as before: it is rate-limited under its agentId and discovers unknown planned tools.
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../../gateway/websocket/event-bus.js', () => ({ getEventBus: () => ({ publish: () => {}, subscribe: () => {} }) }));
vi.mock('../../../shared/common/database.js', async (importOriginal) => ({ ...(await importOriginal()), db_ops: { getAll: async () => [], getById: async () => null, query: async () => [], insert: async () => ({}), update: async () => ({}), count: async () => 0, run: async () => ({}) } }));
vi.mock('../../core/knowledge-base.js', () => ({ getKnowledgeBase: () => ({ addKnowledge: () => {}, searchKnowledge: () => [] }), default: {} }));
vi.mock('../../core/vector-backend.js', () => ({ vectorIngest: async () => {}, vectorSearch: async () => [] }));
const store = { getShortTerm: async () => [], queryLongTerm: async () => [], saveShortTerm: async () => {}, saveLongTerm: async () => {}, saveEpisode: async () => {}, consolidatePatterns: async () => {} };
vi.mock('../../core/memory-factory.js', async (importOriginal) => ({ ...(await importOriginal()), getMemoryBackend: async () => store }));
const discovery = { discoverTools: vi.fn(async () => []) };
vi.mock('../../core/tool-discovery.js', async (importOriginal) => ({ ...(await importOriginal()), getToolDiscovery: () => discovery }));
const PLAN = JSON.stringify({ goal: 'g', actions: [{ tool: 'known', params: {} }, { tool: 'unknown_tool', params: {} }] });
const llm = { enabled: true, complete: vi.fn(async (_s, user) => ({ content: user.includes('<past_experience>') ? PLAN : '{}' })), completeWithJsonRetry: vi.fn(async () => null) };
vi.mock('../../core/llm-client.js', async (importOriginal) => ({ ...(await importOriginal()), getLLMClient: () => llm }));

const { BaseAgent } = await import('../../core/base-agent.js');
const { getAgentRateLimiter } = await import('../../core/agent-rate-limiter.js');
const { getPlatformIntegrator } = await import('../../core/platform-integrator.js');
const { getOutcomeSimulator } = await import('../../core/outcome-simulator.js');
vi.spyOn(getPlatformIntegrator(), 'enrich').mockImplementation(async () => ({ enrichedRiskFactors: [], triggeredRules: [], mlScore: null, platformLatencyMs: 0 }));
vi.spyOn(getOutcomeSimulator(), 'scheduleOutcome').mockImplementation(() => null);
const checkLimit = vi.spyOn(getAgentRateLimiter(), 'checkLimit');

class HookTestAgent extends BaseAgent {
  constructor() {
    super({ agentId: 'HOOK_TEST_AGENT', name: 'Hook test', role: 'HOOK_TEST' });
    this.registerTool('known', 'a known tool', async () => ({ success: true, data: {} }));
    this.evalTracker = { evaluateDecision: async () => null };
  }
}

beforeEach(() => { checkLimit.mockClear(); discovery.discoverTools.mockClear(); });

describe('base-agent opt-in hooks (rateLimitKey, allowToolDiscovery)', () => {
  it('without the fields: rate-limited under its agentId and discovers an unknown planned tool (unchanged behaviour)', async () => {
    const agent = new HookTestAgent();
    expect(agent.rateLimitKey).toBeUndefined();
    expect(agent.allowToolDiscovery).toBeUndefined();
    await agent.reason({ type: 'x' }, { input: { type: 'x' } });
    expect(checkLimit).toHaveBeenCalledWith('HOOK_TEST_AGENT', 'decision');
    expect(discovery.discoverTools).toHaveBeenCalledWith('unknown_tool');
  });
  it('with the fields: its own window and no discovery call', async () => {
    const agent = new HookTestAgent();
    agent.rateLimitKey = 'HOOK_TEST_OWN_WINDOW';
    agent.allowToolDiscovery = false;
    await agent.reason({ type: 'x' }, { input: { type: 'x' } });
    expect(checkLimit).toHaveBeenCalledWith('HOOK_TEST_OWN_WINDOW', 'decision');
    expect(checkLimit.mock.calls.some(([k]) => k === 'HOOK_TEST_AGENT')).toBe(false);
    expect(discovery.discoverTools).not.toHaveBeenCalled();
  });
});
