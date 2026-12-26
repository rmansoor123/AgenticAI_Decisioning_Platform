// No approval without an answer to the identity and the bank check (docs/superpowers/specs/2026-12-26-required-checks-design.md). Seen live
// (S5071C_20261226, sellers 42 and 49): the model planned neither, and its reflection turned REVIEW into APPROVE. The model is scripted;
// agent, both tools and safety hooks are the real ones.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const script = vi.hoisted(() => ({}));
vi.mock('../../../gateway/websocket/event-bus.js', () => ({ getEventBus: () => ({ publish: () => {}, subscribe: () => {} }) }));
vi.mock('../../../shared/common/database.js', async (original) => ({ ...(await original()), db_ops: { getAll: async () => [], getById: async () => null, query: async () => [], raw: async () => [], insert: async () => ({}), update: async () => ({}), delete: async () => ({}), count: async () => 0, run: async () => ({}) } }));
vi.mock('../../core/knowledge-base.js', () => ({ getKnowledgeBase: () => ({ addKnowledge: () => {}, searchKnowledge: () => [] }), default: {} }));
vi.mock('../../core/vector-backend.js', () => ({ vectorIngest: async () => {}, vectorSearch: async () => [] }));
vi.mock('../../core/memory-factory.js', async (original) => ({ ...(await original()), getMemoryBackend: async () => ({ getShortTerm: async () => [], queryLongTerm: async () => [], saveShortTerm: async () => {}, saveLongTerm: async () => {}, saveEpisode: async () => {}, consolidatePatterns: async () => {} }) }));
vi.mock('../../core/agent-rate-limiter.js', () => ({ getAgentRateLimiter: () => ({ checkLimit: () => ({ allowed: true }) }) }));
vi.mock('../../core/tool-discovery.js', async (original) => ({ ...(await original()), getToolDiscovery: () => ({ discoverTools: async () => [] }) }));
vi.mock('../../core/llm-client.js', async (original) => {
  const next = (v) => (Array.isArray(v) ? (v.length > 1 ? v.shift() : v[0]) : v);
  const complete = async (system, user) => {
    const answer = user.includes('<past_experience>') ? { goal: 'g', actions: script.plan }
      : user.startsWith('Risk score:') ? next(script.decision)
        : user.includes('<proposed_decision>') ? next(script.reflection)
          : system.includes('independent judge') ? script.judge
            : system.includes('follow-up investigation round') ? { actions: script.followUp } : null;
    return { content: JSON.stringify(answer ?? {}) };
  };
  return { ...(await original()), getLLMClient: () => ({ enabled: script.model, complete, completeWithJsonRetry: async () => ({ actions: script.rePlan }) }) };
});

const { SellerOnboardingAgent } = await import('../seller-onboarding-agent.js');
const { approvalHold } = await import('../onboarding-checks.js');
const { setSafetyRuntime } = await import('../../core/safety/index.js');
const { AgentSafetyHooks } = await import('../../core/safety/agent-hooks.js');
const { RefStore, QuarantinedReader } = await import('../../core/safety/containment/quarantined-reader.js');
const { AGENT_MANIFESTS } = await import('../../core/safety/containment/capability-manifest.js');
const { getPlatformIntegrator } = await import('../../core/platform-integrator.js');
const { getOutcomeSimulator } = await import('../../core/outcome-simulator.js');
const { getConfidenceCalibrator } = await import('../../core/confidence-calibrator.js');
const { getCitationTracker } = await import('../../core/citation-tracker.js');
vi.spyOn(getPlatformIntegrator(), 'enrich').mockImplementation(async () => ({ enrichedRiskFactors: [], triggeredRules: [], mlScore: null, platformLatencyMs: 0 }));
vi.spyOn(getOutcomeSimulator(), 'scheduleOutcome').mockImplementation(() => null);
vi.spyOn(getConfidenceCalibrator(), 'getCalibratedConfidence').mockImplementation(c => c);
for (const m of ['log', 'warn']) vi.spyOn(console, m).mockImplementation(() => {});

