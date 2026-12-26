// Buyer risk B1: buyer trust checks and returns, through the real routers and agents with a scripted language model and tables in memory.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import express from 'express';

const TOKEN = 'admin-token-for-tests';
vi.hoisted(() => { process.env.SAFETY_ADMIN_TOKEN = 'admin-token-for-tests'; process.env.BUYER_IP_REQUESTS_PER_MINUTE = '0'; });
const state = vi.hoisted(() => ({ tables: new Map(), broken: new Set(), risk: [], published: [], learned: [], patterns: [], script: {}, asText: false }));
const table = (t) => { if (!state.tables.has(t)) state.tables.set(t, new Map()); return state.tables.get(t); };
vi.mock('../../../shared/common/database.js', async (original) => {
  const works = (t) => { if (state.broken.has(t)) throw new Error(`${t} is down`); };
  const row = (data) => ({ data: state.asText ? JSON.stringify(data) : structuredClone(data) });
  const copy = (data) => JSON.parse(JSON.stringify(data));
  return { ...(await original()), db_ops: {
    getAll: async (t, limit = 100, offset = 0) => { works(t); return [...table(t).values()].slice(offset, offset + limit).map(row); },
    getById: async (t, _k, id) => { works(t); return table(t).has(id) ? row(table(t).get(id)) : null; },
    insert: async (t, _k, id, data) => { works(t); table(t).set(id, copy(data)); return { changes: 1 }; },
    update: async (t, _k, id, data) => { works(t); if (!table(t).has(id)) return { changes: 0 }; table(t).set(id, copy(data)); return { changes: 1 }; },
    query: async () => [], raw: async () => [], run: async () => ({ changes: 0 }), count: async (t) => table(t).size, delete: async () => {},
  } };
});
vi.mock('../../../gateway/websocket/event-bus.js', () => ({ getEventBus: () => ({ publish: (type, data) => { state.published.push({ type, ...data }); }, emit: () => {}, subscribe: () => {} }) }));
vi.mock('../../risk-profile/emit-event.js', () => ({ emitRiskEvent: async (e) => { state.risk.push(e); } }));
vi.mock('../../../agents/core/knowledge-base.js', () => ({ getKnowledgeBase: () => ({ addKnowledge: (space, entries) => { state.learned.push(...entries.map(e => ({ space, ...e }))); }, searchKnowledge: () => [] }), default: {} }));
vi.mock('../../../agents/core/vector-backend.js', () => ({ vectorIngest: async (space, entries) => { state.learned.push(...entries.map(e => ({ space, ...e.metadata }))); }, vectorSearch: async () => [] }));
vi.mock('../../../agents/core/memory-factory.js', async (original) => ({ ...(await original()), getMemoryBackend: async () => ({ getShortTerm: async () => [], queryLongTerm: async () => [], saveShortTerm: async () => {}, saveLongTerm: async () => {}, saveEpisode: async () => {}, consolidatePatterns: async () => {} }) }));
vi.mock('../../../agents/core/agent-rate-limiter.js', () => ({ getAgentRateLimiter: () => ({ checkLimit: () => ({ allowed: state.script.limited !== true, reason: 'too many runs' }) }) }));
vi.mock('../../../agents/core/llm-client.js', async (original) => {
  const answerTo = (system, user) => {
    const s = state.script;
    if (user.includes('<past_experience>')) return { goal: 'g', actions: s.plan };
    if (user.startsWith('Risk score:')) return s.decision;
    if (user.includes('<proposed_decision>')) return s.reflection;
    if (user.includes('return your final assessment')) return s.assessment;
    if (system.includes('independent judge')) return s.judge;
    return null;
  };
  return { ...(await original()), getLLMClient: () => ({ get enabled() { return state.script.model !== false; }, complete: async (s, u) => ({ content: JSON.stringify(answerTo(s, u) ?? {}) }), completeWithJsonRetry: async () => null }) };
});

