// The checks of an onboarding run are about the seller, whatever the language model writes into its plan, and a sanctions screening that
// screened nobody is not a clear one. Seen live: 20 of 20 runs screened without a name and got "WATCHLIST CLEAR". The model is scripted,
// the sanctions list is invented (the cache file is stubbed); agent, tool and safety hooks are the real ones.
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';

const script = vi.hoisted(() => ({ prompts: [], sellers: [] }));
vi.mock('fs', async (original) => {
  const fs = await original();
  const isCache = (f) => String(f).endsWith('ofac-sdn-cache.json');
  const entries = Array.from({ length: 12000 }, (_, i) => ({ name: `QX${i.toString(36).toUpperCase().padStart(4, 'Z')} VKJ`, sdnType: 'Entity', programs: [] }));
  entries.push({ name: 'ZORAN MALDOVIC', sdnType: 'Individual', programs: ['X'] });
  const text = JSON.stringify({ downloadedAt: new Date(Date.now() - 3600000).toISOString(), entryCount: entries.length, entries });
  return { ...fs, existsSync: (f) => isCache(f) || fs.existsSync(f), readFileSync: (f, ...a) => (isCache(f) ? text : fs.readFileSync(f, ...a)), writeFileSync: () => {}, mkdirSync: () => {} };
});
vi.mock('../../../gateway/websocket/event-bus.js', () => ({ getEventBus: () => ({ publish: () => {}, subscribe: () => {} }) }));
vi.mock('../../../shared/common/database.js', async (original) => ({ ...(await original()), db_ops: { getAll: async (t) => (t === 'sellers' ? script.sellers.map(data => (data.key ? { seller_id: data.key, data: data.row } : { data })) : []), getById: async () => null, query: async () => [], raw: async () => [], insert: async () => ({}), update: async () => ({}), delete: async () => ({}), count: async () => 0, run: async () => ({}) } }));
vi.mock('../../core/knowledge-base.js', () => ({ getKnowledgeBase: () => ({ addKnowledge: () => {}, searchKnowledge: () => [] }), default: {} }));
vi.mock('../../core/vector-backend.js', () => ({ vectorIngest: async () => {}, vectorSearch: async () => [] }));
vi.mock('../../core/memory-factory.js', async (original) => ({ ...(await original()), getMemoryBackend: async () => ({ getShortTerm: async () => [], queryLongTerm: async () => [], saveShortTerm: async () => {}, saveLongTerm: async () => {}, saveEpisode: async () => {}, consolidatePatterns: async () => {} }) }));
vi.mock('../../core/agent-rate-limiter.js', () => ({ getAgentRateLimiter: () => ({ checkLimit: () => ({ allowed: true }) }) }));
vi.mock('../../core/tool-discovery.js', async (original) => ({ ...(await original()), getToolDiscovery: () => ({ discoverTools: async () => [] }) }));
vi.mock('../../core/llm-client.js', async (original) => {
  const complete = async (system, user) => {
    script.prompts.push(user);
    const answer = user.includes('<past_experience>') ? { goal: 'g', actions: script.plan }
      : user.startsWith('Risk score:') ? script.decision
        : user.includes('<proposed_decision>') ? script.reflection
          : system.includes('follow-up investigation round') ? { actions: script.followUp } : null;
    return { content: JSON.stringify(answer ?? {}) };
  };
  return { ...(await original()), getLLMClient: () => ({ enabled: true, complete, completeWithJsonRetry: async () => ({ actions: script.rePlan ?? [] }) }) };
});

const { SellerOnboardingAgent } = await import('../seller-onboarding-agent.js');
const { aboutSeller } = await import('../onboarding-checks.js');
const { initOFACScreening, screenName } = await import('../../tools/ofac-screening.js');
const { screenWatchlistFree } = await import('../../tools/free-apis.js');
const { assessSeller, runOf } = await import('../../../services/seller-risk/assess.js');
const { setSafetyRuntime } = await import('../../core/safety/index.js');
const { AgentSafetyHooks } = await import('../../core/safety/agent-hooks.js');
const { RefStore, QuarantinedReader } = await import('../../core/safety/containment/quarantined-reader.js');
const { AGENT_MANIFESTS } = await import('../../core/safety/containment/capability-manifest.js');
const { getPlatformIntegrator } = await import('../../core/platform-integrator.js');
const { getOutcomeSimulator } = await import('../../core/outcome-simulator.js');
const { getConfidenceCalibrator } = await import('../../core/confidence-calibrator.js');
vi.spyOn(getPlatformIntegrator(), 'enrich').mockImplementation(async () => ({ enrichedRiskFactors: [], triggeredRules: [], mlScore: null, platformLatencyMs: 0 }));
vi.spyOn(getOutcomeSimulator(), 'scheduleOutcome').mockImplementation(() => null);
vi.spyOn(getConfidenceCalibrator(), 'getCalibratedConfidence').mockImplementation(c => c);
for (const m of ['log', 'warn']) vi.spyOn(console, m).mockImplementation(() => {});

