// A decision of the onboarding agent that is changed on the way (reflection, policy, judge, citations) reaches the stored seller: through
// POST /sellers with the real agent and a scripted language model. Before, the row had no decision and was always UNDER_REVIEW.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import express from 'express';

const state = vi.hoisted(() => ({ tables: new Map(), risk: [], published: [], script: {} }));
const table = (t) => { if (!state.tables.has(t)) state.tables.set(t, new Map()); return state.tables.get(t); };
vi.mock('../../../shared/common/database.js', async (original) => ({ ...(await original()), db_ops: {
  getAll: async (t) => [...table(t).values()].map(data => ({ data })), getById: async (t, _k, id) => (table(t).has(id) ? { data: structuredClone(table(t).get(id)) } : null),
  insert: async (t, _k, id, data) => { table(t).set(id, JSON.parse(JSON.stringify(data))); }, update: async (t, _k, id, data) => { table(t).set(id, JSON.parse(JSON.stringify(data))); },
  query: async () => [], raw: async () => [], run: async () => ({ changes: 0 }), count: async (t) => table(t).size, delete: async () => {},
} }));
vi.mock('../../../gateway/websocket/event-bus.js', () => ({ getEventBus: () => ({ publish: (type, data) => { state.published.push({ type, ...data }); }, subscribe: () => {} }) }));
vi.mock('../../../streaming/streaming-factory.js', () => ({ getStreamingBackend: async () => ({ produce: () => {} }) }));
vi.mock('../../risk-profile/emit-event.js', () => ({ emitRiskEvent: (e) => { state.risk.push(e); } }));
vi.mock('../../seller-risk/record.js', () => ({ recordHonestAssessment: async () => {} }));
vi.mock('../seller-onboarding/id-verification.js', () => ({ verifyIdWorkflow: async () => ({}) }));
vi.mock('../../../agents/core/knowledge-base.js', () => ({ getKnowledgeBase: () => ({ addKnowledge: () => {}, searchKnowledge: () => [] }), default: {} }));
vi.mock('../../../agents/core/vector-backend.js', () => ({ vectorIngest: async () => {}, vectorSearch: async () => [] }));
vi.mock('../../../agents/core/memory-factory.js', async (original) => ({ ...(await original()), getMemoryBackend: async () => ({ getShortTerm: async () => [], queryLongTerm: async () => [], saveShortTerm: async () => {}, saveLongTerm: async () => {}, saveEpisode: async () => {}, consolidatePatterns: async () => {} }) }));
vi.mock('../../../agents/core/agent-rate-limiter.js', () => ({ getAgentRateLimiter: () => ({ checkLimit: () => ({ allowed: true }) }) }));
vi.mock('../../../agents/core/llm-client.js', async (original) => {
  const answerTo = (system, user) => {
    if (user.includes('<past_experience>')) return { goal: 'g', actions: [{ tool: 'screen_watchlist', params: {} }, { tool: 'verify_email', params: {} }] };
    if (user.startsWith('Risk score:')) return state.script.decision;
    if (user.includes('<proposed_decision>')) return state.script.reflection;
    if (system.includes('independent judge')) return state.script.judge;
    return {};
  };
  return { ...(await original()), getLLMClient: () => ({ enabled: true, complete: async (s, u) => ({ content: JSON.stringify(answerTo(s, u) ?? {}) }), completeWithJsonRetry: async () => null }) };
});
vi.mock('../../../agents/index.js', async () => {
  const { SellerOnboardingAgent } = await import('../../../agents/specialized/seller-onboarding-agent.js');
  return { sellerOnboarding: new SellerOnboardingAgent() };
});

const { sellerOnboarding: agent } = await import('../../../agents/index.js');
const { default: router } = await import('../seller-onboarding/index.js');
const { createTestSellersWithConnections } = await import('../seller-onboarding/test-connections.js');
const { getPlatformIntegrator } = await import('../../../agents/core/platform-integrator.js');
const { getOutcomeSimulator } = await import('../../../agents/core/outcome-simulator.js');
const { getConfidenceCalibrator } = await import('../../../agents/core/confidence-calibrator.js');
vi.spyOn(getPlatformIntegrator(), 'enrich').mockImplementation(async () => ({ enrichedRiskFactors: [], triggeredRules: [], mlScore: null, platformLatencyMs: 0 }));
vi.spyOn(getOutcomeSimulator(), 'scheduleOutcome').mockImplementation(() => null);
vi.spyOn(getConfidenceCalibrator(), 'getCalibratedConfidence').mockImplementation(c => c);
for (const m of ['log', 'warn', 'error']) vi.spyOn(console, m).mockImplementation(() => {});
agent.evalTracker = { evaluateDecision: async () => {} };
agent.reasoningCheckpoint = { save: () => {}, clear: () => {} };
agent._shouldDeepenInvestigation = () => false;