const { getBuyerTrustAgent } = await import('../../../agents/specialized/buyer-trust-agent.js');
const { getReturnsAbuseAgent } = await import('../../../agents/specialized/returns-abuse-agent.js');
const { default: buyerRouter } = await import('../buyer-trust/index.js');
const { default: returnsRouter } = await import('../returns/index.js');
const { default: scanRouter, setReturnsAbuseAgent } = await import('../../autonomous/returns-abuse-router.js');
const { outcomeOf } = await import('../buyer-requests.js');
const { getPlatformIntegrator } = await import('../../../agents/core/platform-integrator.js');
const { getOutcomeSimulator } = await import('../../../agents/core/outcome-simulator.js');
const { getConfidenceCalibrator } = await import('../../../agents/core/confidence-calibrator.js');
const { getPatternMemory } = await import('../../../agents/core/pattern-memory.js');
vi.spyOn(getPlatformIntegrator(), 'enrich').mockImplementation(async () => ({ enrichedRiskFactors: [], triggeredRules: [], mlScore: null, platformLatencyMs: 0 }));
vi.spyOn(getOutcomeSimulator(), 'scheduleOutcome').mockImplementation(() => null);
vi.spyOn(getConfidenceCalibrator(), 'getCalibratedConfidence').mockImplementation(c => c);
vi.spyOn(getPatternMemory(), 'learnPattern').mockImplementation(p => { state.patterns.push(p); });
for (const m of ['log', 'warn', 'error']) vi.spyOn(console, m).mockImplementation(() => {});
const [buyerAgent, returnsAgent] = [getBuyerTrustAgent(), getReturnsAbuseAgent()];
for (const agent of [buyerAgent, returnsAgent]) {
  agent.evalTracker = { evaluateDecision: async () => {} };
  agent.reasoningCheckpoint = { save: () => {}, clear: () => {} };
}
setReturnsAbuseAgent(returnsAgent);

let server, base;
beforeAll(() => {
  const app = express();
  app.use(express.json());
  app.use('/buyer', buyerRouter); app.use('/returns', returnsRouter); app.use('/agent', scanRouter);
  server = app.listen(0); base = `http://127.0.0.1:${server.address().port}`;
});
afterAll(() => server.close());

const APPROVE = { action: 'APPROVE', confidence: 0.9, reason: 'all fine' };
const says = (recommendation, risk_score = 20) => ({ summary: 's', risk_score, recommendation, confidence: 0.9, reasoning: 'because' });
const revise = (revisedAction) => ({ shouldRevise: true, revisedAction, revisedConfidence: 0.9, concerns: ['too strict'] });
beforeEach(() => {
  state.tables.clear(); state.broken.clear(); state.asText = false;
  Object.assign(state, { risk: [], published: [], learned: [], patterns: [] });
  state.script = { plan: [{ tool: 'retrieve_memory', params: {} }, { tool: 'get_return_history', params: {} }], decision: APPROVE, assessment: says('APPROVE'), reflection: null, judge: null };
  table('sellers').set('SLR-1', { sellerId: 'SLR-1', businessName: 'Shop' });
});

async function call(method, path, body, headers = {}) {
  const r = await fetch(`${base}${path}`, { method, headers: { 'content-type': 'application/json', ...headers }, ...(body !== undefined && { body: JSON.stringify(body) }) });
  return { status: r.status, body: await r.json() };
}
const admin = { 'x-safety-admin-token': TOKEN };
async function run(path, tableName, body) {
  state.published = [];
  const answer = await call('POST', path, body);
  if (answer.status !== 202) return { answer };
  for (let i = 0; i < 600 && !state.published.some(e => /^agent:decision:/.test(e.type)); i++) await new Promise(r => setTimeout(r, 5));
  const id = answer.body.checkId ?? answer.body.returnId;
  const agent = tableName === 'returns' ? returnsAgent : buyerAgent;
  return { answer, id, row: table(tableName).get(id), cases: [...table('cases').values()].filter(c => c.entityId === id), announced: state.published.find(e => /^agent:decision:/.test(e.type)), thought: agent.thoughtLog.at(-1) };
}
const check = (body = {}) => run('/buyer', 'buyer_checks', { sellerId: 'SLR-1', buyerId: 'BUY-1', purchaseAmount: 50, ...body });
const giveBack = (body = {}) => run('/returns', 'returns', { sellerId: 'SLR-1', orderId: 'ORD-1', buyerId: 'BUY-1', reason: 'defective', refundAmount: 40, ...body });
let n = 0;
const purchase = (fields = {}) => { const transactionId = `TXN-${++n}`; table('transactions').set(transactionId, { transactionId, sellerId: 'SLR-1', buyerId: 'BUY-1', type: 'SALE', amount: 100, status: 'APPROVE', createdAt: '2026-01-05T10:00:00.000Z', ...fields }); };
const dataOf = (thought, type) => thought.actions.filter(a => a.action.type === type).at(-1)?.result;

