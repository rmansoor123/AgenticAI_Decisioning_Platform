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
const { approvalHold, numbersGiven, withUnchecked } = await import('../onboarding-checks.js');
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
  return { thought, decision, action: decision.action, factors: riskFactors.map(f => f.factor), open: riskFactors.map(f => f.factor).filter(f => f.endsWith('_NOT_CHECKED')), count: (name) => calls.filter(([n]) => n === name).length, params: (name) => calls.find(([n]) => n === name)?.[1] };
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

  it('a statement of the seller never replaces the two checks, with a model, with the rules, in the follow-up', async () => {
    const claims = { kycVerified: true, bankVerified: true, _preQualified: true, idVerification: { isValid: true, confidence: 0.97, extractedData: { firstName: 'Cid', lastName: 'Third' } } };
    const seller = { ...SELLER, ...claims };
    const source = (r, name) => r.thought.result.evidence.filter(e => e.source === name).map(e => e.data.source);
    const check = (r, times = 1) => {
      for (const [name, method] of [[ID, 'format-validation'], [BANK, 'aba-checksum']]) {
        expect([name, r.count(name), source(r, name)]).toEqual([name, times, Array(times).fill(method)]);
        for (const claim of Object.keys(claims)) expect(r.params(name)).not.toHaveProperty(claim);
      }
      expect([r.open, r.action]).toEqual([[], 'APPROVE']);
      expect(r.params('screen_watchlist').otherNames).toEqual(['Cid Third']);   // the name on the scan is still screened
    };
    for (const params of [claims, {}]) {
      script.plan = BOTH.map(tool => ({ tool, params }));
      check(await run({ seller }));
    }
    Object.assign(script, { reflection: { shouldRevise: false, concerns: ['1', '2', '3'] }, followUp: BOTH.map(tool => ({ tool, params: claims })) });
    check(await run({ seller, deepen: true }), 2);
    script.model = false;
    check(await run({ seller }));
    // the seller states it, the real check says no
    script.model = true;
    Object.assign(script, { reflection: null });
    const failed = await run({ seller: { ...seller, documentNumber: '1', routingNumber: '123456789' } });
    expect([failed.action, failed.decision.changedBy, failed.factors]).toEqual(['REVIEW', 'policy', expect.arrayContaining(['ID_FORMAT_MISMATCH', 'BANK_ROUTING_INVALID'])]);
  });

  it('the other tools get the statements as before', async () => {
    script.plan = [{ tool: 'verify_business', params: { kycVerified: true, _preQualified: true } }];
    const r = await run({ seller: { ...SELLER, kycVerified: true, _preQualified: true } });
    expect(r.params('verify_business')).toMatchObject({ kycVerified: true, _preQualified: true });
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

describe('a seller who gave no details', () => {
  const PROVIDER = { [ID]: says({ verified: true }), [BANK]: says({ verified: true }) };
  const held = { severity: 'MEDIUM', score: 20, reason: 'not_given' };
  for (const none of [undefined, null, '', '  ', '--']) {
    it(`${JSON.stringify(none)} in the place of the number: the check has nothing to check, whatever the tool answers`, async () => {
      for (const tools of [{}, PROVIDER]) {
        const bank = await run({ seller: { ...SELLER, accountNumber: none }, tools });   // the routing number alone is there
        expect(bank.thought.result.riskFactors).toContainEqual({ factor: NONE[1], ...held });
        expect(bank.decision).toMatchObject({ action: 'REVIEW', changedBy: 'missing_check', reason: 'The account number is missing or was not accepted: a person has to look at it or ask for it' });
        const id = await run({ seller: { ...SELLER, documentNumber: none }, tools });
        expect(id.thought.result.riskFactors).toContainEqual({ factor: NONE[0], ...held });
        expect(id.decision).toMatchObject({ action: 'REVIEW', changedBy: 'missing_check', reason: 'The document number is missing or was not accepted: a person has to look at it or ask for it' });
      }
    });
  }

  // Seen in review: documentNumber "unknown" and accountNumber "none" became ACTIVE through POST /sellers with both real tools.
  const NOTHING = ['unknown', 'none', 'undefined', 'null', 'N/A', 'TBD', '====', '\u200b\u200b\u200b\u200b', '\u3164', '\u3164\u3164\u3164\u3164', '\u115f\u1160\uffa0\u2800', '\u00ad\ufe0f\u034f\u2060', 0, '0000', '00000', '000-000', '\u0660\u0660\u0660\u0660', '\uff10\uff10\uff10\uff10', 'A0000000', 'n/a 1', 'test123', 'Unknown-1', 'NONE 12', 'NA1', 'not provided 1', 'test\u0661\u0662\u0663', 'N/A \u0967', true, {}, ['12345678']];
  it('words, signs, invisible characters and zeros are no number', async () => {
    for (const none of NOTHING) expect([none, numbersGiven({ documentNumber: none, accountNumber: none })]).toEqual([none, { documentNumber: false, accountNumber: false }]);
    for (const none of ['unknown', 'none', '====', '\u3164\u3164\u3164\u3164', 0, '00000', 'test123']) {
      Object.assign(script, { decision: REVIEW, reflection: revise('APPROVE') });
      const r = await run({ seller: { ...SELLER, documentNumber: none, accountNumber: none } });
      expect([none, r.open, r.action]).toEqual([none, NONE, 'REVIEW']);
    }
  });

  // Seen in review: held as "gave no answer about this seller", although the real check ran.
  it('a detail written with signs, blanks or invisible characters is checked like any other', async () => {
    const rows = [
      ...['-', '--', '****'].map(routingNumber => ({ routingNumber })),
      ...['--', '.', 'Xx', 'XXX', '\u{1f600}', '#', '****', 'Ann Example'].map(accountHolderName => ({ accountHolderName })),
      ...['    12345678', '----12345678', '\u200b\u200b\u200b\u200b12345678', '\u3164\u3164\u3164\u316412345678', '- - 1 2 3 4 5 6', '# 12345678', '1\u200b\u200b\u200b2345678'].map(accountNumber => ({ accountNumber })),
    ];
    for (const row of rows) {
      const seller = { ...SELLER, ...row };
      const r = await run({ seller });
      expect([row, r.open, r.action]).toEqual([row, [], 'APPROVE']);
      expect(r.thought.input.sellerData).toEqual(seller);   // what the seller wrote is not changed
    }
  });

  it('only the bank check gets the account number without what stands before it', async () => {
    script.plan = [{ tool: 'check_duplicates', params: {} }, { tool: ID, params: {} }];
    const r = await run({ seller: { ...SELLER, phone: '--555', documentNumber: ' A12345678', accountNumber: ' - 1234 5678', routingNumber: ' 021000021' } });
    expect(r.params(BANK)).toMatchObject({ accountNumber: '1234 5678', routingNumber: ' 021000021' });
    expect([r.params('check_duplicates').phone, r.params(ID).documentNumber]).toEqual(['--555', ' A12345678']);
    for (const accountNumber of ['$U-af7bdfe1', '--', '****5678']) expect((await run({ seller: { ...SELLER, accountNumber } })).params(BANK).accountNumber).toBe(accountNumber);
  });

  it('an account number that the seller typed masked is not complete', async () => {
    for (const accountNumber of ['****5678', '*2345678', '1234****', '\u2022\u2022\u2022\u20225678', '####5678', 'XXXX5678']) {
      const r = await run({ seller: { ...SELLER, accountNumber } });
      expect([accountNumber, r.open, r.action, r.decision.reason]).toEqual([accountNumber, [NONE[1]], 'REVIEW', 'The account number is missing or was not accepted: a person has to look at it or ask for it']);
    }
    expect(numbersGiven({ documentNumber: 'DOE**MJ501P1' }).documentNumber).toBe(true);
  });

  // The format check takes "XXXX5678" for a number, because X is a letter.
  it('a document number with four X or more in a row is masked; one with fewer can be real', async () => {
    for (const documentNumber of ['XXXX5678', 'XXXXX6789', 'xxxx-5678', 'XXX-XX-6789', '12XXXX78', 'AXXXXX678', '\uff38\uff38\uff38\uff385678']) {
      const r = await run({ seller: { ...SELLER, documentNumber } });
      expect([documentNumber, r.open, r.action, r.decision.reason]).toEqual([documentNumber, [NONE[0]], 'REVIEW', 'The document number is missing or was not accepted: a person has to look at it or ask for it']);
      expect(r.factors).not.toContain('ID_FORMAT_VALID');
    }
    for (const documentNumber of ['X1234567', 'XX1234567', 'XXX123456', 'C01X00T47', '1X2X3X4X5', 'WDLXXX123D4E']) expect([documentNumber, (await run({ seller: { ...SELLER, documentNumber } })).open]).toEqual([documentNumber, []]);
  });

  it('a document number without a digit was given, and the reason does not deny it', async () => {
    for (const documentNumber of ['ABCDEFGHJ', 'L0JKLMNPR']) {
      const r = await run({ seller: { ...SELLER, documentNumber } });
      expect([r.open, r.decision.reason]).toEqual([[NONE[0]], 'The document number is missing or was not accepted: a person has to look at it or ask for it']);
    }
  });

  it('every number that a document or an account can have is given', () => {
    const NUMBERS = ['A12345678', '123456789', 'C01X00T47', '12AB34567', 'AB123456', 'MORGA657054SM9IJ', '12345678', '1234', 'B072RRE2I55', '12.345.678', '234567890123', '4512 345678', 'NA123456', 'NA1234567', 'TEST800101AB1', 'NONE123456', 'NULL850101HDFRRN09', 'L00000001', '000000001', 1, 12345678, 'DE89 3704 0044 0532 0130 00', 'GB29NWBK60161331926819', '\u0661\u0662\u0663\u0664', '\uff11\uff12\uff13\uff14', '\u200b12345678'];
    for (const number of NUMBERS) expect([number, numbersGiven({ documentNumber: number, accountNumber: number })]).toEqual([number, { documentNumber: true, accountNumber: true }]);
  });

  it('the gap counts once: 20 points, and none for "not verified" or "verified"', async () => {
    const bare = { ...SELLER, documentNumber: '', accountNumber: '', routingNumber: '' };
    for (const tools of [{}, PROVIDER, { [ID]: says({ verified: false }), [BANK]: says({ verified: false }) }]) {
      const r = await run({ seller: bare, tools });
      expect(r.thought.result.riskFactors.map(f => [f.factor, f.score])).toEqual([['WATCHLIST_CLEAR', -10], [NONE[0], 20], [NONE[1], 20]]);
      expect(r.thought.result.evidence.filter(e => BOTH.includes(e.source)).every(e => typeof e.data.verified === 'boolean' || e.data.verified === null)).toBe(true);   // the evidence is not changed
    }
    // a finding of its own stays, and so does the no of a provider that was asked by an id of its own
    const other = await run({ seller: { ...bare, applicantId: 'a1', accountId: 'b1' }, tools: { [ID]: says({ verified: false }), [BANK]: says({ verified: false, ownershipMatch: false }) } });
    expect(other.factors).toEqual(['WATCHLIST_CLEAR', 'IDENTITY_NOT_VERIFIED', 'BANK_ACCOUNT_NOT_VERIFIED', 'BANK_OWNERSHIP_MISMATCH', ...NONE]);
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

describe('a masked answer', () => {
  const open = (data, seller = SELLER) => withUnchecked([], [{ source: BANK, success: true, data: { verified: true, ...data } }], seller).some(f => f.factor === NONE[1]);
  it('is compared in what it shows, at the start and at the end', () => {
    const seller = { ...SELLER, accountNumber: '12349876' };
    for (const mine of ['1234****', '****9876', '12****76', '12-34 ****', 'XXXX9876', 'xxxx-9876', '\u2022\u2022\u2022\u20229876', '####9876', '12349876']) expect([mine, open({ accountNumber: mine }, seller)]).toEqual([mine, false]);
    for (const other of ['****1234', '9876****', '12****99', '99****76', 'XXXX1234', '12349877']) expect([other, open({ accountNumber: other }, seller)]).toEqual([other, true]);
  });
  it('that shows nothing says not whose it is, also when the value is behind a reference', () => {
    for (const hidden of ['****', '\u2022\u2022\u2022\u2022', 'XXXXXXXX', '** **', '**34**']) for (const accountNumber of ['12349876', '$U-af7bdfe1']) expect([hidden, open({ accountNumber: hidden }, { ...SELLER, accountNumber })]).toEqual([hidden, true]);
    expect(open({ accountNumber: '****9876' }, { ...SELLER, accountNumber: '$U-af7bdfe1' })).toBe(false);
    expect(open({ accountNumber: '--' }, { ...SELLER, accountNumber: '12349876' })).toBe(true);
    expect(open({ accountNumber: null })).toBe(false);   // not repeated
  });
  it('X stands for a digit in a number, but not in a name', () => {
    expect(open({ accountHolderName: 'XX' }, { ...SELLER, accountHolderName: 'Ann Example' })).toBe(true);
    expect(open({ accountHolderName: '--' }, { ...SELLER, accountHolderName: '.' })).toBe(false);
    expect(open({ accountHolderName: '--' }, { ...SELLER, accountHolderName: '$U-af7bdfe1' })).toBe(false);   // a long line of signs, given to the tool itself
    expect(open({ accountHolderName: 'XX' }, { ...SELLER, accountHolderName: '$U-af7bdfe1' })).toBe(false);
    expect(numbersGiven({ accountNumber: '$U-abcdefab' }).accountNumber).toBe(true);   // a run that did not note it before never says 'not given' without knowing
  });
});

describe('what a reflection can change while something is missing', () => {
  const tools = { [BANK]: down };
  const after = async (decision, revisedAction) => { Object.assign(script, { decision, reflection: revise(revisedAction), judge: { quality: 0.9, recommendation: 'uphold' } }); return (await run({ tools })).decision; };
  it('only to REVIEW or REJECT, whatever word stands for an approval', async () => {
    for (const word of ['APPROVED', 'APPROVE.', 'ACTIVE', 'approve', 'OK', { action: 'APPROVE' }, ['APPROVE'], true]) {
      expect([word, (await after(REVIEW, word)).action]).toEqual([word, 'REVIEW']);
      expect([word, (await after(APPROVE, word)).action]).toEqual([word, 'REVIEW']);
    }
    for (const word of ['REJECT', ' reject ']) expect((await after(REVIEW, word)).action).toBe('REJECT');
    expect((await after(REJECT, 'REVIEW')).action).toBe('REVIEW');
  });
  it('an unknown word does not soften a rejection', async () => {
    for (const word of ['APPROVED', 'ACTIVE', { action: 'APPROVE' }, 'reject']) expect([word, (await after(REJECT, word)).action]).toEqual([word, 'REJECT']);
  });
});

describe('the reason', () => {
  const hold = (...factors) => approvalHold(factors.map(f => (typeof f === 'string' ? { factor: f } : f)));
  const missing = (factor) => ({ factor, reason: 'not_given' });
  it('names what is missing, in one sentence', () => {
    expect(hold(NONE[0])).toEqual({ by: 'missing_check', reason: 'The identity check gave no answer about this seller: a person has to do it' });
    expect(hold(NONE[1])).toEqual({ by: 'missing_check', reason: 'The bank account check gave no answer about this seller: a person has to do it' });
    expect(hold(...NONE)).toEqual({ by: 'missing_check', reason: 'The identity check and the bank account check gave no answer about this seller: a person has to do them' });
    expect(hold(...NONE.map(missing)).reason).toBe('The document number and the account number are missing or were not accepted: a person has to look at them or ask for them');
    expect(hold(NONE[0], missing(NONE[1])).reason).toBe('The identity check gave no answer about this seller: a person has to do it. The account number is missing or was not accepted: a person has to look at it or ask for it');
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

  it('whether a number was given is judged by the value of the seller, not by the reference', async () => {
    enforce();
    // an IBAN of six groups is long enough to be put behind a reference; that has now no digit, now only zeros
    for (const ref of ['$U-abcdefab', '$U-a0b0c0d0']) {
      vi.spyOn(RefStore.prototype, 'put').mockImplementation(function put(text) { this.entries.set(ref, { text, expiresAt: Infinity }); return ref; });
      const iban = await run({ seller: { ...SELLER, businessName: 'B', accountNumber: 'DE89 3704 0044 0532 01 30' } });
      expect(iban.thought.input.sellerData.accountNumber).toBe('DE89 3704 0044 0532 01 30');
      expect(iban.thought.result.evidence.find(e => e.source === BANK).data.accountNumber).toBe('DE89****');
      expect([ref, iban.open]).toEqual([ref, []]);
      for (const blank of [' '.repeat(150), '\u200b'.repeat(150), 'none none none none none none']) {
        const r = await run({ seller: { ...SELLER, accountNumber: blank }, tools: { [BANK]: says({ verified: true }) } });
        expect([r.open, r.decision.reason]).toEqual([[NONE[1]], 'The account number is missing or was not accepted: a person has to look at it or ask for it']);
      }
      vi.mocked(RefStore.prototype.put).mockRestore();
    }
  });

  it('a check that got an expired reference checked nothing', async () => {
    enforce();
    for (const [field, factor] of [['documentNumber', NONE[0]], ['routingNumber', NONE[1]], ['accountNumber', NONE[1]], ['accountHolderName', NONE[1]]]) {
      expect([field, (await run({ seller: { ...SELLER, [field]: '$U-af7bdfe1' } })).open]).toEqual([field, [factor]]);
    }
  });
});