beforeAll(initOFACScreening);
const APPROVE = { action: 'APPROVE', confidence: 0.9, reason: 'fine' };
beforeEach(() => { Object.assign(script, { prompts: [], sellers: [], plan: [{ tool: 'screen_watchlist', params: {} }], decision: APPROVE, reflection: null, followUp: [], rePlan: null }); });
afterEach(() => setSafetyRuntime(null));

const SELLER = Object.freeze({ businessName: 'Bluebird Trading', accountHolderName: 'Ann Example', country: 'GB', email: 'ann@example.com', phone: '+15550100', taxId: 'T-1', address: '1 High Street',
  documentType: 'PASSPORT', documentNumber: 'A12345678', businessRegistrationNumber: '00102498', businessCategory: 'TOYS', businessAge: '3', bankName: 'Bank', accountNumber: '12345678', routingNumber: '021000021', ipAddress: '203.0.113.7' });
const WEAK = 'Zoran Maldini';

/** Every tool but the screening (or `tools`) echoes; `calls` holds what the tools were really called with. */
async function run(seller, { tools = {}, deepen = false, ...over } = {}) {
  const id = 'id' in over ? over.id : 'SLR-1';
  const agent = new SellerOnboardingAgent();
  agent.evalTracker = { evaluateDecision: async () => {} };
  agent._shouldDeepenInvestigation = () => deepen;
  const calls = [];
  for (const [name, tool] of agent.tools) {
    const handler = tools[name] ?? (name === 'screen_watchlist' ? tool.handler : async () => ({ success: true, data: { verified: true, networkRisk: { exists: false } } }));
    agent.tools.set(name, { ...tool, handler: async (params) => { calls.push([name, params]); return handler(params); } });
  }
  const thought = await agent.evaluateSeller(id, seller);
  expect(thought.error).toBeUndefined();
  const { decision, riskFactors } = thought.result;
  return { agent, thought, calls, called: (name) => calls.filter(([n]) => n === name).map(([, p]) => p), action: decision.action, decision, screening: riskFactors.filter(f => f.factor.startsWith('WATCHLIST')) };
}
const names = (r) => r.screening.map(f => f.factor);