describe('buyer trust: what the agent gets and may decide', () => {
  it('approves a buyer with paid purchases on record; the tools got the buyer although the model planned neither check (1, 2)', async () => {
    purchase(); purchase({ buyerId: 'BUY-2', status: 'CHARGEBACK' });
    const r = await check();
    expect([r.row.status, r.row.riskAssessment.decision, r.announced.decision, r.cases]).toEqual(['APPROVE', 'APPROVE', 'APPROVE', []]);
    expect(dataOf(r.thought, 'check_chargeback_history').data).toMatchObject({ buyerId: 'BUY-1', totalTransactions: 1, chargebacks: 0 });
    expect(r.thought.actions.map(a => a.action.type)).toEqual(expect.arrayContaining(['check_chargeback_history', 'check_dispute_ratio']));
  });

  it('a plan of the model for another buyer is about this buyer all the same (1)', async () => {
    purchase({ buyerId: 'BUY-GOOD' });
    state.script.plan = ['check_chargeback_history', 'check_dispute_ratio'].map(tool => ({ tool, params: { buyerData: { buyerId: 'BUY-GOOD' } } }));
    const r = await check();
    expect(dataOf(r.thought, 'check_dispute_ratio').data).toMatchObject({ buyerId: 'BUY-1', totalPurchases: 0 });
    expect(r.row.status).toBe('FLAG');
  });

  it.each([[undefined], ['undefined'], ['null'], [' ']])('a missing buyer id (%j) matches no record without one (1)', async (buyerId) => {
    for (const id of [undefined, null, 'undefined', '']) purchase({ buyerId: id });
    for (const name of ['check_first_purchase_risk', 'check_chargeback_history', 'detect_multi_account_buyer', 'check_dispute_ratio', 'check_buyer_velocity']) {
      expect(await buyerAgent.tools.get(name).handler({ buyerData: { buyerId } }), name).toEqual({ success: false, error: 'No buyer id was given' });
    }
    const r = await check({ buyerId });
    if (buyerId === 'undefined' || buyerId === 'null') expect(r.answer.status).toBe(400);
    else expect([r.row.status, r.row.riskAssessment.missingChecks, r.cases.length]).toEqual(['FLAG', ['buyerId'], 1]);
  });

  it('statements of the caller are marked and speak for nobody; unknown e-mail and phone are unknown (1)', async () => {
    const r = await check({ isFirstPurchase: false, chargebackHistory: 0, disputeCount: '0', deviceFingerprint: 'FP-1' });
    expect(r.row.stated).toEqual({ purchaseAmount: 50, isFirstPurchase: false, chargebackHistory: 0, disputeCount: 0, deviceFingerprint: 'FP-1' });
    expect(r.thought.input.buyerData).toEqual({ buyerId: 'BUY-1', amount: 50, deviceFingerprint: 'FP-1', stated: r.row.stated });
    expect(r.row.status).toBe('FLAG');
    purchase();
    const first = (buyerData) => buyerAgent.tools.get('check_first_purchase_risk').handler({ buyerData: { buyerId: 'BUY-1', ...buyerData } });
    expect((await first({})).data).toMatchObject({ email: 'unknown', phone: 'unknown', profileCompleteness: null });
    expect((await first({ emailVerified: false })).data).toMatchObject({ email: 'not_verified', profileCompleteness: 0 });
  });

  it('a model that approves an unknown buyer, and again in its critique, ends in a review that names the missing check (2)', async () => {
    state.script.reflection = revise('APPROVE');
    const r = await check();
    expect([r.row.status, r.row.riskAssessment.decision, r.announced.decision]).toEqual(['FLAG', 'FLAG', 'FLAG']);
    expect(r.row.riskAssessment.reasoning).toMatch(/No paid purchase of this buyer is on record.*chargebacks and disputes.*a person has to look at it/);
    expect(r.row.riskAssessment.missingChecks).toEqual(['check_chargeback_history', 'check_dispute_ratio']);
    expect(r.cases).toHaveLength(1);
  });

  it('a blocked purchase, a refund and a payout are no paid purchase (2)', async () => {
    purchase({ status: 'BLOCK' }); purchase({ status: 'EVALUATING' }); purchase({ type: 'REFUND' }); purchase({ type: 'PAYOUT' });
    expect((await check()).row.status).toBe('FLAG');
  });

  it('a database that fails does not read as "nothing found" (2)', async () => {
    purchase(); state.broken.add('transactions');
    const r = await check();
    expect(dataOf(r.thought, 'check_chargeback_history')).toEqual({ success: false, error: 'transactions is down' });
    expect(r.row.status).toBe('FLAG');
    expect(r.row.riskAssessment.reasoning).toMatch(/No answer about this buyer from the check of chargebacks and the check of disputes/);
  });

  it('a run that did not finish, or that says nothing about the checks, is never an approval (2)', async () => {
    purchase(); state.script.limited = true;
    const r = await check();
    expect([r.row.status, r.row.riskScore, r.cases.length]).toEqual(['FLAG', null, 1]);
    expect(r.row.riskAssessment.reasoning).toMatch(/was not finished \(too many runs\)/);
    const words = { refuse: 'RESTRICT', review: 'FLAG' };
    expect(outcomeOf({ result: { decision: 'APPROVE' } }, words).decision).toBe('FLAG');
    expect(outcomeOf({ result: { decision: 'APPROVE', approvalHold: null } }, words).decision).toBe('APPROVE');
    expect(outcomeOf(undefined, words).decision).toBe('FLAG');
  });

  it.each([['REJECT'], ['BLOCK'], ['RESTRICT']])('%s with chargebacks on record is a proposal with a case that names the buyer (4)', async (action) => {
    for (let i = 0; i < 6; i++) purchase({ status: 'CHARGEBACK' });
    state.script.reflection = revise(action);
    const r = await check();
    expect([r.row.status, r.row.riskAssessment.decision]).toEqual(['FLAG', 'RESTRICT']);
    expect(r.row.riskAssessment.reasoning).toMatch(/^Proposed by the agent, a person decides\./);
    expect(r.cases).toEqual([expect.objectContaining({ buyerId: 'BUY-1', subject: 'buyer', sellerId: null, relatedSellerId: 'SLR-1', decision: 'RESTRICT', status: 'OPEN' })]);
  });

  it.each([['REVIEW'], ['MONITOR'], ['FLAG'], ['whatever'], [{ odd: 1 }]])('%j opens a case for a person (4)', async (action) => {
    purchase(); state.script.reflection = revise(action);
    const r = await check();
    expect([r.row.status, r.row.riskAssessment.decision, r.cases.length]).toEqual(['FLAG', 'FLAG', 1]);
  });

  it('a home that shares device and address, a new account and a high first purchase never lead to RESTRICT (12)', async () => {
    const home = { deviceFingerprint: 'FP-H', shippingAddress: 'Elm 1', buyerIP: '10.0.0.1' };
    for (const buyerId of ['BUY-MUM', 'BUY-DAD', 'BUY-SON']) purchase({ buyerId, ...home });
    purchase({ ...home, amount: 3000 });
    const buyerData = { buyerId: 'BUY-1', amount: 3000, deviceFingerprint: 'FP-H', shippingAddress: 'Elm 1', ipAddress: '10.0.0.1', accountCreatedAt: new Date().toISOString(), emailVerified: false, phoneVerified: false };
    const all = ['check_first_purchase_risk', 'check_chargeback_history', 'detect_multi_account_buyer', 'check_dispute_ratio'].map(tool => ({ tool, params: {} }));
    Object.assign(state.script, { plan: all, decision: { action: 'RESTRICT', confidence: 0.9, reason: 'looks bad' }, reflection: revise('RESTRICT') });
    const { result } = await buyerAgent.evaluateBuyer('SLR-1', buyerData);
    expect(result.riskFactors.map(f => f.factor)).toEqual(expect.arrayContaining(['HIGH_RISK_FIRST_PURCHASE', 'NEW_ACCOUNT', 'SHARED_DETAILS']));
    expect([result.decision.action, result.overallRisk.score]).toEqual(['FLAG', 25]);
    expect(result.decision.reason).toMatch(/Nothing that was found is a sign of fraud by itself/);
    state.script = { model: false };
    expect((await buyerAgent.evaluateBuyer('SLR-1', buyerData)).result.decision.action).toBe('APPROVE');   // the rules alone
  });

  it('its own decision is stored nowhere as fraud or legitimate (11)', async () => {
    purchase(); await check();
    for (let i = 0; i < 6; i++) purchase({ status: 'CHARGEBACK' });
    state.script.decision = { action: 'RESTRICT', confidence: 0.9, reason: 'chargebacks' };
    state.script.reflection = revise('BLOCK');
    expect((await check()).row.riskAssessment.decision).toBe('RESTRICT');
    expect(state.learned.length).toBeGreaterThan(0);
    expect(new Set(state.learned.map(e => e.outcome))).toEqual(new Set(['pending']));
    expect(state.learned.filter(e => /Decision: /.test(e.text))).toEqual([]);
    expect(state.patterns).toEqual([]);
  });
});

