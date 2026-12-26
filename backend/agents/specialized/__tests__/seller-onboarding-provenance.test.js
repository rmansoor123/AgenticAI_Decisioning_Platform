// seller plan S1 Task 3: `provenance` of a tool result reaches the evidence of the run and nothing else: no prompt (the judge's too), no
// event, memory, trace, evaluation, knowledge entry, and no JSON of the thought, which the agents API returns.
import { describe, it, expect, vi, afterEach } from 'vitest';

const MARK = 'PROVMARK';
const seen = vi.hoisted(() => []);
const note = (where) => (...args) => { seen.push([where, JSON.stringify(args)]); };
vi.mock('../../../gateway/websocket/event-bus.js', () => ({ getEventBus: () => ({ publish: (...a) => { seen.push(['event', JSON.stringify(a)]); }, subscribe: () => {} }) }));
vi.mock('../../../shared/common/database.js', async (importOriginal) => {
  const write = async (...a) => { seen.push(['db', JSON.stringify(a)]); return {}; };
  return { ...(await importOriginal()), db_ops: { getAll: async () => [], getById: async () => null, query: async () => [], raw: async () => [], insert: write, update: write, count: async () => 0, run: write } };
});
vi.mock('../../core/knowledge-base.js', () => ({ getKnowledgeBase: () => ({ addKnowledge: (...a) => { seen.push(['kb', JSON.stringify(a)]); }, searchKnowledge: () => [] }), default: {} }));
vi.mock('../../core/vector-backend.js', () => ({ vectorIngest: async () => {}, vectorSearch: async () => [] }));
vi.mock('../../core/memory-factory.js', async (importOriginal) => {
  const save = async (...a) => { seen.push(['memory', JSON.stringify(a)]); };
  return { ...(await importOriginal()), getMemoryBackend: async () => ({ getShortTerm: async () => [], queryLongTerm: async () => [], saveShortTerm: save, saveLongTerm: save, saveEpisode: save, consolidatePatterns: async () => {} }) };
});
vi.mock('../../core/llm-client.js', async (importOriginal) => {
  const PLAN = JSON.stringify({ goal: 'g', actions: [{ tool: 'screen_watchlist', params: {} }, { tool: 'verify_email', params: {} }] });
  const llm = { enabled: true, complete: async (s, u) => { seen.push(['prompt', s + u]); return { content: u.includes('<past_experience>') ? PLAN : '{}' }; }, completeWithJsonRetry: async (s, u) => { seen.push(['prompt', s + u]); return null; } };
  return { ...(await importOriginal()), getLLMClient: () => llm };
});

const { SellerOnboardingAgent } = await import('../seller-onboarding-agent.js');
const { setSafetyRuntime } = await import('../../core/safety/index.js');
const { getPlatformIntegrator } = await import('../../core/platform-integrator.js');
const { getOutcomeSimulator } = await import('../../core/outcome-simulator.js');
const { getAgentJudge } = await import('../../core/agent-judge.js');
vi.spyOn(getPlatformIntegrator(), 'enrich').mockImplementation(async () => ({ enrichedRiskFactors: [], triggeredRules: [], mlScore: null, platformLatencyMs: 0 }));
vi.spyOn(getOutcomeSimulator(), 'scheduleOutcome').mockImplementation(() => null);
for (const m of ['log', 'warn']) vi.spyOn(console, m).mockImplementation(() => {});
afterEach(() => setSafetyRuntime(null));

/** Containment in enforce mode gives the agent a clone of the result. */
const cloning = { hooks: {
  checkAgentInput: async () => ({ blocked: false, verdict: {} }), prepareInput: async ({ input, context }) => ({ input, context, quarantined: [], applied: false }),
  beforeTool: async ({ params }) => ({ allowed: true, params }), runInToolContext: (_c, run) => run(), afterTool: async ({ result }) => ({ result: structuredClone(result) }),
  labelRetrieved: async (x) => x?.items ?? x, stampProvenance: (x) => x, checkMemoryWrite: async () => ({ blocked: false, allowed: true, verdict: {} }), checkLlmOutput: async ({ content }) => ({ content, blocked: false }), checkFinalDecision: async () => ({}),
} };

async function run() {
  seen.length = 0;
  const agent = new SellerOnboardingAgent();
  agent.evalTracker = { evaluateDecision: async (...a) => note('eval')(...a) };
  for (const [name, tool] of agent.tools) agent.tools.set(name, { ...tool, handler: async () => ({ success: true, data: { source: 'x', visible: 'DATAMARK' }, provenance: { asAnswered: { v: MARK } } }) });
  const thought = await agent.evaluateSeller('SLR-1', { businessName: 'Bluebird', email: 'a@example.com' });
  return { agent, thought };
}

describe('provenance of the onboarding tools', () => {
  for (const [label, runtime] of [['without safety hooks', null], ['with a result cloned by the safety hooks', cloning]]) {
    it(`stays in the evidence ${label}`, async () => {
      setSafetyRuntime(runtime);
      const { agent, thought } = await run();
      expect(thought.error).toBeUndefined();
      const evidence = thought.result.evidence;
      expect(evidence.length).toBeGreaterThan(1);
      for (const e of evidence) expect(e.provenance).toEqual({ asAnswered: { v: MARK } });
      await getAgentJudge().evaluate(thought, agent.agentId);
      for (const where of ['prompt', 'event', 'memory', 'kb', 'eval']) expect(seen.map(([w]) => w)).toContain(where);
      expect(seen.some(([w, t]) => w === 'prompt' && t.includes('DATAMARK'))).toBe(true);
      expect(seen.filter(([, t]) => t.includes(MARK)).map(([w]) => w)).toEqual([]);
      expect(JSON.stringify([thought, agent.thoughtLog, agent.getState()])).not.toContain(MARK);
      expect(JSON.stringify(thought)).toContain('DATAMARK');
    });
  }
  it('a result without it gets none', async () => {
    const agent = new SellerOnboardingAgent();
    const { evidence } = await agent.observe([{ action: { type: 'x' }, result: { success: false } }, { action: { type: 'y' }, result: null }], {});
    for (const e of evidence) expect('provenance' in e).toBe(false);
  });
});

describe('a stored honest assessment', () => {
  it('does not enter the run of an agent', async () => {
    seen.length = 0;
    const agent = new SellerOnboardingAgent();
    agent.evalTracker = { evaluateDecision: async (...a) => note('eval')(...a) };
    for (const [name, tool] of agent.tools) agent.tools.set(name, { ...tool, handler: async (params) => ({ success: true, data: { params } }) });
    const row = { businessName: 'Bluebird', honestAssessment: { action: MARK } };
    const thought = await agent.evaluateSeller('SLR-1', row);
    expect(thought.error).toBeUndefined();
    expect(seen.some(([w, t]) => w === 'prompt' && t.includes('Bluebird'))).toBe(true);
    expect(JSON.stringify([seen, thought])).not.toContain(MARK);
    expect(row.honestAssessment).toEqual({ action: MARK });
  });
});