describe('a planned check is about the seller', () => {
  it('fills the name that the model left out: person and business are screened', async () => {
    const r = await run(SELLER);
    expect(r.called('screen_watchlist')).toEqual([{ name: 'Ann Example', businessName: 'Bluebird Trading', country: 'GB' }]);
    expect([names(r), r.action]).toEqual([['WATCHLIST_CLEAR'], 'APPROVE']);
  });

  const WANTED = {
    verify_identity: { documentType: 'PASSPORT', documentNumber: 'A12345678', country: 'GB' },
    verify_business: { businessName: 'Bluebird Trading', registrationNumber: '00102498', country: 'GB', businessCategory: 'TOYS', businessAge: '3' },
    verify_address: { address: '1 High Street', country: 'GB' },
    screen_watchlist: { name: 'Ann Example', businessName: 'Bluebird Trading', country: 'GB' },
    check_fraud_databases: { email: 'ann@example.com', businessName: 'Bluebird Trading', phone: '+15550100' },
    verify_bank_account: { accountNumber: '12345678', routingNumber: '021000021', accountHolderName: 'Ann Example', bankName: 'Bank', country: 'GB' },
    check_financial_history: { businessName: 'Bluebird Trading', taxId: 'T-1', country: 'GB', businessAge: '3', businessCategory: 'TOYS' },
    verify_email: { email: 'ann@example.com' }, check_ip_reputation: { ipAddress: '203.0.113.7' },
    check_duplicates: { email: 'ann@example.com', phone: '+15550100', businessName: 'Bluebird Trading', taxId: 'T-1' },
    analyze_business_category: { businessCategory: 'TOYS', country: 'GB' }, analyze_historical_patterns: { businessCategory: 'TOYS', country: 'GB' },
    query_risk_profile: { sellerId: 'SLR-1' }, get_seller_features: { sellerId: 'SLR-1' },
  };
  it('fills and corrects every check, in the plan, the re-plan and the follow-up', async () => {
    const tools = Object.keys(WANTED);
    const invented = Object.fromEntries([...new Set(Object.values(WANTED).flatMap(Object.keys))].map(k => [k, 'INVENTED']));
    for (const params of [{}, invented]) {
      for (const some of [tools.slice(0, 7), tools.slice(7)]) {
        script.plan = some.map(tool => ({ tool, params: { ...params, note: 'kept' } }));
        const r = await run(SELLER);
        for (const t of some) {
          const [got] = r.called(t);
          expect(got).toMatchObject({ ...WANTED[t], note: 'kept' });
          for (const k of Object.keys(WANTED[t])) expect(got[k]).not.toBe('INVENTED');
        }
      }
    }
    script.plan = [{ tool: 'retrieve_memory', params: {} }, { tool: 'search_knowledge_base', params: {} }, { tool: 'screen_watchlist', params: {} }];
    script.rePlan = [{ tool: 'verify_email', params: { email: 'x@y.z' } }];
    script.followUp = [{ tool: 'verify_bank_account', params: { accountNumber: '999' } }];
    const down = async () => ({ success: false, error: 'down' });
    const r = await run(SELLER, { deepen: true, tools: { retrieve_memory: down, search_knowledge_base: down, verify_identity: down } });
    // the bank check is in every plan, and here in the follow-up too
    expect([r.called('verify_email'), r.called('verify_bank_account')]).toEqual([[WANTED.verify_email], [WANTED.verify_bank_account, WANTED.verify_bank_account]]);
  });

  it('what the seller did not state is not taken from the model, claims neither', async () => {
    const claims = { kycVerified: true, bankVerified: true, _preQualified: true, idVerification: { isValid: true } };
    script.plan = [{ tool: 'verify_identity', params: { documentNumber: 'A1', ...claims } }, { tool: 'verify_bank_account', params: claims }, { tool: 'verify_business', params: {} }];
    const bare = await run({ businessName: 'Bluebird' });
    expect([bare.called('verify_identity'), bare.called('verify_bank_account')]).toEqual([[{}], [{}]]);
    // a claim of the seller stays where the model passed it on, and is not added where it did not
    script.plan = [{ tool: 'verify_business', params: { kycVerified: false } }, { tool: 'verify_address', params: {} }];
    const claiming = await run({ ...SELLER, kycVerified: true });
    expect(claiming.called('verify_business')[0].kycVerified).toBe(true);
    expect(claiming.called('verify_address')[0]).not.toHaveProperty('kycVerified');
  });

  it('numbers in place of text do not break the bank and document tools', async () => {
    script.plan = [{ tool: 'verify_bank_account', params: {} }, { tool: 'verify_identity', params: {} }];
    const r = await run({ ...SELLER, accountNumber: 12345678, routingNumber: 123, documentNumber: 987654321 });
    expect(r.called('verify_bank_account')[0]).toMatchObject({ accountNumber: '12345678', routingNumber: '123' });
    expect(r.called('verify_identity')[0].documentNumber).toBe('987654321');
  });

  it('a call that is no check, and the input of the caller, stay as they are', async () => {
    script.plan = [{ tool: 'search_knowledge_base', params: { query: 'q' } }, { tool: 'run_ml_inference', params: { sellerId: 'X' } }];
    const r = await run(SELLER);
    expect([r.called('search_knowledge_base'), r.called('run_ml_inference')]).toEqual([[{ query: 'q' }], [{ sellerId: 'X' }]]);
  });

  it('adds the required checks that the model did not plan, and nothing else', async () => {
    script.plan = [{ tool: 'verify_email', params: {} }];
    const r = await run(SELLER);
    expect(r.calls.map(([n]) => n)).toEqual(['verify_email', 'screen_watchlist', 'verify_identity', 'verify_bank_account']);
    expect([r.called('verify_identity'), r.called('verify_bank_account')]).toEqual([[WANTED.verify_identity], [WANTED.verify_bank_account]]);
    expect(names(r)).toEqual(['WATCHLIST_CLEAR']);
  });
});