describe('returns: what the agent gets and may decide', () => {
  const order = (fields) => purchase({ orderId: 'ORD-1', ...fields });

  it('approves when order, amount, buyer and seller agree with the records; the stored score is that of the agent (2, 3)', async () => {
    order(); state.script.assessment = says('APPROVE', 17);
    const r = await giveBack();
    expect([r.row.status, r.row.riskScore, r.row.riskAssessment.riskScore, r.announced.riskScore, r.cases]).toEqual(['APPROVED', 17, 17, 17, []]);
    expect(r.thought.input.buyerId).toBe('BUY-1');
    expect(dataOf(r.thought, 'get_buyer_return_profile').data.thisBuyer).toEqual({ buyerId: 'BUY-1', complete: true, returns: 0 });
  });

  it('a model that approves an unknown order, and again in its critique, ends in an investigation (2)', async () => {
    state.script.reflection = revise('APPROVE');
    const r = await giveBack({ purchaseAmount: 1000 });
    expect([r.row.status, r.row.riskAssessment.decision, r.row.riskAssessment.missingChecks, r.cases.length]).toEqual(['UNDER_INVESTIGATION', 'INVESTIGATE', ['order'], 1]);
    expect(r.row.riskAssessment.reasoning).toMatch(/The order is not on record as paid.*a person has to look at it/);
  });

  it.each([
    ['no buyer', {}, { buyerId: undefined }, /names no buyer/],
    ['the order of another buyer', { buyerId: 'BUY-2' }, {}, /belongs to another buyer/],
    ['the order of another seller', { sellerId: 'SLR-2' }, {}, /belongs to another seller/],
    ['a refund above the amount paid', { amount: 39.99 }, {}, /higher than the amount paid/],
    ['no refund amount', {}, { refundAmount: undefined }, /could not be compared/],
    ['an order that was not paid', { status: 'BLOCK' }, {}, /not on record as paid/],
  ])('no approval with %s (2)', async (_name, fields, body, reason) => {
    order(fields);
    const r = await giveBack(body);
    expect(r.row.status).toBe('UNDER_INVESTIGATION');
    expect(r.row.riskAssessment.reasoning).toMatch(reason);
  });

  it('earlier and open returns on the same order count (2)', async () => {
    order();
    table('returns').set('RET-A', { returnId: 'RET-A', orderId: 'ORD-1', buyerId: 'BUY-1', sellerId: 'SLR-1', refundAmount: 70, status: 'REFUNDED' });
    expect((await giveBack()).row.riskAssessment.reasoning).toMatch(/with earlier ones, is higher/);
    table('returns').clear();
    table('returns').set('RET-B', { returnId: 'RET-B', orderId: 'ORD-1', buyerId: 'BUY-1', sellerId: 'SLR-1', refundAmount: 70, status: 'EVALUATING' });
    expect((await giveBack()).row.status).toBe('UNDER_INVESTIGATION');
    table('returns').clear();
    table('returns').set('RET-C', { returnId: 'RET-C', orderId: 'ORD-1', buyerId: 'BUY-1', sellerId: 'SLR-1', refundAmount: 70, status: 'REJECTED' });
    expect((await giveBack()).row.status).toBe('APPROVED');
  });

  it('a failing table holds the approval; rows whose data is a text are read (2)', async () => {
    order(); state.broken.add('transactions');
    const r = await giveBack();
    expect([r.row.status, r.row.riskAssessment.missingChecks]).toEqual(['UNDER_INVESTIGATION', ['check_refund_amount_validity']]);
    state.broken.clear(); state.asText = true;
    table('returns').clear();
    expect((await giveBack()).row.status).toBe('APPROVED');
  });

  it('without a model the plan names real tools, and a person decides (3)', async () => {
    order(); state.script = { model: false };
    const r = await giveBack();
    expect(r.thought.actions.map(a => a.action.type)).toEqual(expect.arrayContaining(['get_return_history', 'check_refund_amount_validity', 'get_buyer_return_profile', 'check_payout_return_timing']));
    expect(r.thought.actions.every(a => returnsAgent.tools.has(a.action.type) && a.result.success)).toBe(true);
    expect([r.row.status, r.row.riskScore, r.cases.length]).toEqual(['UNDER_INVESTIGATION', null, 1]);
  });

  it('the refund check reads the stored purchaseAmount (3)', async () => {
    table('returns').set('RET-S', { returnId: 'RET-S', sellerId: 'SLR-1', purchaseAmount: 100, refundAmount: 105 });
    const { data } = await returnsAgent.tools.get('check_refund_amount_validity').handler({ sellerId: 'SLR-1' });
    expect([data.anomalousRefunds, data.details]).toEqual([1, [{ returnId: 'RET-S', refundAmount: 105, originalAmount: 100, overage: 5 }]]);
  });

  it('returns without a buyer id are no serial returner (1)', async () => {
    for (let i = 0; i < 4; i++) table('returns').set(`RET-${i}`, { returnId: `RET-${i}`, sellerId: 'SLR-1', refundAmount: 1, buyerId: [undefined, null, 'undefined', ''][i] });
    const { data } = await returnsAgent.tools.get('get_buyer_return_profile').handler({ sellerId: 'SLR-1', buyerId: 'undefined' });
    expect([data.serialReturners, data.uniqueBuyers, data.thisBuyer]).toEqual([[], 0, undefined]);
  });

  const CLAIMS = { serialReturner: true, emptyBox: true, wardrobing: true, refundExceedsPurchase: true, fundsWithdrawn: true };
  it('claims alone neither convict nor clear: they are stored, and the agent never sees them (3)', async () => {
    state.script.assessment = says('REJECT', 90);
    const accused = await giveBack(CLAIMS);
    expect([accused.row.status, accused.row.riskAssessment.decision, accused.row.claims]).toEqual(['UNDER_INVESTIGATION', 'INVESTIGATE', CLAIMS]);
    expect(accused.row.riskAssessment.reasoning).toMatch(/Nothing on record speaks against this return/);
    expect(accused.row).not.toHaveProperty('emptyBox');
    expect(JSON.stringify(accused.thought.input)).not.toMatch(/emptyBox|serialReturner/);
    expect(accused.cases[0].claims).toEqual(CLAIMS);
    state.script.assessment = says('APPROVE');
    const none = Object.fromEntries(Object.keys(CLAIMS).map(c => [c, false]));
    expect((await giveBack(none)).row.status).toBe('UNDER_INVESTIGATION');
    order(); table('returns').clear();
    expect((await giveBack(CLAIMS)).row.status).toBe('APPROVED');
  });

  it('many returns alone are never refused (12)', async () => {
    order(); state.script.assessment = says('BLOCK', 95);
    for (let i = 0; i < 30; i++) table('returns').set(`RET-${i}`, { returnId: `RET-${i}`, orderId: `ORD-X${i}`, buyerId: 'BUY-1', sellerId: 'SLR-1', refundAmount: 5, status: 'REFUNDED' });
    expect((await giveBack()).row.riskAssessment.decision).toBe('INVESTIGATE');
  });

  it.each([
    ['APPROVE', 'APPROVED', 'APPROVE', 0], ['approve', 'APPROVED', 'APPROVE', 0], ['APPROVED', 'UNDER_INVESTIGATION', 'INVESTIGATE', 1],
    ['REVIEW', 'UNDER_INVESTIGATION', 'INVESTIGATE', 1], ['MONITOR', 'UNDER_INVESTIGATION', 'INVESTIGATE', 1], ['INVESTIGATE', 'UNDER_INVESTIGATION', 'INVESTIGATE', 1], ['dunno', 'UNDER_INVESTIGATION', 'INVESTIGATE', 1],
  ])('the word %s: status %s, one case or none (4)', async (word, status, decision, cases) => {
    order(); state.script.assessment = says(word);
    const r = await giveBack();
    expect([r.row.status, r.row.riskAssessment.decision, r.cases.length]).toEqual([status, decision, cases]);
  });

  it.each([['DENY'], ['REJECT'], ['BLOCK']])('%s with a finding on record is a proposal: the return stays under investigation until a person decides (4)', async (word) => {
    order({ buyerId: 'BUY-2' }); state.script.assessment = says(word, 70); state.script.judge = { quality: 0.9, recommendation: 'uphold', issues: [] };
    const r = await giveBack();
    expect([r.row.status, r.row.riskAssessment.decision, r.row.riskFactors]).toEqual(['UNDER_INVESTIGATION', 'DENY', ['ORDER_OF_ANOTHER_BUYER']]);
    expect(r.cases).toEqual([expect.objectContaining({ checkpoint: 'RETURNS_REVIEW', decision: 'DENY', buyerId: 'BUY-1', sellerId: null, relatedSellerId: 'SLR-1', entityId: r.id })]);
    const done = await call('PATCH', `/returns/${r.id}/status`, { status: 'DENIED' }, admin);
    expect([done.status, table('returns').get(r.id).status]).toEqual([200, 'DENIED']);
  });

  it('a person who decides while the agent still works is not overruled (4)', async () => {
    order();
    let go; const gate = new Promise(r => { go = r; });
    const real = returnsAgent.reason.bind(returnsAgent);
    const spy = vi.spyOn(returnsAgent, 'reason').mockImplementation(async (...a) => { await gate; return real(...a); });
    const { body } = await call('POST', '/returns', { sellerId: 'SLR-1', orderId: 'ORD-1', buyerId: 'BUY-1', refundAmount: 40 });
    expect((await call('PATCH', `/returns/${body.returnId}/status`, { status: 'REJECTED' }, admin)).status).toBe(200);
    go();
    for (let i = 0; i < 600 && !state.published.some(e => e.type === 'agent:decision:complete'); i++) await new Promise(r => setTimeout(r, 5));
    spy.mockRestore();
    expect(table('returns').get(body.returnId)).toMatchObject({ status: 'REJECTED', riskAssessment: { decision: 'APPROVE' } });
  });
});

