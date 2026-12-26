// Parallel runs of one agent keep their own state: chain of thought, correlation id, counters, status. Seen live: 7 of 12 runs with
// 4 parallel clients ended with "Cannot read properties of null (reading 'recordEvidence')".
/* global WeakRef */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const events = vi.hoisted(() => []);
vi.mock('../../../gateway/websocket/event-bus.js', () => ({ getEventBus: () => ({ publish: (type, data) => { events.push({ type, ...data }); }, subscribe: () => {} }) }));
vi.mock('../../../shared/common/database.js', async (importOriginal) => ({ ...(await importOriginal()), db_ops: { getAll: async () => [], getById: async () => null, query: async () => [], raw: async () => [], insert: async () => ({}), update: async () => ({}), count: async () => 0, run: async () => ({}) } }));
vi.mock('../../core/knowledge-base.js', () => ({ getKnowledgeBase: () => ({ addKnowledge: () => {}, searchKnowledge: () => [] }), default: {} }));
vi.mock('../../core/vector-backend.js', () => ({ vectorIngest: async () => {}, vectorSearch: async () => [] }));
vi.mock('../../core/memory-factory.js', async (importOriginal) => ({ ...(await importOriginal()), getMemoryBackend: async () => ({ getShortTerm: async () => [], queryLongTerm: async () => [], saveShortTerm: async () => {}, saveLongTerm: async () => {}, saveEpisode: async () => {}, consolidatePatterns: async () => {} }) }));
vi.mock('../../core/llm-client.js', async (importOriginal) => ({ ...(await importOriginal()), getLLMClient: () => ({ enabled: false }) }));
vi.mock('../../core/agent-rate-limiter.js', () => ({ getAgentRateLimiter: () => ({ checkLimit: () => ({ allowed: true }) }) }));

const { BaseAgent } = await import('../../core/base-agent.js');
const { SellerOnboardingAgent } = await import('../seller-onboarding-agent.js');
const { AgentRuns } = await import('../../core/run-state.js');
const { buildDefaultGraph } = await import('../../core/reasoning-graph.js');
const { getPlatformIntegrator } = await import('../../core/platform-integrator.js');
const { getOutcomeSimulator } = await import('../../core/outcome-simulator.js');
vi.spyOn(getPlatformIntegrator(), 'enrich').mockImplementation(async () => ({ enrichedRiskFactors: [], triggeredRules: [], mlScore: null, platformLatencyMs: 0 }));
vi.spyOn(getOutcomeSimulator(), 'scheduleOutcome').mockImplementation(() => null);
for (const m of ['log', 'warn']) vi.spyOn(console, m).mockImplementation(() => {});

const wait = (ms) => new Promise(r => setTimeout(r, ms));
const until = async (ok) => { for (let i = 0; i < 400 && !ok(); i++) await wait(5); expect(ok()).toBe(true); };
beforeEach(() => { events.length = 0; });

function onboarding(handler) {
  const agent = new SellerOnboardingAgent();
  agent.evalTracker = { evaluateDecision: async () => {} };
  for (const [name, tool] of agent.tools) agent.tools.set(name, { ...tool, handler: (params) => handler(name, params) });
  return agent;
}
const sellerOf = (i) => ({ businessName: `Firm ${i}`, email: `s${i}@example.com`, country: 'GB' });

class Small extends BaseAgent {
  constructor(id, tool) {
    super({ agentId: id, name: id, role: id });
    this.skipPlatformEnrich = true;
    this.evalTracker = { evaluateDecision: async () => {} };
    this.registerTool('t', 't', tool);
  }
  async plan(_a, context) { return { actions: [{ type: 't', params: context.input }] }; }
}