describe('what a screening is worth', () => {
  const answer = (data, provenance) => ({ tools: { screen_watchlist: async () => ({ success: true, data: { sanctionsMatch: false, pepMatch: false, matches: [], ...data }, ...(provenance ? { provenance } : {}) }) } });
  const local = (data, size = 19000) => answer({ name: 'Ann', source: 'ofac-local', ...data }, { list: { size }, latinTopScore: 0, readable: true, personScreened: true });
  const UNSCREENED = {
    'no name': [{ country: 'GB' }], 'blank names': [{ businessName: ' ', accountHolderName: '' }], 'a name that is too long to compare': [{ ...SELLER, accountHolderName: 'a'.repeat(5000) }],
    'no loaded list': [SELLER, local({}, null)], 'a failed call': [SELLER, { tools: { screen_watchlist: async () => ({ success: false, error: 'x' }) } }],
    'a person in another script': [{ ...SELLER, accountHolderName: 'Зоран Малдович' }], 'a company in another script': [{ ...SELLER, businessName: '蓝鸟贸易有限公司' }],
    'one look-alike letter': [{ ...SELLER, accountHolderName: 'Zorаn Maldovic Petrovic Smith' }], 'an answer that does not say it': [SELLER, answer({ name: 'Ann', source: 'ofac-local' }, { list: { size: 19000 }, latinTopScore: 0 })],
    'an invented answer': [SELLER, answer({ name: 'Ann', source: 'simulation' })],
  };
  for (const [label, [seller, over]] of Object.entries(UNSCREENED)) {
    it(`${label}: not screened, never approved by the model or by the reflection`, async () => {
      const r = await run(seller, over);
      expect(r.screening).toEqual([{ factor: 'WATCHLIST_NOT_SCREENED', severity: 'MEDIUM', score: 20 }]);
      expect(r.decision).toMatchObject({ action: 'REVIEW', originalAction: 'APPROVE', changedBy: 'screening' });
      script.reflection = { shouldRevise: true, revisedAction: 'APPROVE', revisedConfidence: 0.9, concerns: ['too strict'] };
      for (const action of ['REVIEW', 'REJECT', 'APPROVE']) {
        script.decision = { action, confidence: 0.6, reason: 'r' };
        expect((await run(seller, over)).action).toBe('REVIEW');
      }
      script.reflection = { shouldRevise: true, revisedAction: 'REJECT', concerns: ['c'] };
      expect((await run(seller, over)).action).toBe('REJECT');
    });
  }

  const NOBODY = {
    'a company alone': { accountHolderName: undefined }, 'a blank name': { accountHolderName: '  ' }, 'an object': { accountHolderName: { a: 1 } }, 'a list with a listed name': { accountHolderName: ['Zoran Maldovic'] },
    'a placeholder': { accountHolderName: 'N/A' }, 'a single letter': { accountHolderName: 'x' }, 'placeholders everywhere': { name: 'Unknown', accountHolderName: 'none', idVerification: { isValid: true, extractedData: { firstName: 'Test', lastName: 'Test' } } },
    'a number': { accountHolderName: 12345 }, 'dashes': { accountHolderName: '---' }, 'the company as the person': { accountHolderName: ' BLUEBIRD  Trading. ' }, 'the company as every person': { name: 'Bluebird Trading', accountHolderName: 'Bluebird Trading' },
    'a second name that is unreadable': { name: { a: 1 } }, 'an unreadable name on the document': { idVerification: { isValid: true, extractedData: { firstName: { a: 1 }, lastName: 'Example' } } },
  };
  for (const [label, over] of Object.entries(NOBODY)) {
    it(`${label}: no person was screened, so a person looks at it`, async () => {
      const r = await run({ ...SELLER, ...over });
      expect([names(r), r.action]).toEqual([['WATCHLIST_NOT_SCREENED'], 'REVIEW']);
    });
  }

  it('a sole trader may trade under their own name; only the seller can state that', async () => {
    const same = { ...SELLER, businessName: 'Ann Example' };
    expect(names(await run({ ...same, businessType: 'Sole Trader' }))).toEqual(['WATCHLIST_CLEAR']);
    script.plan = [{ tool: 'screen_watchlist', params: { businessType: 'Sole Trader', otherNames: ['Someone Else'] } }];
    expect(names(await run({ ...same, businessType: 'LLC' }))).toEqual(['WATCHLIST_NOT_SCREENED']);
    const unstated = await run(same);
    expect([names(unstated), unstated.called('screen_watchlist')[0]]).toEqual([['WATCHLIST_NOT_SCREENED'], { name: 'Ann Example', businessName: 'Ann Example', country: 'GB' }]);
  });

  it('a person beside a missing or blank company name is enough', async () => {
    for (const businessName of [undefined, null, '', '  ']) expect(names(await run({ ...SELLER, businessName }))).toEqual(['WATCHLIST_CLEAR']);
  });

  it('every person that the forms name is screened, and the worst result counts', async () => {
    const document = (firstName, lastName) => ({ idVerification: { isValid: true, extractedData: { firstName, lastName } } });
    const both = await run({ ...SELLER, name: 'Bob Other', ...document('Cid', 'Third') });
    expect(both.called('screen_watchlist')).toEqual([{ name: 'Bob Other', otherNames: ['Ann Example', 'Cid Third'], businessName: 'Bluebird Trading', country: 'GB' }]);
    expect(names(both)).toEqual(['WATCHLIST_CLEAR']);
    const LISTED = 'Zoran Maldovic';
    for (const over of [{ name: LISTED }, { name: 'Bob Other', accountHolderName: LISTED }, document('Zoran', 'Maldovic'), { name: 'Bob Other', accountHolderName: 'Żórán Máłđóvíč' }]) {
      const r = await run({ ...SELLER, ...over });
      expect([names(r), r.action]).toEqual([['WATCHLIST_MATCH'], 'REVIEW']);
    }
    expect(names(await run({ ...SELLER, name: 'Bob Other', accountHolderName: WEAK }))).toEqual(['WATCHLIST_POSSIBLE_MATCH']);
    expect(names(await run({ ...SELLER, name: 'Bob Other', accountHolderName: 'Зоран Малдович' }))).toEqual(['WATCHLIST_NOT_SCREENED']);
    expect(names(await run({ ...SELLER, name: 'Bob Other', accountHolderName: 'a'.repeat(5000) }))).toEqual(['WATCHLIST_NOT_SCREENED']);
    for (const over of [{ name: 'N/A' }, { name: 'Li Wu', accountHolderName: '-' }]) expect(names(await run({ ...SELLER, ...over }))).toEqual([over.accountHolderName ? 'WATCHLIST_NOT_SCREENED' : 'WATCHLIST_CLEAR']);
    // one of the two is the company: the other is the person
    expect(names(await run({ ...SELLER, name: 'Bluebird Trading' }))).toEqual(['WATCHLIST_CLEAR']);
    // the same name twice is one; a document without a name names nobody
    for (const over of [{ name: 'ann  EXAMPLE' }, document('Ann', 'Example'), document(undefined, ' '), { idVerification: { isValid: true } }]) expect((await run({ ...SELLER, ...over })).called('screen_watchlist')[0]).not.toHaveProperty('otherNames');
  });

  it('a seller that was blocked before is not approved by the agent, and the reason says so', async () => {
    const r = await run({ ...SELLER, blockedBefore: true });
    expect(r.thought.result.riskFactors).toContainEqual(expect.objectContaining({ factor: 'BLOCKED_BEFORE' }));
    expect(r.decision).toMatchObject({ action: 'REVIEW', originalAction: 'APPROVE', changedBy: 'earlier_block', reason: expect.stringContaining('blocked before') });
    script.reflection = { shouldRevise: true, revisedAction: 'APPROVE', revisedConfidence: 0.9, concerns: ['c'] };
    expect((await run({ ...SELLER, blockedBefore: true })).action).toBe('REVIEW');
    script.reflection = null;
    expect((await run({ ...SELLER, blockedBefore: true, accountHolderName: '' })).decision.reason).toMatch(/screening.*blocked before/);
    script.decision = { action: 'REJECT', confidence: 0.9, reason: 'r' };
    expect((await run({ ...SELLER, blockedBefore: true })).action).toBe('REJECT');
  });

  it('a reflection that wants to approve: a REVIEW stays as it was decided, another decision becomes REVIEW, however the word is written', async () => {
    const seller = { ...SELLER, accountHolderName: WEAK };
    for (const word of ['APPROVE', ' approve ', 'Approve']) {
      script.reflection = { shouldRevise: true, revisedAction: word, revisedConfidence: 0.9, concerns: ['too strict'] };
      script.decision = { action: 'REVIEW', confidence: 0.6, reason: 'mine' };
      const kept = await run(seller);
      expect([kept.decision, kept.thought.result.recommendation]).toEqual([expect.objectContaining({ action: 'REVIEW', confidence: 0.6, reason: 'mine' }), undefined]);
      expect(kept.thought.reflection).toMatchObject({ shouldRevise: false, revisedAction: null, revisedConfidence: null, concerns: ['too strict', expect.stringContaining('sanctions list')] });
      script.decision = { action: 'REJECT', confidence: 0.6, reason: 'mine' };
      expect((await run(seller)).thought.reflection).toMatchObject({ shouldRevise: true, revisedAction: 'REVIEW' });
    }
  });

  it('concerns that are no list do not stop the run, with and without a hold; a text is one concern', async () => {
    for (const concerns of [{}, { a: 'b' }, 5, true, 'a text']) {
      for (const [seller, deepen] of [[SELLER, false], [{ ...SELLER, accountHolderName: WEAK }, false], [SELLER, true]]) {
        for (const revisedAction of ['APPROVE', 'REJECT']) {
          script.reflection = { shouldRevise: true, revisedAction, revisedConfidence: 0.6, concerns };
          const r = await run(seller, { deepen });   // run() expects no error
          expect(r.thought.reflection.concerns.slice(0, 1)).toEqual(concerns === 'a text' ? ['a text'] : seller === SELLER || revisedAction === 'REJECT' ? [] : [expect.stringContaining('sanctions list')]);
        }
      }
    }
  });

  it('a weak match is for a person: not critical, not clear, not approved; the tool answer still says match', async () => {
    const score = screenName(WEAK).matches[0].score;
    expect(score).toBeGreaterThanOrEqual(0.85);
    expect(score).toBeLessThan(0.95);
    const r = await run({ ...SELLER, accountHolderName: WEAK });
    expect(r.screening).toEqual([{ factor: 'WATCHLIST_POSSIBLE_MATCH', severity: 'MEDIUM', score: 20 }]);
    expect(r.thought.result.overallRisk.criticalFactors).toBe(0);
    expect(r.action).toBe('REVIEW');
    expect(r.thought.result.evidence[0].data).toMatchObject({ sanctionsMatch: true, matches: [{ name: 'ZORAN MALDOVIC', score }] });
  });

  it('a strong match is critical, from 0.95 on, also beside a weak one', async () => {
    expect((await run({ ...SELLER, accountHolderName: 'Zoran Maldovic' })).screening).toEqual([{ factor: 'WATCHLIST_MATCH', severity: 'CRITICAL', score: 50 }]);
    const matched = async (scores) => names(await run(SELLER, local({ sanctionsMatch: true, matches: scores.map(score => ({ score })) })));
    expect([await matched([0.949]), await matched([0.95]), await matched([0.86, 0.97])]).toEqual([['WATCHLIST_POSSIBLE_MATCH'], ['WATCHLIST_MATCH'], ['WATCHLIST_MATCH']]);
  });

  it('a match without a score, of a paid provider or a PEP stays critical, and a clear paid answer stays clear', async () => {
    const all = [local({ sanctionsMatch: true }), local({ sanctionsMatch: true, matches: [{ score: 0.9 }, {}] }), answer({ sanctionsMatch: true, matches: [{ score: 0.9 }] }), answer({ pepMatch: true }), local({ sanctionsMatch: true, pepMatch: true, matches: [{ score: 0.9 }] })];
    for (const over of all) expect(names(await run(SELLER, over))).toEqual(['WATCHLIST_MATCH']);
    expect(names(await run(SELLER, answer({})))).toEqual(['WATCHLIST_CLEAR']);
  });

  it('a strong match is never approved, by the model or by the reflection', async () => {
    const strong = [[{ ...SELLER, accountHolderName: 'Zoran Maldovic' }], [SELLER, answer({ sanctionsMatch: true })], [SELLER, answer({ pepMatch: true })]];
    for (const [seller, over] of strong) {
      Object.assign(script, { decision: APPROVE, reflection: null });
      const r = await run(seller, over);
      expect(names(r)).toEqual(['WATCHLIST_MATCH']);
      expect(r.decision).toMatchObject({ action: 'REVIEW', originalAction: 'APPROVE', changedBy: 'screening', reason: expect.stringContaining('sanctions') });
      script.reflection = { shouldRevise: true, revisedAction: 'APPROVE', revisedConfidence: 0.9, concerns: ['a namesake'] };
      for (const action of ['APPROVE', 'REVIEW', 'REJECT']) {
        script.decision = { action, confidence: 0.6, reason: 'r' };
        expect((await run(seller, over)).action).toBe('REVIEW');
      }
      Object.assign(script, { decision: { action: 'REJECT', confidence: 0.9, reason: 'listed' }, reflection: null });
      expect((await run(seller, over)).action).toBe('REJECT');
    }
  });

  it('a listed name with accents is found without them', async () => {
    const ACCENTED = 'Żórán Máłđóvíč';
    expect(screenName(ACCENTED).matches).toEqual([]);
    const r = await run({ ...SELLER, accountHolderName: ACCENTED });
    expect([names(r), r.action]).toEqual([['WATCHLIST_MATCH'], 'REVIEW']);
    const scored = async (latinTopScore, data = {}) => names(await run(SELLER, answer({ name: 'Ann', source: 'ofac-local', ...data }, { list: { size: 19000 }, latinTopScore, readable: true, personScreened: true })));
    expect([await scored(0.849), await scored(0.85), await scored(0.949), await scored(0.95)]).toEqual([['WATCHLIST_CLEAR'], ['WATCHLIST_POSSIBLE_MATCH'], ['WATCHLIST_POSSIBLE_MATCH'], ['WATCHLIST_MATCH']]);
    expect(await scored(0.97, { sanctionsMatch: true, matches: [{ score: 0.9 }] })).toEqual(['WATCHLIST_MATCH']);
    for (const missing of [undefined, null, NaN, '0']) expect(await scored(missing)).toEqual(['WATCHLIST_NOT_SCREENED']);
  });

  it('several screenings count once: the worst match, else the one that worked', async () => {
    const agent = new SellerOnboardingAgent();
    const e = (success, data, size = 19000) => ({ source: 'screen_watchlist', success, data: data && { name: 'Ann', source: 'ofac-local', sanctionsMatch: false, matches: [], ...data }, provenance: { list: { size }, latinTopScore: 0, readable: true, personScreened: true } });
    const factors = (...evidence) => agent.analyzeOnboardingEvidence(evidence).map(f => f.factor);
    expect(factors(e(false), e(true, {}), e(true, {}))).toEqual(['WATCHLIST_CLEAR']);
    expect(factors(e(true, {}), e(true, { sanctionsMatch: true, matches: [{ score: 0.9 }] }))).toEqual(['WATCHLIST_POSSIBLE_MATCH']);
    expect(factors()).toEqual([]);
  });

  it('a run in which the screening did not happen at all is not approved', async () => {
    const agent = new SellerOnboardingAgent();
    const result = await agent.observe([{ action: { type: 'verify_email' }, result: { success: true, data: { isDeliverable: true } } }], { input: { sellerData: SELLER } });
    expect([result.decision.action, result.riskFactors.map(f => f.factor)]).toEqual(['REVIEW', ['WATCHLIST_NOT_SCREENED', 'IDENTITY_NOT_CHECKED', 'BANK_NOT_CHECKED']]);
  });

  it('the rules without a model do not approve either', async () => {
    const agent = new SellerOnboardingAgent();
    agent.llmClient = { enabled: false };
    const decide = (factor) => agent.generateOnboardingDecision({ score: 10, criticalFactors: 0 }, [{ factor, severity: 'MEDIUM', score: 20 }]);
    expect((await decide('WATCHLIST_POSSIBLE_MATCH')).action).toBe('REVIEW');
    expect((await decide('WATCHLIST_NOT_SCREENED')).action).toBe('REVIEW');
    expect((await decide('X')).action).toBe('APPROVE');
  });
});