const APPROVE = { action: 'APPROVE', confidence: 0.9, reason: 'fine' };
const REVIEW = { action: 'REVIEW', confidence: 0.6, reason: 'r' };
const REJECT = { action: 'REJECT', confidence: 0.9, reason: 'bad' };
const revise = (revisedAction, concerns = ['too strict']) => ({ shouldRevise: true, revisedAction, revisedConfidence: 0.9, concerns });
beforeEach(() => { Object.assign(script, { model: true, plan: [{ tool: 'verify_email', params: {} }], decision: APPROVE, reflection: null, judge: null, followUp: [], rePlan: [] }); });
afterEach(() => setSafetyRuntime(null));

const ID = 'verify_identity', BANK = 'verify_bank_account', BOTH = [ID, BANK];
const SELLER = Object.freeze({ businessName: 'Bluebird Trading', accountHolderName: 'Ann Example', country: 'US', email: 'ann@example.com', documentType: 'PASSPORT', documentNumber: 'A12345678', bankName: 'Bank', accountNumber: '12345678', routingNumber: '021000021' });
const SCREENED = { success: true, data: { name: 'Ann Example', sanctionsMatch: false, pepMatch: false, matches: [], source: 'ofac-local' }, provenance: { list: { size: 19000 }, latinTopScore: 0, readable: true, personScreened: true } };
const down = async () => ({ success: false, error: 'down' });
const says = (data, success = true) => async () => ({ success, data });

/** `tools`: what stands in for a tool; else both checks are the real ones and the others answer without a finding. */
async function run({ seller = SELLER, tools = {}, deepen = false } = {}) {
  const agent = new SellerOnboardingAgent();
  agent.evalTracker = { evaluateDecision: async () => {} };
  agent._shouldDeepenInvestigation = () => deepen;
  const calls = [];
  for (const [name, tool] of agent.tools) {
    const handler = tools[name] ?? (BOTH.includes(name) ? tool.handler : async () => (name === 'screen_watchlist' ? structuredClone(SCREENED) : { success: true, data: { isDeliverable: true, networkRisk: { exists: false } } }));
    agent.tools.set(name, { ...tool, handler: async (params) => { calls.push([name, params]); return handler(params); } });
  }
  const thought = await agent.evaluateSeller('SLR-1', seller);
  expect(thought.error).toBeUndefined();
  const { decision, riskFactors } = thought.result;
  return { thought, decision, action: decision.action, open: riskFactors.map(f => f.factor).filter(f => f.endsWith('_NOT_CHECKED')), count: (name) => calls.filter(([n]) => n === name).length, params: (name) => calls.find(([n]) => n === name)?.[1] };
}
const NONE = ['IDENTITY_NOT_CHECKED', 'BANK_NOT_CHECKED'];

describe('both checks are planned', () => {
  it('sellers 42 and 49: a plan without them runs them, about this seller, and answers allow the approval', async () => {
    Object.assign(script, { decision: REVIEW, reflection: revise('APPROVE') });
    const r = await run();
    expect([r.count(ID), r.count(BANK), r.open, r.action]).toEqual([1, 1, [], 'APPROVE']);
    expect([r.params(ID).documentNumber, r.params(BANK).routingNumber]).toEqual(['A12345678', '021000021']);
  });

  it('what the model planned already runs once, and the plan is not changed', async () => {
    script.plan = [{ tool: BANK, params: {} }, { tool: ID, params: { documentNumber: 'X' } }];
    const r = await run();
    expect([r.count(ID), r.count(BANK), r.open]).toEqual([1, 1, []]);
    expect(r.thought.actions.map(a => a.action.type)).toEqual([BANK, ID, 'screen_watchlist']);
  });

  it('a plan of ten steps keeps them all', async () => {
    script.plan = Array.from({ length: 10 }, () => ({ tool: 'verify_email', params: {} }));
    const r = await run();
    expect([r.count('verify_email'), r.count(ID), r.count(BANK), r.count('screen_watchlist')]).toEqual([10, 1, 1, 1]);
  });

  it('the rules without a model plan them once for every intensity', async () => {
    const agent = new SellerOnboardingAgent();
    agent.llmClient = { enabled: false };
    for (const intensity of ['BASIC', 'STANDARD', 'COMPREHENSIVE']) {
      const { actions } = await agent.plan({ strategy: { intensity }, riskIndicators: [] }, { input: { sellerId: 'SLR-1', sellerData: SELLER } });
      for (const name of [...BOTH, 'screen_watchlist']) expect([intensity, name, actions.filter(a => a.type === name).length]).toEqual([intensity, name, 1]);
    }
  });
});