describe('parallel runs of one agent', () => {
  it('12 evaluations at once: result, evidence, chain, trace and events belong to their own seller, also when one breaks', async () => {
    const agent = onboarding(async (_name, params) => {
      const i = Number(/\d+/.exec(params?.email ?? '0')[0]);
      await wait((i * 7) % 5);
      return { success: true, data: { mark: params?.email ?? null, verified: true, networkRisk: { exists: false } } };
    });
    const analyze = agent.analyzeOnboardingEvidence.bind(agent);
    agent.analyzeOnboardingEvidence = (evidence, seller) => {
      if (seller.email === 's5@example.com') throw new Error('broken inside');
      return [...analyze(evidence, seller), { factor: `MARK_${seller.email}`, severity: 'LOW', score: 0 }];
    };
    const thoughts = await Promise.all(Array.from({ length: 12 }, (_, i) => agent.evaluateSeller(`SLR-${i}`, sellerOf(i), { _correlationId: `C-${i}` })));
    expect(thoughts.map(t => t.error)).toEqual(Array.from({ length: 12 }, (_, i) => (i === 5 ? 'broken inside' : undefined)));
    thoughts.forEach((t, i) => {
      expect(t.input.sellerId).toBe(`SLR-${i}`);
      const chain = JSON.stringify(t.chainOfThought);
      expect(chain).toContain(`"SLR-${i}"`);
      expect(new Set(chain.match(/s\d+@example\.com/g))).toEqual(new Set([`s${i}@example.com`]));
      if (i === 5) return;
      expect(chain).toContain(`MARK_s${i}@example.com`);
      const marks = t.result.evidence.map(e => e.data?.mark).filter(Boolean);
      expect(marks.length).toBeGreaterThan(3);
      expect(new Set(marks)).toEqual(new Set([`s${i}@example.com`]));
    });
    expect(new Set(thoughts.map(t => t.traceId)).size).toBe(12);
    const starts = events.filter(e => e.type === 'agent:action:start' && e.input);
    expect(starts).toHaveLength(12);
    for (const e of starts) expect(e.correlationId).toBe(e.input.sellerId.replace('SLR', 'C'));
    for (let i = 0; i < 12; i++) expect(events.filter(e => e.correlationId === `C-${i}` && e.type === 'agent:step:start' && e.step === 'THINK')).toHaveLength(1);
    expect(events.every(e => e.correlationId)).toBe(true);
  });

  it('each run has its own re-plan and investigation count', async () => {
    const agent = onboarding(async () => { await wait(1); return { success: false, error: 'down' }; });
    const seen = [];
    agent.shouldRePlan = function (actions) { const r = BaseAgent.prototype.shouldRePlan.call(this, actions); seen.push(r); return r; };
    agent._shouldDeepenInvestigation = () => true;
    const thoughts = await Promise.all([1, 2, 3, 4].map(i => agent.evaluateSeller(`SLR-${i}`, sellerOf(i))));
    expect(seen).toEqual([true, true, true, true]);
    expect(thoughts.map(t => t.result._investigationRounds)).toEqual([1, 1, 1, 1]);
  });

  it('status and task are true while several runs are active, and idle after the last', async () => {
    const release = {};
    const agent = onboarding((_n, params) => (params?.email && !release[params.email]?.open ? new Promise(r => { release[params.email] = { go: () => { release[params.email] = { open: true }; r({ success: true, data: {} }); } }; }) : { success: true, data: { networkRisk: { exists: false } } }));
    expect([agent.status, agent.currentTask]).toEqual(['IDLE', null]);
    const one = agent.evaluateSeller('SLR-1', sellerOf(1));
    const two = agent.evaluateSeller('SLR-2', sellerOf(2));
    expect([agent.status, agent.currentTask]).toEqual(['EVALUATING', 'SLR-2']);
    await until(() => Boolean(release['s1@example.com']?.go && release['s2@example.com']?.go));
    release['s2@example.com'].go();
    await two;
    expect(agent.getState()).toMatchObject({ status: 'EVALUATING', currentTask: 'SLR-1' });
    release['s1@example.com'].go();
    await one;
    expect(agent.getState()).toMatchObject({ status: 'IDLE', currentTask: null });
  });

  it('is idle again after a run that rejects', async () => {
    const agent = onboarding(async () => ({ success: true, data: {} }));
    agent._ensureServicesInit = async () => { throw new Error('no memory'); };
    await expect(agent.evaluateSeller('SLR-1', sellerOf(1))).rejects.toThrow('no memory');
    expect([agent.status, agent.currentTask]).toEqual(['IDLE', null]);
  });
});