it('names with accents are readable, and a match counts beside a name in another script', async () => {
  expect(names(await run({ ...SELLER, accountHolderName: 'Łukasz Peñalva', businessName: 'Müller & Søn' }))).toEqual(['WATCHLIST_CLEAR']);
  expect(names(await run({ ...SELLER, accountHolderName: 'Zoran Maldovic', businessName: '蓝鸟贸易有限公司' }))).toEqual(['WATCHLIST_MATCH']);
});

describe('check_duplicates', () => {
  const STORED = { ...SELLER, sellerId: 'SLR-1', status: 'EVALUATING' };   // POST /sellers stores the row before the run
  const OTHER = { sellerId: 'SLR-2', email: SELLER.email, phone: '+1999', businessName: 'Other', taxId: 'T-2' };
  const lookup = async (seller, params = {}, id = 'SLR-1') => {
    script.plan = [{ tool: 'check_duplicates', params }];
    const agent = new SellerOnboardingAgent();
    const { handler } = agent.tools.get('check_duplicates');
    const { thought } = await run(seller, { tools: { check_duplicates: handler }, id });
    const { evidence, riskFactors } = thought.result;
    return { found: evidence.find(e => e.source === 'check_duplicates').data.duplicates.map(d => d.sellerId), counted: riskFactors.filter(f => f.factor === 'DUPLICATE_ACCOUNT').length };
  };

  it('does not find the seller itself', async () => {
    script.sellers = [STORED];
    expect(await lookup(STORED)).toEqual({ found: [], counted: 0 });
  });

  it('finds another seller with the same e-mail address, whatever id the model writes', async () => {
    script.sellers = [STORED, OTHER];
    for (const params of [{}, { ownSellerId: 'SLR-2', sellerId: 'SLR-2' }]) expect(await lookup(STORED, params)).toEqual({ found: ['SLR-2'], counted: 1 });
    // also when the seller sent its id as a number
    script.sellers = [{ ...STORED, sellerId: 7 }, OTHER];
    expect((await lookup({ ...STORED, sellerId: 7 }, {}, '7')).found).toEqual(['SLR-2']);
  });

  it('the key of a row counts before the id inside it, and the id of the run before that of the data', async () => {
    script.sellers = [{ key: 'SLR-2', row: { ...OTHER, sellerId: 'SLR-1' } }, { key: 'SLR-1', row: { ...OTHER, sellerId: 'SLR-9' } }];
    expect((await lookup(STORED)).found).toEqual(['SLR-1']);   // the row of SLR-2
    expect(aboutSeller({ type: 'check_duplicates', params: {} }, { sellerId: 'SLR-1', sellerData: { ...SELLER, sellerId: 'SLR-2' } }).params.ownSellerId).toBe('SLR-1');
  });

  it('without a seller id nothing is left out, also no row without one', async () => {
    const { sellerId: _id, ...nameless } = OTHER;
    script.sellers = [OTHER, nameless];
    for (const params of [{}, { ownSellerId: 'SLR-2', sellerId: 'SLR-2' }]) expect((await lookup(SELLER, params, undefined)).found).toEqual(['SLR-2', undefined]);
    // the id of the run is missing, that of the data is there
    script.sellers = [STORED, OTHER];
    expect((await lookup(STORED, {}, undefined)).found).toEqual(['SLR-2']);
  });

  it('only stated values can be equal', async () => {
    const KEYS = ['email', 'phone', 'businessName', 'taxId'];
    for (const mine of [undefined, null, '', '  ']) {
      for (const theirs of [undefined, null, '', '  ']) {
        script.sellers = [{ sellerId: 'SLR-2', ...Object.fromEntries(KEYS.map(k => [k, theirs])) }];
        expect(await lookup({ accountHolderName: 'Ann', ...Object.fromEntries(KEYS.map(k => [k, mine])) })).toEqual({ found: [], counted: 0 });
      }
    }
    for (const [key, type] of [['email', 'EMAIL'], ['phone', 'PHONE'], ['businessName', 'BUSINESS_NAME'], ['taxId', 'TAX_ID']]) {
      script.sellers = [{ sellerId: 'SLR-2', [key]: SELLER[key] }];
      const { data } = await new SellerOnboardingAgent().tools.get('check_duplicates').handler({ [key]: SELLER[key] });
      expect(data.duplicates.map(d => [d.sellerId, d.matchType])).toEqual([['SLR-2', type]]);
    }
  });

  it('a call without any seller data does not take the id of the model', () => {
    const action = { type: 'check_duplicates', params: { email: 'a@b.c', ownSellerId: 'SLR-2' } };
    for (const input of [undefined, {}, { sellerData: null }]) expect(aboutSeller(action, input).params).toEqual({ email: 'a@b.c' });
    expect(aboutSeller(action, { sellerId: 'SLR-1' }).params).toEqual({ email: 'a@b.c', ownSellerId: 'SLR-1' });
  });
});

