// An ordinary agent with an object as its decision: when a later step changes the action, its result holds the text, as it always did,
// because its service was built on that. Every expectation here also holds on 975dc53. Only an agent that asks for it (decisionActions,
// the onboarding agent) keeps the object; see onboarding-decision-route.test.js.
import { describe, it, expect, vi, afterEach } from 'vitest';

const kept = vi.hoisted(() => ({ knowledge: [], long: [], episodes: [], temporal: [], outcomes: [] }));
vi.mock('../../../gateway/websocket/event-bus.js', () => ({ getEventBus: () => ({ publish: () => {}, subscribe: () => {} }) }));
vi.mock('../../../shared/common/database.js', async (original) => ({ ...(await original()), db_ops: { getAll: async () => [], getById: async () => null, query: async () => [], raw: async () => [], insert: async () => ({}), update: async () => ({}), delete: async () => ({}), count: async () => 0, run: async () => ({}) } }));
vi.mock('../../core/knowledge-base.js', () => ({ getKnowledgeBase: () => ({ addKnowledge: (_n, entries) => { kept.knowledge.push(...entries); }, searchKnowledge: () => [] }), default: {} }));
vi.mock('../../core/vector-backend.js', () => ({ vectorIngest: async () => {}, vectorSearch: async () => [] }));
vi.mock('../../core/memory-factory.js', async (original) => ({ ...(await original()), getMemoryBackend: async () => ({ getShortTerm: async () => [], queryLongTerm: async () => [], saveShortTerm: async () => {}, saveLongTerm: async (_a, _k, payload, importance) => { kept.long.push({ ...payload, importance }); }, saveEpisode: async (_a, e) => { kept.episodes.push(e); }, consolidatePatterns: async () => {} }) }));
vi.mock('../../core/temporal-factory.js', async (original) => ({ ...(await original()), getTemporalMemory: async () => ({ queryTemporalHistory: async () => [], saveTemporalFact: async (_e, _t, payload) => { kept.temporal.push(payload.text); } }) }));
vi.mock('../../core/llm-client.js', async (original) => ({ ...(await original()), getLLMClient: () => ({ enabled: false }) }));
vi.mock('../../core/agent-rate-limiter.js', () => ({ getAgentRateLimiter: () => ({ checkLimit: () => ({ allowed: true }) }) }));

const { BaseAgent } = await import('../../core/base-agent.js');
const { setSafetyRuntime } = await import('../../core/safety/index.js');
const { getOutcomeSimulator } = await import('../../core/outcome-simulator.js');
const { getConfidenceCalibrator } = await import('../../core/confidence-calibrator.js');
const { getPolicyEngine } = await import('../../core/policy-engine.js');
const { getCitationTracker } = await import('../../core/citation-tracker.js');
vi.spyOn(getOutcomeSimulator(), 'scheduleOutcome').mockImplementation((o) => { kept.outcomes.push(o.action); });
vi.spyOn(getConfidenceCalibrator(), 'getCalibratedConfidence').mockImplementation(c => c);
for (const m of ['log', 'warn']) vi.spyOn(console, m).mockImplementation(() => {});
afterEach(() => setSafetyRuntime(null));

const NONE = { shouldRevise: false, revisedAction: null, revisedConfidence: null, concerns: [] };
async function run(decision, { reflect = NONE, judge = 'uphold', fails = false, evidence, ...result } = {}) {
  for (const list of Object.values(kept)) list.length = 0;
  const agent = new BaseAgent({ agentId: 'ORDINARY', name: 'o', role: 'o' });
  Object.assign(agent, { skipPlatformEnrich: true, evalTracker: { evaluateDecision: async () => {} }, agentJudge: { evaluate: async () => ({ quality: 0.5, recommendation: judge, issues: [], reasoning: 'thin' }) } });
  const reflections = [reflect].flat();
  agent.observe = async () => structuredClone({ success: true, summary: 's', sellerId: 'S-1', confidence: 0.9, overallRisk: { score: 10 }, decision, ...result });
  agent.reflect = async () => (reflections.length > 1 ? reflections.shift() : reflections[0]);
  agent._planFollowUp = async () => ({ actions: [] });
  if (evidence) {
    agent.plan = async () => ({ actions: [{ type: 'verify_identity', params: {} }] });
    agent.registerTool('verify_identity', 'd', async () => ({ success: true, data: evidence }));
  }
  const emitted = vi.spyOn(agent, 'emitEvent');
  const thought = await agent.reason({ sellerId: 'S-1' });
  expect(Boolean(thought.error)).toBe(fails);
  await new Promise(r => setTimeout(r, 5));
  return { ...thought.result, event: (type) => emitted.mock.calls.find(([t]) => t === type)?.[1] };
}
const BLOCK = { action: 'BLOCK', confidence: 0.9, reason: 'old' };