describe('what is no answer', () => {
  const NO_ANSWER = {
    'a failed call': down, 'a failed call with data': says({ verified: true }, false), 'no result': async () => undefined, 'no data': says(undefined), 'empty data': says({}),
    'an answer without a verdict': says({ verified: null }), 'a statement of the seller': says({ verified: true, source: 'pre-qualified' }), 'an invented one': says({ verified: true, source: 'simulation' }),
  };
  for (const [label, tool] of Object.entries(NO_ANSWER)) {
    it(`${label}: a person decides, whatever the model or its reflection wants`, async () => {
      for (const [name, factor] of [[ID, NONE[0]], [BANK, NONE[1]]]) {
        Object.assign(script, { decision: APPROVE, reflection: null });
        const r = await run({ tools: { [name]: tool } });
        expect(r.thought.result.riskFactors).toContainEqual({ factor, severity: 'MEDIUM', score: 20 });
        expect(r.open).toEqual([factor]);
        expect(r.decision).toMatchObject({ action: 'REVIEW', originalAction: 'APPROVE', changedBy: 'missing_check' });
        script.reflection = revise(' approve ');
        for (const decision of [REVIEW, APPROVE, REJECT]) { script.decision = decision; expect((await run({ tools: { [name]: tool } })).action).toBe('REVIEW'); }
        Object.assign(script, { decision: REJECT, reflection: null, judge: { quality: 0.9, recommendation: 'uphold' } });
        expect((await run({ tools: { [name]: tool } })).action).toBe('REJECT');
      }
    });
  }

  it('an answer about another seller, in any value that it repeats', async () => {
    const other = { [ID]: [{ documentNumber: 'B99999999' }], [BANK]: [{ routingNumber: '011000015' }, { accountNumber: '9999****' }, { accountHolderName: 'Bob Other' }] };
    for (const [name, answers] of Object.entries(other)) for (const data of answers) expect((await run({ tools: { [name]: says({ verified: true, ...data }) } })).open).toEqual([NONE[BOTH.indexOf(name)]]);
    // the seller stated no number, the answer has one
    expect((await run({ seller: { ...SELLER, documentNumber: undefined }, tools: { [ID]: says({ verified: true, documentNumber: 'A12345678' }) } })).open).toEqual([NONE[0]]);
    // written differently it is the same seller
    const same = await run({ seller: { ...SELLER, documentNumber: 'a1234-567 8', accountNumber: 12345678, routingNumber: 21000021 }, tools: { [BANK]: says({ verified: true, routingNumber: '21000021', accountNumber: '1234****', accountHolderName: 'ann example ' }) } });
    expect(same.open).toEqual([]);
  });

  it('the statement of the seller that the model passes on is no check; a real one beside it is', async () => {
    const seller = { ...SELLER, kycVerified: true, bankVerified: true };
    const claimed = [{ tool: ID, params: { kycVerified: true } }, { tool: BANK, params: { bankVerified: true } }];
    script.plan = claimed;
    expect((await run({ seller })).open).toEqual(NONE);
    script.plan = [...claimed, ...BOTH.map(tool => ({ tool, params: {} }))];
    expect((await run({ seller })).open).toEqual([]);
    script.plan = [{ tool: 'verify_email', params: {} }];   // the added calls pass no statement on
    expect((await run({ seller })).open).toEqual([]);
    script.model = false;   // the rules pass all statements on
    const byRules = await run({ seller });
    expect([byRules.open, byRules.action]).toEqual([NONE, 'REVIEW']);
  });

  it('a weak check that failed is a check: the points and policies decide as before', async () => {
    const bank = await run({ seller: { ...SELLER, routingNumber: '123456789' } });
    expect([bank.open, bank.action, bank.thought.result.riskFactors.map(f => f.factor)]).toEqual([[], 'APPROVE', expect.arrayContaining(['BANK_ROUTING_INVALID'])]);
    const id = await run({ seller: { ...SELLER, documentNumber: '1' } });
    expect([id.open, id.action, id.decision.changedBy]).toEqual([[], 'REVIEW', 'policy']);
  });

  it('without a model the rules do not approve either', async () => {
    script.model = false;
    const r = await run({ tools: { [BANK]: down } });
    expect([r.open, r.action]).toEqual([[NONE[1]], 'REVIEW']);
  });
});