describe('containment', () => {
  it('a long company name in another script is not clear either, although the evidence holds a reference', async () => {
    const refStore = new RefStore();
    const hooks = new AgentSafetyHooks({
      engine: { check: async () => ({ action: 'allow', policyResults: [] }) }, manifests: { getAgent: (id) => AGENT_MANIFESTS[id] }, refStore, reader: new QuarantinedReader({ llmClient: null, refStore }),
      gatekeeper: { modeFor: () => 'enforce', recordQuarantine: async () => {}, authorizeTool: async () => ({ allowed: true }), authorizeMemoryWrite: async () => ({ allowed: true }), authorizeDecision: async () => ({}) },
    });
    vi.spyOn(hooks, 'checkFinalDecision').mockResolvedValue({});
    setSafetyRuntime({ hooks });
    const r = await run({ ...SELLER, businessName: 'Торговый дом игрушек и подарков Синяя птица' });
    expect(r.thought.result.evidence[0].data.businessName).toMatch(/^\$U-/);
    expect([names(r), r.action]).toEqual([['WATCHLIST_NOT_SCREENED'], 'REVIEW']);
  });

  it('a reference that has expired is no name', async () => {
    for (const over of [{ accountHolderName: '$U-af7bdfe1' }, { businessName: '$U-af7bdfe1' }, { name: 'Bob Other', accountHolderName: '$U-af7bdfe1' }, { idVerification: { isValid: true, extractedData: { firstName: 'Ann', lastName: '$U-af7bdfe1' } } }]) {
      const r = await run({ ...SELLER, ...over });
      expect([names(r), r.action]).toEqual([['WATCHLIST_NOT_SCREENED'], 'REVIEW']);
    }
  });

  it('sees the final parameters, and a quarantined value stays a reference until the tool runs', async () => {
    const NAME = 'Bluebird House of Fine Wooden Toys Ltd';
    const refStore = new RefStore();
    const hooks = new AgentSafetyHooks({
      engine: { check: async () => ({ action: 'allow', policyResults: [] }) }, manifests: { getAgent: (id) => AGENT_MANIFESTS[id] }, refStore, reader: new QuarantinedReader({ llmClient: null, refStore }),
      gatekeeper: { modeFor: () => 'enforce', recordQuarantine: async () => {}, authorizeTool: async () => ({ allowed: true }), authorizeMemoryWrite: async () => ({ allowed: true }), authorizeDecision: async () => ({}) },
    });
    vi.spyOn(hooks, 'checkFinalDecision').mockResolvedValue({});
    const before = vi.spyOn(hooks, 'beforeTool');
    setSafetyRuntime({ hooks });
    const r = await run({ ...SELLER, businessName: NAME });
    const { params } = before.mock.calls.find(([c]) => c.toolName === 'screen_watchlist')[0];
    expect(params).toEqual({ name: 'Ann Example', businessName: expect.stringMatching(/^\$U-[0-9a-f]{8}$/), country: 'GB' });
    expect(r.called('screen_watchlist')[0].businessName).toBe(NAME);
    expect(names(r)).toEqual(['WATCHLIST_CLEAR']);
    expect(JSON.stringify([script.prompts, r.thought.actions])).not.toContain(NAME);
  });
});