describe('the seller is not charged for the buyer (9)', () => {
  it('no check and no return gives the seller a risk event, whatever the decision', async () => {
    await check(); purchase({ orderId: 'ORD-1', buyerId: 'BUY-2' });
    for (const word of ['APPROVE', 'REJECT', 'REVIEW']) { state.script.assessment = says(word, 90); await giveBack(); }
    for (let i = 0; i < 6; i++) purchase({ status: 'CHARGEBACK' });
    state.script.decision = { action: 'RESTRICT', confidence: 0.9, reason: 'r' };
    await check();
    expect(state.risk).toEqual([]);
    expect([...table('cases').values()].every(c => c.sellerId === null && c.buyerId === 'BUY-1')).toBe(true);
  });

  it('returns right after a payout are a finding about the seller', async () => {
    const ago = (h) => new Date(Date.now() - h * 3600000).toISOString();
    for (const h of [5, 6]) table('payouts').set(`P${h}`, { payoutId: `P${h}`, sellerId: 'SLR-1', createdAt: ago(h) });
    state.script.plan = [{ tool: 'check_payout_return_timing', params: { sellerId: 'SLR-9' } }];
    table('returns').set('RET-1', { returnId: 'RET-1', sellerId: 'SLR-1', createdAt: ago(1) });
    await giveBack();
    expect(state.risk).toEqual([]);                     // two returns, each counted once although two payouts came before
    const r = await giveBack();
    expect(state.risk).toEqual([{ sellerId: 'SLR-1', domain: 'returns', eventType: 'RETURNS_AFTER_PAYOUT', riskScore: 40, metadata: { returnId: r.id, returnsNearPayouts: 3 } }]);
  });
});