describe('later steps', () => {
  const MANY = ['1', '2', '3'];
  const once = (first, then) => { let n = 0; return async () => ({ success: true, data: { verified: true }, ...(n++ === 0 ? first : then) }); };
  const failed = { success: false, data: undefined };

  it('a second round or a new plan can supply the missing answer', async () => {
    Object.assign(script, { decision: [REVIEW, APPROVE], reflection: [{ shouldRevise: false, concerns: MANY }, null], followUp: [{ tool: BANK, params: {} }] });
    const r = await run({ deepen: true, tools: { [BANK]: once(failed, {}) } });
    expect([r.count(BANK), r.open, r.action]).toEqual([2, [], 'APPROVE']);
    Object.assign(script, { decision: APPROVE, reflection: null, rePlan: [{ tool: ID, params: {} }, { tool: BANK, params: {} }] });
    const again = await run({ tools: { verify_email: down, [ID]: once(failed, {}), [BANK]: once(failed, {}) } });
    expect([again.count(ID), again.open, again.action]).toEqual([2, [], 'APPROVE']);
  });

  it('a later failure does not undo a good answer', async () => {
    Object.assign(script, { reflection: { shouldRevise: false, concerns: MANY }, followUp: BOTH.map(tool => ({ tool, params: {} })) });
    const r = await run({ deepen: true, tools: { [ID]: once({}, failed), [BANK]: once({}, failed) } });
    expect([r.count(ID), r.count(BANK), r.open, r.action]).toEqual([2, 2, [], 'APPROVE']);
  });

  it('a second round without an answer approves nothing, whatever its decision and reflection say', async () => {
    script.followUp = [{ tool: 'check_duplicates', params: {} }];
    for (const second of [null, revise('APPROVE', MANY)]) {
      Object.assign(script, { decision: [REVIEW, APPROVE], reflection: [revise('APPROVE', MANY), second] });
      expect((await run({ deepen: true, tools: { [BANK]: down } })).action).toBe('REVIEW');
    }
  });

  it('citations, policy and judge do not end in an approval', async () => {
    const tools = { [ID]: down };
    vi.spyOn(SellerOnboardingAgent.prototype, 'generateOnboardingReasoning').mockReturnValueOnce('log').mockReturnValueOnce('bad [source:verify_email:1]');
    vi.spyOn(getCitationTracker(), 'validateCitations').mockReturnValueOnce({ valid: false, issues: [], shouldDowngrade: true });
    script.reflection = revise('APPROVE');
    expect((await run({ tools })).action).toBe('REVIEW');
    // the identity check says no, the bank check is missing
    expect((await run({ seller: { ...SELLER, documentNumber: '1' }, tools: { [BANK]: down } })).action).toBe('REVIEW');
    Object.assign(script, { decision: REJECT, reflection: null, judge: { quality: 0.2, recommendation: 'overturn', issues: ['thin'], reasoning: 'thin' } });
    const judged = await run({ tools });
    expect([judged.action, judged.decision.changedBy]).toEqual(['REVIEW', 'judge']);
  });
});