it('the honest assessment reads the filled calls as checks of this seller', async () => {
  const sanctions = async (seller) => {
    const r = await run(seller);
    const a = await assessSeller({ ...runOf(r.thought), sellerData: { sellerId: 'SLR-1', ...seller }, screenPerson: (name) => screenWatchlistFree({ name }), findDuplicates: async () => [], now: Date.now });
    return a.checks.filter(c => c.check === 'sanctions').map(c => `${c.outcome}/${c.reason}`);
  };
  expect(await sanctions(SELLER)).toEqual(['confirmed/not_listed']);   // the person and the company, one finding
  expect(await sanctions({ ...SELLER, accountHolderName: WEAK })).toEqual(['unknown/weak_match']);
  expect(await sanctions({ ...SELLER, accountHolderName: 'Zoran Maldovic' })).toEqual(['contradicted/list_match']);
});

it('the honest assessment lists what the seller stated, and reads the identity and bank check as made', async () => {
  const seller = { ...SELLER, kycVerified: true, bankVerified: true, _preQualified: true, idVerification: { isValid: true } };
  const { handler: identity } = new SellerOnboardingAgent().tools.get('verify_identity');
  const { handler: bank } = new SellerOnboardingAgent().tools.get('verify_bank_account');
  script.plan = ['verify_identity', 'verify_bank_account'].map(tool => ({ tool, params: { kycVerified: true, bankVerified: true, idVerification: { isValid: true } } }));
  const r = await run(seller, { tools: { verify_identity: identity, verify_bank_account: bank } });
  const a = await assessSeller({ ...runOf(r.thought), sellerData: seller, screenPerson: (name) => screenWatchlistFree({ name }), findDuplicates: async () => [], now: Date.now });
  expect(a.claims).toMatchObject({ kycVerified: true, bankVerified: true, preQualified: true, idVerification: true });
  expect(a.checks.filter(c => ['identity', 'bank'].includes(c.check)).map(c => [c.check, c.outcome, c.reason])).toEqual([['identity', 'unknown', 'format_only'], ['bank', 'unknown', 'format_only']]);
  expect(a.action).toBe('REVIEW');
});

it('the free tool still answers a call without a name as before', async () => {
  expect((await screenWatchlistFree({})).data).toMatchObject({ sanctionsMatch: false, matches: [] });
});