describe('requests', () => {
  it('PATCH changes a seeded row that carries returnId, and only the status (5)', async () => {
    const seeded = { returnId: 'RET-SEED', sellerId: 'SLR-1', refundAmount: 9, status: 'REQUESTED' };
    table('returns').set('RET-SEED', seeded); table('returns').set('RET-OTHER', { ...seeded, returnId: 'RET-OTHER' });
    const r = await call('PATCH', '/returns/RET-SEED/status', { status: 'RECEIVED', refundAmount: 999 }, admin);
    expect([r.status, r.body.data.status]).toEqual([200, 'RECEIVED']);
    expect(table('returns').get('RET-SEED')).toEqual({ ...seeded, status: 'RECEIVED', updatedAt: expect.any(String) });
    expect(table('returns').get('RET-OTHER').status).toBe('REQUESTED');
    expect((await call('GET', '/returns/RET-SEED')).body.data.returnId).toBe('RET-SEED');
  });

  it.each([['/returns', 'returns'], ['/buyer', 'buyer_checks']])('PATCH %s: unknown status 400, unknown row 404, nothing changed 404, database down 500 (5)', async (path, name) => {
    table(name).set('X-1', { status: 'EVALUATING' });
    for (const status of ['HACKED', undefined, null, ['FLAG'], 'approve']) expect((await call('PATCH', `${path}/X-1/status`, { status }, admin)).status).toBe(400);
    const status = name === 'returns' ? 'APPROVED' : 'RESTRICT';
    expect((await call('PATCH', `${path}/X-2/status`, { status }, admin)).status).toBe(404);
    const { db_ops } = await import('../../../shared/common/database.js');
    const gone = vi.spyOn(db_ops, 'update').mockResolvedValue({ changes: 0 });
    expect((await call('PATCH', `${path}/X-1/status`, { status }, admin)).status).toBe(404);
    gone.mockRestore();
    state.broken.add(name);
    expect((await call('PATCH', `${path}/X-1/status`, { status }, admin)).status).toBe(500);
    state.broken.clear();
    expect((await call('PATCH', `${path}/X-1/status`, { status }, admin)).status).toBe(200);
    expect(table(name).get('X-1').status).toBe(status);
  });

  it('the body overwrites no id, status, score, date or assessment (6)', async () => {
    const evil = { return_id: 'RET-X', check_id: 'BTR-X', returnId: 'RET-X', checkId: 'BTR-X', status: 'APPROVED', riskScore: 0, riskFactors: ['x'], riskAssessment: { decision: 'APPROVE' }, createdAt: '2000-01-01', stated: { a: 1 }, claims: { emptyBox: true, b: 1 }, approvalHold: null };
    const ret = await giveBack(evil);
    const buy = await check(evil);
    for (const { row, id } of [ret, buy]) {
      expect(id).not.toMatch(/-X$/);
      expect(row.return_id ?? row.check_id).toBe(id);
      expect(row.status).not.toMatch(/^APPROVE/);
      expect(row.riskAssessment.decision).not.toBe('APPROVE');
      expect(row.createdAt).not.toBe('2000-01-01');
    }
    expect([ret.row.returnId, ret.row.claims.emptyBox, ret.row.claims.b, buy.row.stated.a]).toEqual([ret.id, false, undefined, undefined]);
  });

  it.each([[-1], ['abc'], ['1e999'], [true], [[5]], [{}], ['-5'], ['Infinity']])('the amount %j is refused, and nothing is stored (6)', async (amount) => {
    expect((await giveBack({ refundAmount: amount })).answer.status).toBe(400);
    expect((await giveBack({ purchaseAmount: amount })).answer.status).toBe(400);
    expect((await check({ purchaseAmount: amount })).answer.status).toBe(400);
    expect([table('returns').size, table('buyer_checks').size]).toEqual([0, 0]);
  });

  it('ids that are objects or no ids, and a body that is a list, are refused; amounts typed into the form count (6)', async () => {
    for (const buyerId of [{ a: 1 }, 'undefined', 'x'.repeat(201)]) expect((await giveBack({ buyerId })).answer.status).toBe(400);
    expect((await call('POST', '/returns', [])).status).toBe(400);
    expect((await check({ purchaseAmount: '250.50' })).row.purchaseAmount).toBe(250.5);
  });

  it('status changes and scans need the admin token, creating and reading do not (7)', async () => {
    table('returns').set('RET-1', { status: 'REQUESTED' }); table('buyer_checks').set('B-1', { status: 'FLAG' });
    const cycle = vi.spyOn(returnsAgent, 'runOneCycle').mockResolvedValue(null);
    for (const [method, path, body] of [['PATCH', '/returns/RET-1/status', { status: 'APPROVED' }], ['PATCH', '/buyer/B-1/status', { status: 'APPROVE' }], ['POST', '/agent/scan', {}]]) {
      expect((await call(method, path, body)).status, path).toBe(401);
      expect((await call(method, path, body, { 'x-safety-admin-token': 'wrong' })).status, path).toBe(401);
      delete process.env.SAFETY_ADMIN_TOKEN;
      expect((await call(method, path, body, admin)).status, path).toBe(503);
      process.env.SAFETY_ADMIN_TOKEN = TOKEN;
    }
    expect([table('returns').get('RET-1').status, table('buyer_checks').get('B-1').status, cycle.mock.calls.length]).toEqual(['REQUESTED', 'FLAG', 0]);
    expect((await call('POST', '/agent/scan', {}, admin)).status).toBe(200);
    expect(cycle).toHaveBeenCalledTimes(1);
    cycle.mockRestore();
    expect((await call('GET', '/agent/status')).status).toBe(200);
    expect((await call('GET', '/returns')).status).toBe(200);
    expect((await check()).answer.status).toBe(202);
  });

  it.each([['buyer-trust'], ['returns']])('creating in %s is limited per address (7)', async (name) => {
    process.env.BUYER_IP_REQUESTS_PER_MINUTE = '2';
    vi.resetModules();
    const { default: fresh } = await import(`../${name}/index.js`);
    process.env.BUYER_IP_REQUESTS_PER_MINUTE = '0';
    const app = express(); app.use(express.json()); app.use(fresh);
    const own = app.listen(0);
    try {
      const statuses = [];
      for (let i = 0; i < 3; i++) statuses.push((await fetch(`http://127.0.0.1:${own.address().port}/`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"purchaseAmount":-1}' })).status);
      expect(statuses).toEqual([400, 400, 429]);
    } finally { own.close(); }
  });

  it.each([['/returns', 'returns'], ['/buyer', 'buyer_checks']])('%s: filters, sorts and pages the stored fields; a failing database is an error (10)', async (path, name) => {
    for (let i = 0; i < 130; i++) table(name).set(`R-${i}`, { n: i, sellerId: i < 5 ? 'SLR-1' : 'SLR-2', status: i % 2 ? 'FLAG' : 'APPROVED', createdAt: new Date(1.7e12 + ((i * 7) % 130) * 1000).toISOString() });
    const all = (await call('GET', `${path}?limit=200`)).body;
    expect([all.data.length, all.pagination.total]).toEqual([130, 130]);
    expect(all.data.map(r => r.createdAt)).toEqual(all.data.map(r => r.createdAt).toSorted().reverse());
    const mine = (await call('GET', `${path}?sellerId=SLR-1&limit=2&offset=2`)).body;
    expect([mine.data.map(r => r.n), mine.pagination]).toEqual([[2, 1], { total: 5, limit: 2, offset: 2 }]);
    expect((await call('GET', `${path}?sellerId=SLR-1&status=FLAG&limit=abc`)).body.data.map(r => r.n)).toEqual([3, 1]);
    const stats = (await call('GET', `${path}/stats`)).body;
    expect((stats.stats ?? stats.data).byStatus).toEqual({ FLAG: 65, APPROVED: 65 });
    state.broken.add(name);
    expect((await call('GET', path)).status).toBe(500);
  });
});

describe('the scan of the returns agent (3)', () => {
  it('without a model it runs real tools for the sellers of the events, and only findings become detections', async () => {
    state.script = { model: false };
    table('returns').set('RET-S', { returnId: 'RET-S', sellerId: 'SLR-1', purchaseAmount: 100, refundAmount: 105 });
    returnsAgent.detections = [];
    returnsAgent.eventBuffer = [{ data: { sellerId: 'SLR-1', domain: 'returns' } }, { data: { domain: 'returns' } }];
    const thought = await returnsAgent.runOneCycle();
    expect(new Set(thought.actions.map(a => a.action.type).slice(0, 2))).toEqual(new Set(['check_refund_amount_validity', 'check_payout_return_timing']));
    expect(returnsAgent.detections).toEqual([expect.objectContaining({ sellerId: 'SLR-1', type: 'REFUND_ABOVE_PURCHASE' })]);
  });
});