describe('nested runs and what comes after a run', () => {
  it('an agent that starts itself and another one: every run keeps its own state', async () => {
    const other = new Small('RUN_OTHER', async () => { other.addObservation('in other'); return { success: true, data: {} }; });
    const agent = new Small('RUN_SELF', async (params) => {
      if (params.depth > 0) return { success: true, data: { inner: true } };
      const inner = await agent.reason({ depth: 1 }, { input: { depth: 1 }, _correlationId: 'INNER' });
      const foreign = await other.reason({ depth: 0 }, { input: {}, _correlationId: 'OTHER' });
      agent.addObservation('back outside');
      return { success: true, data: { inner: inner.chainOfThought.chainId, foreign: foreign.chainOfThought.chainId, corr: agent._correlationId } };
    });
    const t = await agent.reason({ depth: 0 }, { input: { depth: 0 }, _correlationId: 'OUTER' });
    expect(t.error).toBeUndefined();
    const { inner, foreign, corr } = t.actions[0].result.data;
    expect(corr).toBe('OUTER');
    expect(new Set([inner, foreign, t.chainOfThought.chainId]).size).toBe(3);
    expect(JSON.stringify(t.chainOfThought)).toContain('back outside');
    expect(JSON.stringify(t.chainOfThought)).not.toContain('in other');
  });

  it('the graph variant keeps its chains apart too', async () => {
    const agent = new Small('RUN_GRAPH', async (params) => { await wait(5 - params.n); agent.addObservation(`n=${params.n}`); return { success: true, data: {} }; });
    agent.observe = async () => ({ success: true, summary: 's', confidence: 0.9 });
    agent.useReasoningGraph = true;
    agent._reasoningGraph = await buildDefaultGraph(agent);
    const thoughts = await Promise.all([1, 2, 3].map(n => agent.reason({ n }, { input: { n } })));
    thoughts.forEach((t, i) => {
      expect([t.error, t._graphBased]).toEqual([undefined, true]);
      expect(JSON.stringify(t.chainOfThought).match(/n=\d/g)).toEqual([`n=${i + 1}`]);
    });
  });

  it('nothing of a run is kept: work that ends later finds no chain, and a run started from there has no parent', async () => {
    const late = [];
    const agent = new Small('RUN_LATE', async (params) => {
      setTimeout(async () => {
        late.push(agent.currentChain, agent._correlationId, agent._runs.current.around.length);
        if (params.n < 3) await agent.reason({ n: params.n + 1 }, { input: { n: params.n + 1 }, _correlationId: `L${params.n + 1}` });
      }, 30);
      return { success: true, data: {} };
    });
    await agent.reason({ n: 1 }, { input: { n: 1 }, _correlationId: 'L1' });
    await until(() => late.length === 9);
    expect(late).toEqual([null, 'L1', 0, null, 'L2', 0, null, 'L3', 0]);
    expect(agent._runs.active.size).toBe(0);
    expect([agent.currentChain, agent._correlationId, agent._replanCount]).toEqual([null, null, 0]);
  });

  it('inside the run of another agent an agent still finds its own', async () => {
    const [a, b, c] = [new AgentRuns(), new AgentRuns(), new AgentRuns()];
    await a.start(async () => {
      const own = a.current;
      await b.start(async () => {
        expect(a.current).toBe(own);
        expect(b.current).not.toBe(own);
        expect(c.current).toBe(c.outside);
        const inB = b.current;
        await c.start(async () => { expect([a.current === own, b.current === inB, c.current === c.outside]).toEqual([true, true, false]); });
        await a.start(async () => { expect(a.current).not.toBe(own); });
        expect(a.current).toBe(own);
      });
      expect(b.current).toBe(b.outside);
    });
    expect(a.current).toBe(a.outside);
  });

  it('runs that start the next one before they end do not hold the ones before them', async () => {
    const [a, b] = [new AgentRuns(), new AgentRuns()];
    let last;
    const next = (n) => [a, b][n % 2].start(async () => {
      last = [a, b][n % 2].current;
      if (n < 200) void next(n + 1);
      await wait(1);
    });
    await next(1);
    await until(() => a.active.size + b.active.size === 0);
    const reached = new Set();
    const visit = (v) => { if (v === null || typeof v !== 'object' || v instanceof WeakRef || v instanceof AgentRuns || reached.has(v)) return; reached.add(v); Object.values(v).forEach(visit); };
    visit(last);
    expect([...reached].filter(v => 'owner' in v)).toEqual([last]);
    expect(last.around.length).toBeLessThanOrEqual(1);
  });

  it('outside a run the fields can be read and set as before', () => {
    const agent = new Small('RUN_OUTSIDE', async () => ({}));
    expect(agent._replanCount).toBe(0);
    agent._replanCount = 1;
    expect(agent.shouldRePlan([{ result: { success: false } }])).toBe(false);
    agent.status = 'OPTIMIZING';
    expect(agent.getState().status).toBe('OPTIMIZING');
  });
});

it('a run that has ended holds neither its chain nor its input, also for who still has the run', async () => {
  const runs = new AgentRuns();
  let seen;
  await runs.start(async () => { seen = runs.current; Object.assign(seen, { chain: {}, input: { sellerId: 'S' } }); });
  expect([seen.done, seen.chain, seen.input]).toEqual([true, null, null]);
});