const CLEAN = {
  screen_watchlist: { success: true, data: { name: 'Ann Example', businessName: 'Bluebird', sanctionsMatch: false, pepMatch: false, matches: [], source: 'ofac-local' }, provenance: { list: { size: 19000 }, latinTopScore: 0, readable: true } },
  verify_email: { success: true, data: { isDeliverable: true, isDisposable: false } },
};
const LISTED = { ...CLEAN, screen_watchlist: { success: true, data: { sanctionsMatch: true, pepMatch: false, matches: [] } } };
const toolsAnswer = (answers) => { for (const [name, tool] of agent.tools) agent.tools.set(name, { ...tool, handler: async () => structuredClone(answers[name] ?? { success: true, data: {} }) }); };

let server, base;
beforeAll(() => { const app = express(); app.use(express.json()); app.use(router); server = app.listen(0); base = `http://127.0.0.1:${server.address().port}`; });
afterAll(() => server.close());
beforeEach(() => { state.tables.clear(); state.risk = []; state.published = []; state.script = {}; toolsAnswer(CLEAN); });

const APPROVE = { action: 'APPROVE', confidence: 0.9, reason: 'all clean', reasoning: 'all clean, in detail' };
const REJECT = { action: 'REJECT', confidence: 0.9, reason: 'too risky' };
async function onboard(script, body = {}) {
  state.script = script;
  await fetch(`${base}/sellers`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sellerId: 'SLR-D1', businessName: 'Bluebird', accountHolderName: 'Ann Example', email: 'ann@example.com', country: 'GB', ...body }) });
  for (let i = 0; i < 400 && !state.published.some(e => /^agent:decision:/.test(e.type)); i++) await new Promise(r => setTimeout(r, 5));
  const row = table('sellers').get('SLR-D1');
  return { status: row.status, stored: row.onboardingRiskAssessment, announced: state.published.find(e => e.type === 'agent:decision:complete'), result: agent.thoughtLog.at(-1).result };
}