describe('an ordinary agent with an object decision gets the text', () => {
  it('unchanged: the object', async () => { expect((await run(BLOCK)).decision).toEqual(BLOCK); });

  it('citations', async () => {
    vi.spyOn(getCitationTracker(), 'validateCitations').mockReturnValueOnce({ valid: false, issues: [], shouldDowngrade: true });
    const r = await run(BLOCK, { reasoning: 'x [source:t:1]' });
    expect(r.decision).toBe('REVIEW');
    expect(r.event('agent:citation:downgrade').originalDecision).toEqual(BLOCK);
  });

  it('reflection', async () => {
    const r = await run({ ...BLOCK, action: 'REVIEW' }, { reflect: { ...NONE, shouldRevise: true, revisedAction: 'APPROVE', concerns: ['c'] } });
    expect(r.decision).toBe('APPROVE');
    expect(r.recommendation.originalAction).toEqual({ ...BLOCK, action: 'REVIEW' });
  });

  it('a second observation discards the revision of the first', async () => {
    const reject = { ...NONE, shouldRevise: true, revisedAction: 'REJECT', concerns: ['1', '2', '3'] };
    for (const second of [NONE, reject]) expect((await run({ ...BLOCK, action: 'APPROVE' }, { reflect: [reject, second] })).decision).toEqual({ ...BLOCK, action: 'APPROVE' });
  });

  it('concerns that are no list: an object or a number does not stop the run, a text or nothing does', async () => {
    const revise = (concerns) => ({ ...NONE, shouldRevise: true, revisedAction: 'REVIEW', concerns });
    for (const concerns of [{}, { a: 'b' }, 5, 0]) {
      for (const decision of [BLOCK, 'BLOCK']) expect((await run(decision, { reflect: revise(concerns) })).decision).toBe('REVIEW');
      expect((await run(BLOCK, { reflect: { ...NONE, concerns } })).decision).toEqual(BLOCK);
    }
    for (const concerns of [null, undefined, 'a text']) await run(BLOCK, { reflect: revise(concerns), fails: true });
  });

  it('policy', async () => {
    const r = await run(BLOCK, { confidence: 0.2 });   // POL-004
    expect([r.decision, r.policyOverride]).toEqual(['REVIEW', true]);
  });

  it('the policies are asked about the object, so a rule about an approval reads a text only', async () => {
    const asked = vi.spyOn(getPolicyEngine(), 'enforce');
    const evidence = { verified: false };   // POL-002
    const object = { ...BLOCK, action: 'APPROVE' };
    const r = await run(object, { evidence });
    expect([r.decision, r.policyOverride, r.recommendation, asked.mock.calls[0][0]]).toEqual([object, undefined, undefined, { action: object, confidence: 0.9 }]);
    const text = await run('APPROVE', { evidence });
    expect([text.decision, text.policyViolations.map(v => v.policyId)]).toEqual(['REVIEW', ['POL-002']]);
    asked.mockClear();
    await run(object, { evidence, overallRisk: { score: 95, criticalFactors: 5 } });
    expect(asked.mock.results[0].value.flags.map(f => f.policyId)).toContain('POL-102');
    asked.mockRestore();
  });

  it('judge', async () => { expect((await run(BLOCK, { judge: 'overturn' })).decision).toBe('REVIEW'); });

  it('safety: the object with the new action only, as before', async () => {
    const off = async () => ({ allowed: true });
    setSafetyRuntime({ hooks: { checkAgentInput: async () => ({ blocked: false, verdict: { policyResults: [] } }), prepareInput: async ({ input, context }) => ({ input, context, quarantined: [], applied: false }), checkMemoryWrite: off, stampProvenance: (e) => e, labelRetrieved: async ({ items }) => items,
      checkFinalDecision: async () => ({ originalAction: 'BLOCK', enforcedAction: 'REVIEW', reason: 'x', requiresHumanApproval: true, verdict: null }) } });
    expect((await run(BLOCK)).decision).toEqual({ ...BLOCK, action: 'REVIEW', safetyOverride: true });
  });
});

describe('what is remembered of a decision', () => {
  const remembered = () => ({ knowledge: kept.knowledge.map(k => [k.text, k.outcome]), long: kept.long.map(l => [l.decision, l.wasUnusual, l.importance]), temporal: [...kept.temporal], episodes: kept.episodes.map(e => e.decision), outcomes: [...kept.outcomes] });
  const EXPECTED = { knowledge: [['Decision: REJECT. s. Risk: 10.', 'fraud']], long: [['REJECT', true, 0.8]], temporal: ['REJECT: s'], episodes: ['REJECT'], outcomes: ['REJECT'] };

  it('a text: the same text as ever', async () => {
    await run('REJECT');
    expect(remembered()).toEqual(EXPECTED);
    await run('REJECT', { recommendation: { action: 'APPROVE' } });
    expect(remembered().knowledge).toEqual([['Decision: APPROVE. s. Risk: 10.', 'legitimate']]);
  });

  // Not nice, but other runs read these entries: what changes here can change decisions. An agent with decisionActions stores the action.
  it('an object: as ever, too', async () => {
    const decision = { action: 'REJECT', confidence: 0.9 };
    await run(decision);
    expect(remembered()).toEqual({ knowledge: [['Decision: [object Object]. s. Risk: 10.', 'pending']], long: [[decision, false, 0.4]], temporal: ['[object Object]: s'], episodes: [decision], outcomes: [decision] });
  });
});