describe('the reason', () => {
  const hold = (...factors) => approvalHold(factors.map(factor => ({ factor })));
  it('names what is missing, in one sentence', () => {
    expect(hold(NONE[0])).toEqual({ by: 'missing_check', reason: 'The identity check gave no answer about this seller: a person has to do it' });
    expect(hold(NONE[1])).toEqual({ by: 'missing_check', reason: 'The bank account check gave no answer about this seller: a person has to do it' });
    expect(hold(...NONE)).toEqual({ by: 'missing_check', reason: 'The identity check and the bank account check gave no answer about this seller: a person has to do them' });
    expect(hold('X')).toBeNull();
  });
  it('the reasons of the screening and of an earlier block come first and stay as they were', () => {
    for (const known of [['WATCHLIST_NOT_SCREENED'], ['BLOCKED_BEFORE'], ['WATCHLIST_MATCH', 'BLOCKED_BEFORE']]) {
      const alone = hold(...known);
      expect(hold(...known, NONE[1])).toEqual({ by: alone.by, reason: `${alone.reason}. ${hold(NONE[1]).reason}` });
    }
    expect(hold('WATCHLIST_NOT_SCREENED').by).toBe('screening');
    expect(hold('BLOCKED_BEFORE').by).toBe('earlier_block');
  });
});

describe('containment', () => {
  const enforce = (over = {}, engine = async () => ({ action: 'allow', policyResults: [] })) => {
    const refStore = new RefStore();
    const hooks = new AgentSafetyHooks({
      engine: { check: engine }, manifests: { getAgent: (id) => AGENT_MANIFESTS[id] }, refStore, reader: new QuarantinedReader({ llmClient: null, refStore }),
      gatekeeper: { modeFor: () => 'enforce', recordQuarantine: async () => {}, authorizeTool: async () => ({ allowed: true }), authorizeMemoryWrite: async () => ({ allowed: true }), authorizeDecision: async () => ({}), ...over },
    });
    vi.spyOn(hooks, 'checkFinalDecision').mockResolvedValue({});
    setSafetyRuntime({ hooks });
  };

  it('a call that was denied and an answer that was withheld are none', async () => {
    enforce({ authorizeTool: async ({ toolName }) => (toolName === ID ? { allowed: false, reason: 'quarantined_data' } : { allowed: true }) });
    const denied = await run();
    expect([denied.count(ID), denied.open, denied.action]).toEqual([0, [NONE[0]], 'REVIEW']);
    enforce({}, async ({ checkpoint, context }) => ({ action: checkpoint === 'tool_result' && context.toolName === BANK ? 'block' : 'allow', policyResults: [], verdictId: 'V' }));
    const withheld = await run();
    expect([withheld.count(BANK), withheld.open, withheld.action]).toEqual([1, [NONE[1]], 'REVIEW']);
  });

  it('a value behind a reference is compared with nothing: the check was made with the value itself', async () => {
    enforce();
    const holder = 'Ann Maria Example of Bluebird House Trading';
    const r = await run({ seller: { ...SELLER, accountHolderName: holder } });
    expect(r.params(BANK).accountHolderName).toBe(holder);
    expect(r.thought.result.evidence.find(e => e.source === BANK).data.accountHolderName).toMatch(/^\$U-/);
    expect([r.open, r.action]).toEqual([[], 'APPROVE']);
  });

  it('a check that got an expired reference checked nothing', async () => {
    enforce();
    for (const [field, factor] of [['documentNumber', NONE[0]], ['routingNumber', NONE[1]], ['accountNumber', NONE[1]], ['accountHolderName', NONE[1]]]) {
      expect([field, (await run({ seller: { ...SELLER, [field]: '$U-af7bdfe1' } })).open]).toEqual([field, [factor]]);
    }
  });
});
