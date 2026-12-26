// A decision of the onboarding agent that is changed on the way (reflection, policy, judge, citations) reaches the stored seller: through
// POST /sellers with the real agent and a scripted language model. Before, the row had no decision and was always UNDER_REVIEW.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import express from 'express';

const state = vi.hoisted(() => ({ tables: new Map(), risk: [], published: [], script: {}, kept: [] }));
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
vi.mock('../../seller-risk/links/record.js', () => ({ recordLinkAssessment: () => ({}), saveAtSignUp: async () => {} })); // see link-assessment-route.test.js
vi.mock('../seller-onboarding/id-verification.js', () => ({ verifyIdWorkflow: async () => ({}) }));
vi.mock('../../../agents/core/knowledge-base.js', () => ({ getKnowledgeBase: () => ({ addKnowledge: (_n, entries) => { state.kept.push(...entries.map(e => ['knowledge', e.text, e.outcome])); }, searchKnowledge: () => [] }), default: {} }));
vi.mock('../../../agents/core/vector-backend.js', () => ({ vectorIngest: async () => {}, vectorSearch: async () => [] }));
vi.mock('../../../agents/core/memory-factory.js', async (original) => ({ ...(await original()), getMemoryBackend: async () => ({ getShortTerm: async () => [], queryLongTerm: async () => [], saveShortTerm: async () => {}, saveLongTerm: async (_a, _k, p) => { state.kept.push(['long', p.decision]); }, saveEpisode: async (_a, e) => { state.kept.push(['episode', e.decision]); }, consolidatePatterns: async () => {} }) }));
vi.mock('../../../agents/core/agent-rate-limiter.js', () => ({ getAgentRateLimiter: () => ({ checkLimit: () => ({ allowed: true }) }) }));
vi.mock('../../../agents/core/llm-client.js', async (original) => {
  // a list is answered one by one, the last answer again and again
  const next = (what) => { const s = state.script[what]; return Array.isArray(s) ? (s.length > 1 ? s.shift() : s[0]) : s; };
  const answerTo = (system, user) => {
    if (user.includes('<past_experience>')) return { goal: 'g', actions: ['screen_watchlist', 'verify_email', ...(state.script.also ?? [])].map(tool => ({ tool, params: {} })) };
    if (user.startsWith('Risk score:')) return next('decision');
    if (user.includes('<proposed_decision>')) return next('reflection');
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
const { getCitationTracker } = await import('../../../agents/core/citation-tracker.js');
const { setSafetyRuntime } = await import('../../../agents/core/safety/index.js');
const { getConfidenceCalibrator } = await import('../../../agents/core/confidence-calibrator.js');
vi.spyOn(getPlatformIntegrator(), 'enrich').mockImplementation(async () => ({ enrichedRiskFactors: [], triggeredRules: [], mlScore: null, platformLatencyMs: 0 }));
vi.spyOn(getOutcomeSimulator(), 'scheduleOutcome').mockImplementation(() => null);
vi.spyOn(getConfidenceCalibrator(), 'getCalibratedConfidence').mockImplementation(c => c);
for (const m of ['log', 'warn', 'error']) vi.spyOn(console, m).mockImplementation(() => {});
const REAL = new Map(agent.tools);
agent.evalTracker = { evaluateDecision: async () => {} };
agent.reasoningCheckpoint = { save: () => {}, clear: () => {} };
const deepens = agent._shouldDeepenInvestigation.bind(agent);
agent._shouldDeepenInvestigation = (...a) => state.script.deepen === true && deepens(...a);

const CLEAN = {
  screen_watchlist: { success: true, data: { name: 'Ann Example', businessName: 'Bluebird', sanctionsMatch: false, pepMatch: false, matches: [], source: 'ofac-local' }, provenance: { list: { size: 19000 }, latinTopScore: 0, readable: true, personScreened: true } },
  verify_email: { success: true, data: { isDeliverable: true, isDisposable: false } },
  verify_identity: { success: true, data: { verified: true } },
  verify_bank_account: { success: true, data: { verified: true } },
};
const UNVERIFIED = { ...CLEAN, verify_identity: { success: true, data: { verified: false } } };
const LISTED = { ...CLEAN, screen_watchlist: { success: true, data: { sanctionsMatch: true, pepMatch: false, matches: [] } } };
const toolsAnswer = (answers) => { for (const [name, tool] of agent.tools) agent.tools.set(name, { ...tool, handler: async () => structuredClone(answers[name] ?? { success: true, data: {} }) }); };

let server, base;
beforeAll(() => { const app = express(); app.use(express.json()); app.use(router); server = app.listen(0); base = `http://127.0.0.1:${server.address().port}`; });
afterAll(() => server.close());
beforeEach(() => { state.tables.clear(); state.risk = []; state.published = []; state.kept = []; state.script = {}; toolsAnswer(CLEAN); });

const APPROVE = { action: 'APPROVE', confidence: 0.9, reason: 'all clean', reasoning: 'all clean, in detail' };
const REJECT = { action: 'REJECT', confidence: 0.9, reason: 'too risky' };
async function onboard(script, body = {}) {
  state.script = script;
  await fetch(`${base}/sellers`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sellerId: 'SLR-D1', businessName: 'Bluebird', accountHolderName: 'Ann Example', email: 'ann@example.com', country: 'GB', documentNumber: 'A12345678', accountNumber: '12345678', ...body }) });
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
    expect(r.result.recommendation.originalAction).toBe('APPROVE');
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

  // Live run S5071C_20261226, sellers 42 and 49: the model planned neither check, its reflection turned REVIEW into APPROVE, both became ACTIVE.
  it('a plan without the identity and bank check: they run all the same, and without an answer no reflection activates the seller', async () => {
    const script = { decision: { action: 'REVIEW', confidence: 0.6, reason: 'r' }, reflection: { shouldRevise: true, revisedAction: 'APPROVE', revisedConfidence: 0.8, concerns: ['too strict'] } };
    const down = { success: false, error: 'down' };
    toolsAnswer({ ...CLEAN, verify_identity: down, verify_bank_account: down });
    const r = await onboard(script);
    expect(r.result.evidence.map(e => e.source).filter(s => /identity|bank/.test(s))).toEqual(['verify_identity', 'verify_bank_account']);
    expect([r.status, r.stored.decision, r.announced.decision]).toEqual(['UNDER_REVIEW', 'REVIEW', 'REVIEW']);
    expect(r.stored.signals.map(f => f.factor)).toEqual(expect.arrayContaining(['IDENTITY_NOT_CHECKED', 'BANK_NOT_CHECKED']));
    state.published = [];
    expect((await onboard({ decision: APPROVE })).stored.reasoning).toMatch(/^Decision changed from APPROVE to REVIEW by missing_check: The identity check and the bank account check gave no answer about this seller/);
    toolsAnswer(CLEAN);
    state.published = [];
    expect((await onboard(script)).status).toBe('ACTIVE');
    state.published = [];
    const bare = await onboard(script, { accountNumber: ' ', bankVerified: true });
    expect([bare.status, bare.stored.signals.at(-1)]).toEqual(['UNDER_REVIEW', { factor: 'BANK_NOT_CHECKED', severity: 'MEDIUM', score: 20, reason: 'not_given' }]);
  });

  // POL-002 as an example. It works on what a reflection revised, because that step writes a text for the policies to read.
  it('policy: a revised approval of a seller whose identity check failed becomes REVIEW', async () => {
    toolsAnswer(UNVERIFIED);
    const r = await onboard({ also: ['verify_identity'], decision: { action: 'REVIEW', confidence: 0.6, reason: 'r' }, reflection: { shouldRevise: true, revisedAction: 'APPROVE', revisedConfidence: 0.8, concerns: ['too strict'] } });
    expect(r.result.policyOverride).toBe(true);
    expect(r.result.decision).toMatchObject({ action: 'REVIEW', originalAction: 'APPROVE', changedBy: 'policy', confidence: null });
    expect(r.result.decision.reason).toContain('KYC verification failed');
    expect([r.status, r.stored.decision]).toEqual(['UNDER_REVIEW', 'REVIEW']);
  });

  describe('the policies on a direct approval, which no reflection revised', () => {
    const ok = (data) => ({ success: true, data });
    const HELD = {
      // the screening rule of the agent does not read watchlistMatch, so this one is the policy alone
      'POL-001': ['Cannot approve: sanctions/watchlist match detected', { screen_watchlist: ok({ sanctionsMatch: false, pepMatch: false, watchlistMatch: true, matches: [] }) }],
      'POL-002': ['Cannot approve: KYC verification failed', { verify_identity: ok({ verified: false }) }],
      'POL-003': ['Cannot approve: duplicate account with prior fraud detected', { check_duplicates: ok({ isDuplicate: true, duplicates: [{ sellerId: 'SLR-2', status: 'BLOCKED' }] }) }],
      'POL-005': ['Cannot auto-approve: risk score exceeds threshold', { verify_email: ok({ isDisposable: true, isDeliverable: false }), check_fraud_databases: ok({ isHighRisk: true }), check_duplicates: ok({ isDuplicate: true, duplicates: [] }) }],
    };
    for (const [policyId, [message, answers]] of Object.entries(HELD)) {
      it(`${policyId}: a person decides, and the row says why`, async () => {
        toolsAnswer({ ...CLEAN, ...answers });
        const r = await onboard({ also: Object.keys(answers), decision: APPROVE });
        expect(r.result.decision).toEqual({ action: 'REVIEW', originalAction: 'APPROVE', changedBy: 'policy', confidence: null, reason: message, llmEnhanced: true });
        expect(r.result.recommendation).toMatchObject({ action: 'REVIEW', originalAction: 'APPROVE', overriddenBy: [policyId] });
        expect([r.status, r.stored.decision, r.stored.confidence, r.stored.policyViolations]).toEqual(['UNDER_REVIEW', 'REVIEW', null, [{ policyId, message }]]);
        expect(r.stored.reasoning.startsWith(`Decision changed from APPROVE to REVIEW by policy: ${message}\n`)).toBe(true);
        expect(r.announced).toMatchObject({ decision: 'REVIEW', reasoning: message });
      });
    }

    it('a clean seller is approved, by the real identity and duplicate checks, and is no duplicate of itself', async () => {
      toolsAnswer(CLEAN);
      for (const name of ['verify_identity', 'check_duplicates']) agent.tools.set(name, REAL.get(name));
      const seller = { documentType: 'PASSPORT', documentNumber: 'A12345678', country: 'US', phone: '+15550100', taxId: 'T-1', riskTier: 'CRITICAL' };
      const script = { also: ['verify_identity', 'check_duplicates'], decision: APPROVE };
      const r = await onboard(script, seller);
      expect([r.status, r.stored.decision, r.result.policyOverride]).toEqual(['ACTIVE', 'APPROVE', undefined]);
      expect(r.stored).not.toHaveProperty('policyViolations');
      expect(r.result.evidence.map(e => e.source)).toEqual(expect.arrayContaining(['verify_identity', 'check_duplicates']));
      // the same seller beside a blocked one with its tax id
      table('sellers').set('SLR-2', { sellerId: 'SLR-2', taxId: 'T-1', status: 'BLOCKED' });
      state.published = [];
      expect((await onboard(script, seller)).stored.policyViolations.map(v => v.policyId)).toEqual(['POL-003']);
    });

    it('a REVIEW or REJECT is not touched by them, and the policies are asked about the word', async () => {
      const enforce = vi.spyOn(agent.policyEngine, 'enforce');
      toolsAnswer(UNVERIFIED);
      for (const [action, status] of [['REVIEW', 'UNDER_REVIEW'], ['REJECT', 'BLOCKED']]) {
        state.published = [];
        enforce.mockClear();
        const r = await onboard({ also: ['verify_identity'], decision: { action, confidence: 0.9, reason: 'r' }, judge: { quality: 0.9, recommendation: 'uphold' } });
        expect([r.status, r.result.policyOverride, r.stored.policyViolations]).toEqual([status, undefined, undefined]);
        expect(enforce.mock.calls[0][0].action).toBe(action);
      }
      enforce.mockRestore();
    });
  });

  it('judge: an overturned REJECT becomes REVIEW', async () => {
    const r = await onboard({ decision: REJECT, judge: { quality: 0.2, recommendation: 'overturn', issues: ['thin'], reasoning: 'the evidence is thin' } });
    expect(r.result.decision).toMatchObject({ action: 'REVIEW', originalAction: 'REJECT', changedBy: 'judge', reason: 'the evidence is thin', confidence: null });
    expect([r.status, r.stored.decision, r.stored.confidence]).toEqual(['UNDER_REVIEW', 'REVIEW', null]);
  });

  // The gate itself never downgrades an onboarding decision, for the same reason as the policies: it is asked about an object. So its
  // answer is made up here; what is tested is what the agent does with it.
  describe('after a citation downgrade', () => {
    const downgraded = (script) => {
      vi.spyOn(agent, 'generateOnboardingReasoning').mockReturnValueOnce('log').mockReturnValueOnce('bad [source:verify_email:1]');
      vi.spyOn(getCitationTracker(), 'validateCitations').mockReturnValueOnce({ valid: false, issues: [], shouldDowngrade: true });
      return onboard(script);
    };
    const events = vi.spyOn(agent, 'emitEvent');

    it('the decision keeps the shape', async () => {
      events.mockClear();
      const r = await downgraded({ decision: REJECT });
      expect(r.result.decision).toMatchObject({ action: 'REVIEW', originalAction: 'REJECT', changedBy: 'citations', reason: 'Too little cited evidence for REJECT' });
      expect(events.mock.calls.find(([t]) => t === 'agent:citation:downgrade')[1].originalDecision).toBe('REJECT');
      expect(r.stored.decision).toBe('REVIEW');
    });

    it('no reflection and no second round makes it an approval; a rejection is possible', async () => {
      const revise = (revisedAction, concerns = ['c']) => ({ shouldRevise: true, revisedAction, concerns });
      const MANY = ['1', '2', '3'];
      const none = { shouldRevise: false, concerns: MANY };
      for (const script of [{ decision: REJECT, reflection: revise('APPROVE') }, { decision: APPROVE, reflection: none, deepen: true }, { decision: APPROVE, reflection: revise('APPROVE', MANY), deepen: true }]) {
        const r = await downgraded(script);
        expect([r.status, r.result.decision.changedBy]).toEqual(['UNDER_REVIEW', 'citations']);
        expect(r.result.recommendation?.action ?? 'REVIEW').toBe('REVIEW');
      }
      expect((await downgraded({ decision: APPROVE, reflection: revise('REJECT'), judge: { quality: 0.9, recommendation: 'uphold' } })).status).toBe('BLOCKED');
    });
  });

  describe('with a second round of investigation', () => {
    const revise = (revisedAction) => ({ shouldRevise: true, revisedAction, revisedConfidence: 0.6, concerns: ['1', '2', '3'] });
    const NOTHING = { shouldRevise: false, concerns: ['fine now'] };
    const REVIEW = { action: 'REVIEW', confidence: 0.6, reason: 'r' };
    const CASES = [
      ['the first revision is kept when the second reflection has none', [APPROVE], [revise('REJECT'), NOTHING], 'BLOCKED', 'reflection'],
      ['the second one wins', [APPROVE], [revise('REJECT'), revise('REVIEW')], 'UNDER_REVIEW', 'reflection'],
      ['the second one alone counts too', [APPROVE], [{ ...NOTHING, concerns: ['1', '2', '3'] }, revise('REJECT')], 'BLOCKED', 'reflection'],
      ['a second one that is no action does not replace a valid first one', [APPROVE], [revise('REJECT'), revise('HOLD')], 'BLOCKED', 'reflection'],
      ['a first one that is no action does not end in an approval', [APPROVE], [revise('HOLD'), NOTHING], 'UNDER_REVIEW', undefined],
      ['a kept approval stands when the second round agrees', [REVIEW, APPROVE], [revise('APPROVE'), NOTHING], 'ACTIVE', undefined],
      ['a kept approval does not outweigh a second round that found more', [REVIEW, REJECT], [revise('APPROVE'), NOTHING], 'BLOCKED', undefined],
    ];
    for (const [label, decision, reflection, status, by] of CASES) {
      it(label, async () => {
        toolsAnswer(CLEAN);
        const r = await onboard({ deepen: true, decision, reflection });
        expect(r.result._investigationRounds).toBe(1);
        expect([r.status, r.stored.reasoning.match(/^Decision changed from \w+ to \w+ by (\w+)/)?.[1]]).toEqual([status, by]);
      });
    }

    it('an earlier revision never softens a later decision, and a second revision decides', async () => {
      const STATUS = { APPROVE: 'ACTIVE', REVIEW: 'UNDER_REVIEW', REJECT: 'BLOCKED' };
      toolsAnswer(CLEAN);
      const ACTIONS = Object.keys(STATUS);   // from mild to severe
      for (const earlier of ACTIONS) {
        for (const later of ACTIONS) {
          for (const second of [null, ...ACTIONS]) {
            state.published = [];
            state.tables.clear();   // a seller that was blocked before is not approved
            const r = await onboard({ deepen: true, judge: { quality: 0.9, recommendation: 'uphold' }, decision: [REVIEW, { action: later, confidence: 0.8, reason: 'later' }], reflection: [revise(earlier), second ? revise(second) : NOTHING] });
            const harsher = ACTIONS[Math.max(ACTIONS.indexOf(earlier), ACTIONS.indexOf(later))];
            expect([earlier, later, second, r.status]).toEqual([earlier, later, second, STATUS[second ?? harsher]]);
          }
        }
      }
    });
  });

  describe('a safety hold', () => {
    const held = async (script) => {
      const checkFinalDecision = vi.fn(async ({ thought }) => ({ originalAction: thought.result.recommendation?.action ?? thought.result.decision.action, enforcedAction: 'REVIEW', reason: 'tier3_untrusted_evidence', requiresHumanApproval: true, verdict: null }));
      setSafetyRuntime({ hooks: { checkFinalDecision, checkAgentInput: async () => ({ blocked: false, verdict: { policyResults: [] } }), prepareInput: async ({ input, context }) => ({ input, context, quarantined: [], applied: false }), beforeTool: async ({ params }) => ({ allowed: true, params }),
        runInToolContext: (_c, fn) => fn(), afterTool: async ({ result }) => ({ result }), checkLlmOutput: async ({ content }) => ({ content }), checkMemoryWrite: async () => ({ allowed: true }), stampProvenance: (e) => e, labelRetrieved: async ({ items }) => items } });
      try { return await onboard(script); } finally { setSafetyRuntime(null); }
    };

    it('states its own reason, not the one of the approval', async () => {
      const r = await held({ decision: APPROVE });
      expect(r.result.decision).toEqual({ action: 'REVIEW', originalAction: 'APPROVE', changedBy: 'safety', confidence: null, reason: 'tier3_untrusted_evidence', llmEnhanced: true, safetyOverride: true });
      expect([r.status, r.stored.confidence]).toEqual(['UNDER_REVIEW', null]);
    });

    it('after a revision it is a change by safety, not one from REVIEW to REVIEW', async () => {
      const r = await held({ decision: { action: 'REVIEW', confidence: 0.6, reason: 'r' }, reflection: { shouldRevise: true, revisedAction: 'APPROVE', concerns: ['too strict'] } });
      expect(r.stored.reasoning).toMatch(/^Decision changed from APPROVE to REVIEW by safety: tier3_untrusted_evidence/);
    });
  });

  it('is remembered by its action, unchanged or changed', async () => {
    for (const [script, action, outcome] of [[{ decision: APPROVE }, 'APPROVE', 'legitimate'], [{ decision: APPROVE, reflection: { shouldRevise: true, revisedAction: 'REJECT', revisedConfidence: 0.6, concerns: ['c'] } }, 'REJECT', 'fraud']]) {
      state.kept = [];
      state.published = [];
      await onboard(script);
      expect(state.kept).toEqual(expect.arrayContaining([['knowledge', expect.stringMatching(`^Decision: ${action}\\. `), outcome], ['long', action], ['episode', action]]));
      expect(JSON.stringify(state.kept)).not.toContain('[object Object]');
    }
  });

  it('concerns of the reflection that are no list do not stop the run', async () => {
    const r = await onboard({ decision: APPROVE, reflection: { shouldRevise: true, revisedAction: 'REJECT', concerns: {} }, judge: { quality: 0.9, recommendation: 'uphold' } });
    expect([r.status, r.result.decision.reason]).toEqual(['BLOCKED', 'Changed from APPROVE to REJECT by reflection']);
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

  describe('the id of a seller that was blocked', () => {
    const put = (row) => table('sellers').set('SLR-D1', { sellerId: 'SLR-D1', ...row });
    const again = (script = { decision: APPROVE }, body) => { state.published = []; return onboard(script, body); };
    const human = (path, method, body) => fetch(`${base}/sellers/SLR-D1${path}`, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

    it('is never activated by a new evaluation, and factor and reason say why', async () => {
      put({ status: 'BLOCKED' });
      for (let i = 0; i < 3; i++) {   // the first run overwrites the BLOCKED
        const r = await again({ decision: APPROVE }, { blockedBefore: false });
        expect([r.status, r.stored.decision]).toEqual(['UNDER_REVIEW', 'REVIEW']);
        expect(r.stored.reasoning).toMatch(/^Decision changed from APPROVE to REVIEW by earlier_block: .*blocked before/);
        expect(r.stored.signals.filter(f => f.factor === 'BLOCKED_BEFORE')).toHaveLength(1);
      }
      expect((await again({ decision: REJECT, judge: { quality: 0.9, recommendation: 'uphold' } })).status).toBe('BLOCKED');
    });

    it('not after a failed run either', async () => {
      for (const when of ['before', 'during']) {
        state.tables.clear();
        if (when === 'before') put({ status: 'BLOCKED' });
        vi.spyOn(agent, 'evaluateSeller').mockImplementationOnce(async () => { if (when === 'during') put({ status: 'BLOCKED' }); throw new Error('down'); });
        state.published = [];
        await fetch(`${base}/sellers`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sellerId: 'SLR-D1', businessName: 'B' }) });
        for (let i = 0; i < 400 && !state.published.length; i++) await new Promise(r => setTimeout(r, 5));
        expect(table('sellers').get('SLR-D1').status).toBe('EVALUATION_FAILED');
        expect((await again()).status).toBe('UNDER_REVIEW');
      }
    });

    it('not when it was blocked while the run was going on', async () => {
      const evaluate = agent.evaluateSeller.bind(agent);
      const spy = vi.spyOn(agent, 'evaluateSeller').mockImplementationOnce(async (...a) => { const r = await evaluate(...a); put({ status: 'BLOCKED' }); return r; });
      const r = await again();
      spy.mockRestore();
      expect([r.status, r.stored.signals.some(f => f.factor === 'BLOCKED_BEFORE'), r.announced.decision]).toEqual(['UNDER_REVIEW', true, 'REVIEW']);
      expect((await again()).status).toBe('UNDER_REVIEW');
    });

    it('a person who activates the seller during the run is not overruled, whatever the run decides', async () => {
      const evaluate = agent.evaluateSeller.bind(agent);
      const during = async (work, script, before, body) => {
        state.tables.clear();
        state.risk = [];
        if (before) put(before);
        const spy = vi.spyOn(agent, 'evaluateSeller').mockImplementationOnce(async (...a) => { const r = script ? await evaluate(...a) : null; await work(); if (!r) throw new Error('down'); return r; });
        state.published = [];
        if (script) await again(script, body);
        else {
          await fetch(`${base}/sellers`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sellerId: 'SLR-D1', businessName: 'B' }) });
          for (let i = 0; i < 400 && !state.published.length; i++) await new Promise(r => setTimeout(r, 5));
        }
        spy.mockRestore();
        return table('sellers').get('SLR-D1');
      };
      const patch = (status) => () => human('/status', 'PATCH', { status, reason: 'checked' });
      const REJECTED = { decision: REJECT, judge: { quality: 0.9, recommendation: 'uphold' } };
      for (const before of [{ status: 'BLOCKED' }, null]) {
        for (const script of [{ decision: APPROVE }, { decision: { action: 'REVIEW', confidence: 0.6, reason: 'r' } }, REJECTED, null]) {
          const row = await during(patch('ACTIVE'), script, before);
          expect([row.status, row.blockedBefore, row.statusHistory.map(h => [h.to, h.reason])]).toEqual(['ACTIVE', undefined, [['ACTIVE', 'checked']]]);
          expect(state.risk.map(e => e.eventType)).not.toContain('SELLER_BLOCKED');
          if (script === REJECTED) expect(row.onboardingRiskAssessment.decision).toBe('REJECT');   // what the run found stays readable
        }
      }
      // another status is no activation, and nor is an ACTIVE that no person set
      expect((await during(patch('UNDER_REVIEW'), { decision: APPROVE }, { status: 'BLOCKED' })).status).toBe('UNDER_REVIEW');
      expect((await during(async () => { await patch('ACTIVE')(); await patch('BLOCKED')(); }, { decision: APPROVE })).status).toBe('UNDER_REVIEW');
      expect((await during(() => put({ status: 'ACTIVE' }), REJECTED)).status).toBe('BLOCKED');
      const setActive = () => { table('sellers').get('SLR-D1').status = 'ACTIVE'; };
      expect((await during(async () => { await patch('UNDER_REVIEW')(); setActive(); }, REJECTED)).status).toBe('BLOCKED');
      expect((await during(setActive, REJECTED, null, { statusHistory: [{ to: 'ACTIVE' }] })).status).toBe('BLOCKED');   // sent by the caller
    });

    describe('what only the platform writes, sent by a caller', () => {
      const REJECTED = { decision: REJECT, judge: { quality: 0.9, recommendation: 'uphold' } };
      const REVIEWED = { action: 'REVIEW', confidence: 0.6, reason: 'r' };
      const LATER = '2099-01-01T00:00:00.000Z';
      const FORGED = [{ from: 'BLOCKED', to: 'ACTIVE', reason: 'forged', timestamp: LATER }];
      const PAST = [{ from: 'ACTIVE', to: 'BLOCKED', reason: 'fraud', timestamp: '2026-01-01T00:00:00.000Z' }];
      const post = (body) => fetch(`${base}/sellers`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sellerId: 'SLR-D1', businessName: 'Bluebird', ...body }) });
      /** One run, with `work` between the decision of the agent and its storing. */
      const during = async (work, script, body) => {
        const evaluate = agent.evaluateSeller.bind(agent);
        const spy = vi.spyOn(agent, 'evaluateSeller').mockImplementationOnce(async (...a) => { const r = await evaluate(...a); await work(); return r; });
        const r = await again(script, body);
        spy.mockRestore();
        return r;
      };
      const row = () => table('sellers').get('SLR-D1');

      it('a PUT with status and history during a run activates nobody', async () => {
        for (const before of [{ status: 'BLOCKED', statusHistory: PAST }, null]) {
          state.tables.clear();
          if (before) put(before);
          expect((await during(() => human('', 'PUT', { status: 'ACTIVE', statusHistory: FORGED }), REJECTED)).status).toBe('BLOCKED');
          expect(row().statusHistory).toEqual(before?.statusHistory);
          expect((await again()).status).toBe('UNDER_REVIEW');
        }
      });

      it('nor does a PUT after the run: the seller stays blocked and marked', async () => {
        put({ status: 'BLOCKED', statusHistory: PAST });
        await human('', 'PUT', { status: 'ACTIVE', statusHistory: FORGED, phone: '1' });
        expect(row()).toMatchObject({ status: 'BLOCKED', statusHistory: PAST, blockedBefore: true, phone: '1' });
      });

      it('nor does a second POST during a run, whichever run ends last', async () => {
        put({ status: 'BLOCKED', statusHistory: PAST });
        let release;
        const held = new Promise(r => { release = r; });
        const second = async () => {   // its run goes on until the first one is stored
          vi.spyOn(agent, 'evaluateSeller').mockImplementationOnce(async () => { await held; return { result: { decision: APPROVE } }; });
          await post({ status: 'ACTIVE', statusHistory: FORGED });
        };
        expect((await during(second, REJECTED)).status).toBe('BLOCKED');
        state.published = [];
        release();
        for (let i = 0; i < 400 && !state.published.length; i++) await new Promise(r => setTimeout(r, 5));
        expect(row()).toMatchObject({ status: 'UNDER_REVIEW', statusHistory: PAST, blockedBefore: true });
      });

      it('a stored history survives POST, PUT and what a person adds during the run', async () => {
        put({ status: 'UNDER_REVIEW', statusHistory: PAST });
        await human('', 'PUT', { statusHistory: [] });
        expect(row().statusHistory).toEqual(PAST);
        await again({ decision: REVIEWED }, { statusHistory: FORGED });
        expect(row().statusHistory).toEqual(PAST);
        await during(() => human('/status', 'PATCH', { status: 'UNDER_REVIEW', reason: 'looking' }), { decision: REVIEWED });
        expect(row().statusHistory.map(h => h.reason)).toEqual(['fraud', 'looking']);
      });

      it('an activation counts only when it is newer than the start of the run', async () => {
        const at = (timestamp) => () => { Object.assign(row(), { status: 'ACTIVE', statusHistory: [{ from: 'BLOCKED', to: 'ACTIVE', timestamp }] }); };
        for (const old of ['2026-01-01T00:00:00.000Z', undefined, 'x']) expect([old, (await during(at(old), REJECTED)).status]).toEqual([old, 'BLOCKED']);
        // an activation before the run is none during it
        state.tables.clear();
        put({ status: 'ACTIVE', statusHistory: [{ from: 'BLOCKED', to: 'ACTIVE', timestamp: LATER }] });
        expect((await during(() => { row().status = 'ACTIVE'; }, REJECTED)).status).toBe('BLOCKED');
      });

      it('no other field of the platform is taken from POST or PUT; claims are', async () => {
        const forged = { honestAssessment: 'F', linkAssessment: 'F', reviewPriority: 'F', simulated: true, simulationRun: 'F', blockedBefore: true, onboardingRiskAssessment: { decision: 'APPROVE', policyViolations: [] }, policyViolations: ['F'], safety: { documentFailed: true }, riskTier: 'LOW', riskScore: 0 };
        let seen;
        await during(() => { seen = structuredClone(row()); }, { decision: APPROVE }, { ...forged, kycVerified: true });
        for (const f of Object.keys(forged)) expect([f, seen[f]]).toEqual([f, undefined]);
        expect(seen.kycVerified).toBe(true);
        const stored = { status: 'UNDER_REVIEW', riskTier: 'CRITICAL', riskScore: 90, onboardingRiskAssessment: { decision: 'REVIEW' } };
        put(stored);
        await human('', 'PUT', { ...forged, bankVerified: true });
        expect(row()).toEqual({ sellerId: 'SLR-D1', ...stored, bankVerified: true, updatedAt: expect.any(String) });
      });

      it('the event of a run that a person overruled says so, with the status that is stored', async () => {
        const activate = () => human('/status', 'PATCH', { status: 'ACTIVE', reason: 'checked' });
        const r = await during(activate, REJECTED);
        expect(r.announced).toMatchObject({ decision: 'REJECT', status: 'ACTIVE', overruledBy: 'person' });
        expect(r.announced.reasoning).toMatch(/^A person activated the seller during the run, so its REJECT was not applied\. too risky/);
        for (const [work, script, decision, status] of [[activate, { decision: APPROVE }, 'APPROVE', 'ACTIVE'], [() => {}, REJECTED, 'REJECT', 'BLOCKED']]) {
          state.tables.clear();
          const { announced } = await during(work, script);
          expect(announced).toMatchObject({ decision, status });
          expect(announced).not.toHaveProperty('overruledBy');
        }
        state.tables.clear();
        state.published = [];
        vi.spyOn(agent, 'evaluateSeller').mockImplementationOnce(async () => { await activate(); throw new Error('down'); });
        await post({});
        for (let i = 0; i < 400 && !state.published.length; i++) await new Promise(r => setTimeout(r, 5));
        expect(state.published[0]).toMatchObject({ type: 'agent:decision:error', status: 'ACTIVE' });
      });
    });

    it('an edit or another status does not lift it, only a person who activates the seller', async () => {
      for (const [path, method, body] of [['', 'PUT', { status: 'PENDING', blockedBefore: false }], ['/status', 'PATCH', { status: 'UNDER_REVIEW' }]]) {
        put({ status: 'BLOCKED' });
        await human(path, method, body);
        await human('', 'PUT', { blockedBefore: false });
        expect((await again()).status).toBe('UNDER_REVIEW');
      }
      await human('/status', 'PATCH', { status: 'ACTIVE' });
      expect(table('sellers').get('SLR-D1')).not.toHaveProperty('blockedBefore');
      expect((await again()).status).toBe('ACTIVE');
    });

    it('a seller that never was blocked cannot be marked from outside, and gets no new field', async () => {
      put({ status: 'UNDER_REVIEW' });
      await human('', 'PUT', { phone: '1', blockedBefore: true });
      expect((await again({ decision: APPROVE }, { blockedBefore: true })).status).toBe('ACTIVE');
      expect(table('sellers').get('SLR-D1')).not.toHaveProperty('blockedBefore');
    });
  });

  it('the test sellers follow the same rule', async () => {
    const spy = vi.spyOn(agent, 'evaluateSeller').mockResolvedValue({ result: { success: false, error: 'x' } });
    const sellers = await createTestSellersWithConnections();
    spy.mockRestore();
    expect(sellers.length).toBeGreaterThan(0);
    for (const s of sellers) expect([s.status, s.onboardingRiskAssessment.decision]).toEqual(['UNDER_REVIEW', 'REVIEW']);
  });

  it('a test seller whose evaluation fails is not active', async () => {
    const seen = [];
    const spy = vi.spyOn(agent, 'evaluateSeller').mockImplementation(async (_id, s) => { seen.push(s.status); throw new Error('down'); });
    const sellers = await createTestSellersWithConnections();
    spy.mockRestore();
    expect(new Set(seen)).toEqual(new Set(['EVALUATING']));
    for (const s of sellers) expect(table('sellers').get(s.sellerId)).toMatchObject({ status: 'EVALUATION_FAILED', error: 'down' });
  });

  it('words and zeros in the place of the numbers activate nobody, with both real tools', async () => {
    const real = Object.fromEntries(['verify_identity', 'verify_bank_account'].map(n => [n, REAL.get(n)]));
    for (const [documentNumber, accountNumber] of [['unknown', 'none'], ['undefined', 'null'], ['00000', '0000'], ['A12345678', '===='], ['\u3164', '12345678']]) {
      toolsAnswer(CLEAN);
      for (const [n, tool] of Object.entries(real)) agent.tools.set(n, tool);
      state.published = [];
      const r = await onboard({ decision: { action: 'REVIEW', confidence: 0.6, reason: 'r' }, reflection: { shouldRevise: true, revisedAction: 'APPROVE', revisedConfidence: 0.8, concerns: ['too strict'] } }, { documentNumber, accountNumber, routingNumber: '021000021' });
      expect([documentNumber, accountNumber, r.status]).toEqual([documentNumber, accountNumber, 'UNDER_REVIEW']);
    }
    state.published = [];
    expect((await onboard({ decision: APPROVE }, { routingNumber: '021000021' })).status).toBe('ACTIVE');
  });
});

describe('changeDecision', () => {
  it('a text stays a text, whatever changed it; a missing decision becomes one', async () => {
    const { changeDecision } = await import('../../../agents/core/decision-shape.js');
    for (const prior of ['BLOCK', undefined, null]) expect(changeDecision(prior, 'REVIEW', { by: 'judge', reason: 'r', confidence: 0.4 })).toBe('REVIEW');
    const prior = Object.freeze({ action: 'REJECT', confidence: 0.9, reason: 'old' });
    expect(changeDecision(prior, 'REVIEW', { by: 'judge' })).toEqual({ action: 'REVIEW', originalAction: 'REJECT', changedBy: 'judge', confidence: null, reason: 'Changed from REJECT to REVIEW by judge' });
    // the same action again is no change: who made the last one stays
    const changed = changeDecision(prior, 'REVIEW', { by: 'citations', reason: 'thin' });
    expect(changeDecision(changed, 'REVIEW', { by: 'reflection', reason: 'x', confidence: 0.7 })).toEqual({ ...changed, confidence: 0.7 });
    expect(changeDecision(prior, 'REJECT', { by: 'reflection' })).toEqual(prior);
  });
});