describe('a changed decision of the onboarding agent', () => {
  it('is stored as it was when nothing changes it', async () => {
    const r = await onboard({ decision: APPROVE });
    expect([r.status, r.stored.decision, r.stored.confidence, r.result.decision.reason]).toEqual(['ACTIVE', 'APPROVE', 0.9, 'all clean']);
    expect(r.stored.reasoning).not.toContain('changed');
  });

  it('reflection: APPROVE to REJECT blocks the seller, with the reason and confidence of the reflection', async () => {
    const r = await onboard({ decision: APPROVE, reflection: { shouldRevise: true, revisedAction: 'REJECT', revisedConfidence: 0.6, concerns: ['the e-mail is new', 'no register entry'] } });
    expect(r.result.decision).toEqual({ action: 'REJECT', originalAction: 'APPROVE', changedBy: 'reflection', confidence: 0.6, reason: 'the e-mail is new; no register entry', llmEnhanced: true });
    expect([r.status, r.stored.decision, r.stored.confidence]).toEqual(['BLOCKED', 'REJECT', 0.6]);
    expect(r.stored.reasoning).toMatch(/^Decision changed from APPROVE to REJECT by reflection: the e-mail is new; no register entry/);
    expect(r.announced).toMatchObject({ decision: 'REJECT', confidence: 0.6, reasoning: 'the e-mail is new; no register entry' });
    expect(state.risk.map(e => e.eventType)).toContain('SELLER_BLOCKED');
  });

  it('reflection: REVIEW to APPROVE activates the seller; the same action keeps its reason', async () => {
    expect((await onboard({ decision: { action: 'REVIEW', confidence: 0.5, reason: 'r' }, reflection: { shouldRevise: true, revisedAction: 'APPROVE', revisedConfidence: 0.8, concerns: ['too strict'] } })).status).toBe('ACTIVE');
    state.published = [];
    const r = await onboard({ decision: APPROVE, reflection: { shouldRevise: true, revisedAction: 'APPROVE', revisedConfidence: 0.7, concerns: ['be less sure'] } });
    expect(r.result.decision).toMatchObject({ action: 'APPROVE', confidence: 0.7, reason: 'all clean' });
  });

  it('policy: an approval against a sanctions match becomes REVIEW', async () => {
    toolsAnswer(LISTED);
    vi.spyOn(agent, 'reflect').mockResolvedValueOnce({ shouldRevise: true, revisedAction: 'APPROVE', revisedConfidence: 0.8, concerns: ['a namesake'] });
    const r = await onboard({ decision: REJECT });
    expect(r.result.policyOverride).toBe(true);
    expect(r.result.decision).toMatchObject({ action: 'REVIEW', originalAction: 'APPROVE', changedBy: 'policy', confidence: null });
    expect(r.result.decision.reason).toContain('sanctions/watchlist match');
    expect([r.status, r.stored.decision]).toEqual(['UNDER_REVIEW', 'REVIEW']);
  });

  it('judge: an overturned REJECT becomes REVIEW', async () => {
    const r = await onboard({ decision: REJECT, judge: { quality: 0.2, recommendation: 'overturn', issues: ['thin'], reasoning: 'the evidence is thin' } });
    expect(r.result.decision).toMatchObject({ action: 'REVIEW', originalAction: 'REJECT', changedBy: 'judge', reason: 'the evidence is thin', confidence: null });
    expect([r.status, r.stored.decision, r.stored.confidence]).toEqual(['UNDER_REVIEW', 'REVIEW', null]);
  });

  it('citations: a downgrade keeps the shape', async () => {
    vi.spyOn(agent, 'generateOnboardingReasoning').mockReturnValueOnce('log').mockReturnValueOnce('bad [source:verify_email:1]');
    const { getCitationTracker } = await import('../../../agents/core/citation-tracker.js');
    vi.spyOn(getCitationTracker(), 'validateCitations').mockReturnValueOnce({ valid: false, issues: [], shouldDowngrade: true });
    const r = await onboard({ decision: REJECT });
    expect(r.result.decision).toMatchObject({ action: 'REVIEW', originalAction: 'REJECT', changedBy: 'citations' });
    expect(r.stored.decision).toBe('REVIEW');
  });

  it('an unknown or missing action is stored as REVIEW', async () => {
    for (const revisedAction of ['HOLD', 'approve', { a: 1 }]) {
      state.published = [];
      const r = await onboard({ decision: APPROVE, reflection: { shouldRevise: true, revisedAction, concerns: ['c'] } });
      expect([r.status, r.stored.decision]).toEqual(['UNDER_REVIEW', 'REVIEW']);
    }
    for (const result of [undefined, { success: false, error: 'x' }, { decision: null }, { decision: {} }, { decision: 'nonsense' }]) {
      state.published = [];
      vi.spyOn(agent, 'evaluateSeller').mockResolvedValueOnce({ result });
      const r = await onboard({});
      expect([r.status, r.stored.decision, r.stored.confidence]).toEqual(['UNDER_REVIEW', 'REVIEW', 0.5]);
    }
  });

  it('the test sellers follow the same rule', async () => {
    const spy = vi.spyOn(agent, 'evaluateSeller').mockResolvedValue({ result: { success: false, error: 'x' } });
    const sellers = await createTestSellersWithConnections();
    spy.mockRestore();
    expect(sellers.length).toBeGreaterThan(0);
    for (const s of sellers) expect([s.status, s.onboardingRiskAssessment.decision]).toEqual(['UNDER_REVIEW', 'REVIEW']);
  });
});

describe('changeDecision', () => {
  it('a text stays a text, whatever changed it; a missing decision becomes one', async () => {
    const { changeDecision } = await import('../../../agents/core/decision-shape.js');
    for (const prior of ['BLOCK', undefined, null]) expect(changeDecision(prior, 'REVIEW', { by: 'judge', reason: 'r', confidence: 0.4 })).toBe('REVIEW');
    const prior = Object.freeze({ action: 'REJECT', confidence: 0.9, reason: 'old' });
    expect(changeDecision(prior, 'REVIEW', { by: 'judge' })).toEqual({ action: 'REVIEW', originalAction: 'REJECT', changedBy: 'judge', confidence: null, reason: 'Changed from REJECT to REVIEW by judge' });
  });
});
