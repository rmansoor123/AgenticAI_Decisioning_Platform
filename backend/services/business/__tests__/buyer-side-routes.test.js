// Buyer risk B1: buyer trust checks and returns, through the real routers and agents with a scripted language model and tables in memory.
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import express from 'express';

const TOKEN = 'admin-token-for-tests';
vi.hoisted(() => { process.env.SAFETY_ADMIN_TOKEN = 'admin-token-for-tests'; process.env.BUYER_IP_REQUESTS_PER_MINUTE = '0'; });
const state = vi.hoisted(() => ({ tables: new Map(), broken: new Set(), risk: [], published: [], learned: [], patterns: [], script: {}, asText: false, before: null }));
const table = (t) => { if (!state.tables.has(t)) state.tables.set(t, new Map()); return state.tables.get(t); };
vi.mock('../../../shared/common/database.js', async (original) => {
  const works = (t) => { if (state.broken.has(t)) throw new Error(`${t} is down`); };
  const writes = async (op, t, data) => { works(t); await state.before?.(op, t, data); if (state.broken.has(`write ${t}`)) throw new Error(`${t} is read only`); };
  const row = (data) => ({ data: state.asText ? JSON.stringify(data) : structuredClone(data) });
  const copy = (data) => JSON.parse(JSON.stringify(data));
  return { ...(await original()), db_ops: {
    getAll: async (t, limit = 100, offset = 0) => { works(t); return [...table(t).values()].slice(offset, offset + limit).map(row); },
    getById: async (t, _k, id) => { works(t); return table(t).has(id) ? row(table(t).get(id)) : null; },
    insert: async (t, _k, id, data) => { await writes('insert', t, data); table(t).set(id, copy(data)); return { changes: 1 }; },
    update: async (t, _k, id, data) => { await writes('update', t, data); if (!table(t).has(id)) return { changes: 0 }; table(t).set(id, copy(data)); return { changes: 1 }; },
    query: async () => [], raw: async () => [],
    run: async (sql, [data, _now, id, status, updatedAt] = []) => {     // the one conditional update of the services; the statement itself runs in buyer-requests.test.js
      const t = /^UPDATE (\w+) SET data = \?.* WHERE \w+ = \? AND COALESCE\(data->>'status', ''\) = \?/.exec(sql)?.[1];
      if (!t) return { changes: 0 };
      await writes('update', t, JSON.parse(data));
      const now = table(t).get(id);
      if (!now || (now.status ?? '') !== status || (now.updatedAt ?? '') !== updatedAt) return { changes: 0 };
      table(t).set(id, JSON.parse(data)); return { changes: 1 };
    }, count: async (t) => table(t).size, delete: async () => {},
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
const { buyerHold, idOf, returnHold } = await import('../../../agents/specialized/buyer-checks.js');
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
  state.tables.clear(); state.broken.clear(); state.asText = false; state.before = null;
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
    expect(r.row.riskAssessment.reasoning).toMatch(/No approved purchase of this buyer is on record.*chargebacks and disputes.*a person has to look at it/);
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
    expect(r.row.riskAssessment.reasoning).toMatch(/No single approved transaction is on record for this order.*a person has to look at it/);
  });

  it.each([
    ['no buyer', {}, { buyerId: undefined }, /names no buyer/],
    ['the order of another buyer', { buyerId: 'BUY-2' }, {}, /belongs to another buyer/],
    ['the order of another seller', { sellerId: 'SLR-2' }, {}, /belongs to another seller/],
    ['a refund above the amount paid', { amount: 39.99 }, {}, /higher than the approved transaction/],
    ['no refund amount', {}, { refundAmount: undefined }, /could not be compared/],
    ['an order that was not paid', { status: 'BLOCK' }, {}, /No single approved transaction/],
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
    order({ sellerId: 'SLR-2' }); state.script.assessment = says(word, 70); state.script.judge = { quality: 0.9, recommendation: 'uphold', issues: [] };
    const r = await giveBack();
    expect([r.row.status, r.row.riskAssessment.decision, r.row.riskFactors]).toEqual(['UNDER_INVESTIGATION', 'DENY', ['ORDER_OF_ANOTHER_SELLER']]);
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
});

describe('requests', () => {
  it('PATCH changes a seeded row that carries returnId, and only the status (5)', async () => {
    const seeded = { returnId: 'RET-SEED', sellerId: 'SLR-1', refundAmount: 9, status: 'REQUESTED' };
    table('returns').set('RET-SEED', seeded); table('returns').set('RET-OTHER', { ...seeded, returnId: 'RET-OTHER' });
    const r = await call('PATCH', '/returns/RET-SEED/status', { status: 'RECEIVED', refundAmount: 999 }, admin);
    expect([r.status, r.body.data.status]).toEqual([200, 'RECEIVED']);
    expect(table('returns').get('RET-SEED')).toEqual({ ...seeded, status: 'RECEIVED', updatedAt: expect.any(String), statusAt: expect.any(String) });
    expect(table('returns').get('RET-OTHER').status).toBe('REQUESTED');
    expect((await call('GET', '/returns/RET-SEED')).body.data.returnId).toBe('RET-SEED');
  });

  it.each([['/returns', 'returns'], ['/buyer', 'buyer_checks']])('PATCH %s: unknown status 400, unknown row 404, nothing changed 409, database down 500 (5)', async (path, name) => {
    table(name).set('X-1', { status: 'EVALUATING' });
    for (const status of ['HACKED', undefined, null, ['FLAG'], 'approve']) expect((await call('PATCH', `${path}/X-1/status`, { status }, admin)).status).toBe(400);
    const status = name === 'returns' ? 'APPROVED' : 'RESTRICT';
    expect((await call('PATCH', `${path}/X-2/status`, { status }, admin)).status).toBe(404);
    const { db_ops } = await import('../../../shared/common/database.js');
    const gone = vi.spyOn(db_ops, 'run').mockResolvedValue({ changes: 0 });
    expect((await call('PATCH', `${path}/X-1/status`, { status }, admin)).status).toBe(409);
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
    purchase({ orderId: 'ORD-1' }); table('returns').set('RET-S', { returnId: 'RET-S', sellerId: 'SLR-1', orderId: 'ORD-1', status: 'REFUNDED', refundAmount: 105 });
    returnsAgent.detections = [];
    returnsAgent.eventBuffer = [{ data: { sellerId: 'SLR-1', domain: 'returns' } }, { data: { domain: 'returns' } }];
    const thought = await returnsAgent.runOneCycle();
    expect(new Set(thought.actions.map(a => a.action.type).slice(0, 2))).toEqual(new Set(['check_refund_amount_validity', 'check_payout_return_timing']));
    expect(returnsAgent.detections).toEqual([expect.objectContaining({ sellerId: 'SLR-1', type: 'REFUND_ABOVE_PURCHASE' })]);
  });
});

// Second round: the findings of the review (B-1 to B-9).
const until = async (ready) => { for (let i = 0; i < 600 && !ready(); i++) await new Promise(r => setTimeout(r, 5)); expect(ready()).toBe(true); };
const ago = (hours) => new Date(Date.now() - hours * 3600000).toISOString();
const earlier = (fields = {}) => { const returnId = `RET-E${++n}`; table('returns').set(returnId, { returnId, orderId: 'ORD-1', buyerId: 'BUY-1', sellerId: 'SLR-1', refundAmount: 10, status: 'REFUNDED', createdAt: ago(100), ...fields }); return returnId; };
const order = (fields) => purchase({ transactionId: 'TXN-A', orderId: 'ORD-1', ...fields });

describe('review: returns beside the order on record', () => {
  it.each([[undefined, 'REFUNDED'], ['70', 'REFUNDED'], [null, 'APPROVED'], [-5, 'EVALUATING'], ['much', 'REQUESTED'], [undefined, undefined]])('B-1 an earlier return with the amount %j in status %s goes to a person', async (refundAmount, status) => {
    order(); earlier({ refundAmount, status });
    const r = await giveBack();
    expect([r.row.status, r.cases.length]).toEqual(['UNDER_INVESTIGATION', 1]);
  });
  it('B-1 a refused one without an amount changes nothing, and `amount` counts where refundAmount is missing', async () => {
    order(); earlier({ refundAmount: undefined, status: 'rejected' }); earlier({ refundAmount: undefined, amount: 60 });
    expect((await giveBack()).row.status).toBe('APPROVED');
    expect((await giveBack({ refundAmount: 1 })).row.riskAssessment.reasoning).toMatch(/with earlier ones, is higher/);
  });

  it.each([
    ['disputed', () => order({ status: 'DISPUTED' })], ['charged back', () => order({ status: 'CHARGEBACK' })], ['charged back by a mark', () => order({ chargedBack: true })], ['disputed by a mark', () => order({ disputed: true })],
    ['refunded in a row of its own', () => { order(); purchase({ orderId: 'ORD-1', type: 'REFUND', amount: 100 }); }],
    ['refunded in a row that names the transaction', () => { order(); purchase({ type: 'REFUND', originalTransactionId: 'TXN-A' }); }],
    ['charged back in a row of its own', () => { order(); purchase({ orderId: 'ORD-1', type: 'CHARGEBACK' }); }],
  ])('B-2 an order that was %s is no basis for a refund', async (_name, rows) => {
    rows();
    const r = await giveBack();
    expect(r.row.status).toBe('UNDER_INVESTIGATION');
    expect(r.row.riskAssessment.reasoning).toMatch(/already disputed, charged back or refunded/);
  });

  it('B-3 the same order under its other number is refunded once', async () => {
    order(); earlier({ orderId: 'TXN-A', refundAmount: 100 });
    expect((await giveBack()).row.riskAssessment.reasoning).toMatch(/with earlier ones, is higher/);
    table('returns').clear(); earlier({ refundAmount: 100 });
    expect((await giveBack({ orderId: ' TXN-A ' })).row.riskAssessment.reasoning).toMatch(/with earlier ones, is higher/);
    table('returns').clear(); earlier({ orderId: undefined, transactionId: 'TXN-A', refundAmount: 100 });
    expect((await giveBack()).row.status).toBe('UNDER_INVESTIGATION');
  });
  it('B-3 the number of the order may stand only in the shipment', async () => {
    order({ orderId: undefined }); table('shipments').set('SHP-1', { shipmentId: 'SHP-1', transactionId: 'TXN-A', orderId: 'ORD-1', sellerId: 'SLR-1' });
    expect((await giveBack({ refundAmount: 100 })).row.status).toBe('APPROVED');
    expect((await giveBack({ orderId: 'TXN-A' })).row.riskAssessment.reasoning).toMatch(/with earlier ones, is higher/);
    state.broken.add('shipments'); table('returns').clear();
    expect((await giveBack()).row.status).toBe('UNDER_INVESTIGATION');
  });
  it('B-3 a number that differs only in case is unknown: no approval and no finding', async () => {
    order(); earlier({ orderId: 'ord-1', refundAmount: 1 });
    expect((await giveBack()).row).toMatchObject({ status: 'UNDER_INVESTIGATION', riskFactors: [] });
    table('returns').clear();
    for (const body of [{ orderId: 'ord-1' }, { buyerId: 'buy-1' }, { sellerId: 'slr-1' }]) {
      table('returns').clear();
      expect((await giveBack(body)).row, JSON.stringify(body)).toMatchObject({ status: 'UNDER_INVESTIGATION', riskFactors: [] });
    }
  });

  it('B-9 two approved payments under one number, or two sellers, give no order', async () => {
    order(); purchase({ orderId: 'ORD-1', amount: 500 });
    expect((await giveBack()).row.riskAssessment.missingChecks).toEqual(['order']);
    state.tables.delete('transactions'); order(); table('shipments').set('S', { transactionId: 'TXN-A', orderId: 'ORD-1', sellerId: 'SLR-7' });
    expect((await giveBack()).row.status).toBe('UNDER_INVESTIGATION');
  });

  it('the reason of another buyer names the harmless explanation, and an approval says what it rests on', async () => {
    order({ buyerId: 'BUY-2' });
    expect((await giveBack()).row.riskAssessment.reasoning).toMatch(/another buyer.*gift.*family/);
    state.tables.delete('transactions'); order();
    expect((await giveBack()).row.riskAssessment.reasoning).toMatch(/approved transaction.*no proof of payment/);
  });
});

describe('review: what may restrict a buyer', () => {
  const velocity = [{ tool: 'check_buyer_velocity', params: {} }];
  const restrict = () => Object.assign(state.script, { plan: velocity, decision: { action: 'RESTRICT', confidence: 0.9, reason: 'looks bad' }, reflection: revise('RESTRICT') });

  it.each([['DISPUTED'], ['CHARGEBACK']])('B-2 a buyer whose only purchase is %s is not cleared', async (status) => {
    purchase({ status });
    const r = await check();
    expect([r.row.status, r.row.riskAssessment.decision]).toEqual(['FLAG', 'FLAG']);
    expect(r.row.riskAssessment.reasoning).toMatch(/disputed or charged back/);
  });
  it('B-2 nor one whose purchase without a number is marked as charged back', async () => {
    purchase({ transactionId: undefined, chargedBack: true });
    expect((await check()).row.status).toBe('FLAG');
  });
  it('B-2 nor one whose only purchase was charged back in a row of its own', async () => {
    purchase({ transactionId: 'TXN-A', orderId: 'ORD-1' }); purchase({ type: 'CHARGEBACK', orderId: 'ORD-1' });
    expect((await check()).row.status).toBe('FLAG');
  });

  it('B-4 one purchase of 6000 and five gifts of 20 in an hour never lead to RESTRICT', async () => {
    restrict(); purchase({ amount: 6000, createdAt: ago(0.1) });
    const one = await check();
    expect([one.row.riskAssessment.riskFactors, one.row.riskAssessment.decision]).toEqual([['HIGH_HOURLY_SPEND'], 'FLAG']);
    state.tables.delete('transactions'); for (let i = 0; i < 5; i++) purchase({ amount: 20, itemId: 'GIFT', createdAt: ago(0.1) });
    const five = await check();
    expect([five.row.riskAssessment.riskFactors, five.row.riskAssessment.decision]).toEqual([['RAPID_PURCHASING', 'DUPLICATE_PURCHASES'], 'FLAG']);
  });
  it('B-4, B-9 only a listed finding of this agent supports a restriction', () => {
    const decide = (factor) => buyerAgent._settled({ action: 'RESTRICT', confidence: 0.9, reason: 'r' }, [{ severity: 'CRITICAL', score: 30, ...factor }], null).action;
    for (const factor of [{ factor: 'ML_HIGH_FRAUD_SCORE (0.900)', source: 'ml-platform' }, { factor: 'RULE_1: x', source: 'decision-engine' }, { factor: 'SERIAL_CHARGEBACK', source: 'decision-engine' }, { factor: 'ANYTHING_NEW' }, { factor: 'ESCALATING_DISPUTES' }]) expect(decide(factor), factor.factor).toBe('FLAG');
    for (const factor of ['SERIAL_CHARGEBACK', 'HIGH_CHARGEBACK_RATE', 'RECENT_CHARGEBACK_SPIKE', 'EXTREME_DISPUTE_RATIO', 'HIGH_DISPUTE_RATIO']) expect(decide({ factor }), factor).toBe('RESTRICT');
  });

  it('B-5 the real platform model and a rule on the country of the seller say nothing about the buyer', async () => {
    table('sellers').set('SLR-1', { sellerId: 'SLR-1', businessName: 'Shop', country: 'NG' });
    table('rules').set('R1', { ruleId: 'R1', name: 'Country of the seller', status: 'ACTIVE', action: 'BLOCK', conditions: [{ field: 'country', operator: 'EQ', value: 'NG' }] });
    const spy = vi.spyOn(getPlatformIntegrator(), 'enrich'); spy.mockRestore();
    try {
      const real = await getPlatformIntegrator().enrich('BUYER_TRUST', 'buyer-trust', { sellerData: { country: 'NG' } }, {});
      expect(real.triggeredRules).toHaveLength(1);        // the rule does fire when it is asked
      expect(real.mlScore?.score).toBeGreaterThan(0);
      purchase(); order();
      const [buy, ret] = [await check({ buyerId: 'BUY-1' }), await giveBack()];
      expect([buy.row.status, buy.row.riskScore, buy.row.riskAssessment.riskFactors]).toEqual(['APPROVE', 0, []]);
      expect(buy.row.riskAssessment.reasoning).not.toMatch(/ML_|RULE_|Country/);
      state.tables.delete('transactions');
      const held = await check();
      expect([held.cases[0].riskScore, held.cases[0].priority]).toEqual([0, 'MEDIUM']);
      expect(held.cases[0].reasoning).not.toMatch(/ML_|RULE_|Country/);
      expect([ret.row.riskScore, ret.row.riskFactors, ret.thought.result._platformSignals]).toEqual([20, [], undefined]);
    } finally {
      vi.spyOn(getPlatformIntegrator(), 'enrich').mockImplementation(async () => ({ enrichedRiskFactors: [], triggeredRules: [], mlScore: null, platformLatencyMs: 0 }));
    }
  });

  it('neither agent asks the shared tool discovery', () => { expect([buyerAgent.allowToolDiscovery, returnsAgent.allowToolDiscovery]).toEqual([false, false]); });

  it('a chargeback under the same id in another spelling is unknown, not "none"', async () => {
    purchase(); purchase({ buyerId: 'buy-1', status: 'CHARGEBACK' });
    const r = await check();
    expect(r.row.status).toBe('FLAG');
    expect(r.row.riskAssessment.reasoning).toMatch(/differs only in upper and lower case/);
  });
});

describe('review: what is said about the seller', () => {
  const payout = (h, id = `P${h}`) => table('payouts').set(id, { payoutId: id, sellerId: 'SLR-1', createdAt: ago(h) });
  it('B-6 invented returns after a payout give the seller no event; the case tells a person that nobody checked who filed them', async () => {
    payout(5); payout(6); state.script.plan = [{ tool: 'check_payout_return_timing', params: {} }];
    for (let i = 0; i < 6; i++) {
      const { row } = await giveBack({ orderId: `INVENTED-${i}`, buyerId: `X-${i}` });
      if (i === 1) expect(row.riskAssessment.pattern).toBeNull();   // two returns are no pattern
    }
    const r = await giveBack({ orderId: 'INVENTED-7' });
    expect([state.risk, state.learned.filter(e => e.sellerId === 'SLR-1')]).toEqual([[], []]);
    expect(r.cases[0].pattern).toMatch(/^7 returns .*48 hours after a payout.*who filed them was not checked/);
    expect(r.row.riskAssessment.pattern).toBe(r.cases[0].pattern);
    expect(r.cases[0].reasoning).not.toMatch(/payout/);
  });
  it('B-9 a return is near a payout up to 48 hours after it and never before it', async () => {
    const timing = async (returnId) => (await returnsAgent.tools.get('check_payout_return_timing').handler({ sellerId: 'SLR-1', returnId })).data;
    payout(100);
    const [soon, late, before] = [earlier({ createdAt: ago(53) }), earlier({ createdAt: ago(51) }), earlier({ createdAt: ago(101) })];
    expect(await timing(soon)).toMatchObject({ returnsNearPayouts: 1, thisReturnNearPayout: true, collusionIndicator: false });
    expect([(await timing(late)).thisReturnNearPayout, (await timing(before)).thisReturnNearPayout, (await timing(undefined)).thisReturnNearPayout]).toEqual([false, false, false]);
  });
  it('B-9 a pattern of older returns is not written to a return that is not part of it', async () => {
    payout(100); for (let i = 0; i < 3; i++) earlier({ orderId: `O-${i}`, createdAt: ago(90) });
    state.script.plan = [{ tool: 'check_payout_return_timing', params: {} }];
    expect((await giveBack()).row.riskAssessment.pattern).toBeNull();
  });

  it('runs about buyers and returns write no knowledge about the seller and teach no outcome', async () => {
    order(); await check(); await giveBack();
    state.script.assessment = says('BLOCK', 90); await giveBack({ refundAmount: 500 });
    await returnsAgent._postCycle({ findings: [{ sellerId: 'SLR-1', type: 'X', severity: 'MEDIUM' }] });
    expect(state.learned.filter(e => e.sellerId || /SLR-1/.test(e.text))).toEqual([]);
    expect(state.learned.filter(e => ['fraud', 'legitimate'].includes(e.outcome))).toEqual([]);
    expect(state.patterns).toEqual([]);
    for (const agent of [buyerAgent, returnsAgent]) for (const action of ['APPROVE', 'BLOCK', 'REVIEW']) expect(agent.determineOutcome({ recommendation: { action } })).toBeNull();
  });
  it('a scan finds a refund above the order on record, not above a stated amount or for a return nobody granted', async () => {
    const find = async () => (await returnsAgent.tools.get('check_refund_amount_validity').handler({ sellerId: 'SLR-1' })).data;
    earlier({ orderId: 'NO-ORDER', purchaseAmount: 1, refundAmount: 1000 });
    order(); earlier({ refundAmount: 5000, status: 'UNDER_INVESTIGATION' });
    expect(await find()).toMatchObject({ anomalousRefunds: 0, details: [] });
    const returnId = earlier({ refundAmount: 105, purchaseAmount: 900 });
    expect(await find()).toMatchObject({ anomalousRefunds: 1, details: [{ returnId, refundAmount: 105, originalAmount: 100, overage: 5 }] });
  });
});

describe('review: a run that cannot be stored, hangs or meets a person', () => {
  const both = [['returns', 'returns', giveBack, '/returns'], ['buyer trust', 'buyer_checks', check, '/buyer']];

  it.each(both)('B-7 %s: a result that cannot be written opens a case all the same', async (_name, name, send) => {
    order(); state.before = async (op, t) => { if (op === 'update' && t === name) throw new Error('disk full'); };
    const r = await send();
    expect([r.row.status, r.announced.type]).toEqual(['EVALUATING', 'agent:decision:error']);
    expect(r.cases).toEqual([expect.objectContaining({ status: 'OPEN', entityId: r.id, reasoning: expect.stringMatching(/could not be stored.*disk full/) })]);
    expect(r.cases[0].decision).not.toBe('APPROVE');
  });

  it.each(both)('B-7 %s: a run without an end is ended by the time limit', async (_name, _t, send) => {
    order(); process.env.BUYER_RUN_TIMEOUT_MS = '30';
    const agent = send === check ? buyerAgent : returnsAgent;
    const spy = vi.spyOn(agent, 'reason').mockImplementation(() => new Promise(() => {}));
    try {
      const r = await send();
      expect([r.row.status, r.cases.length]).toEqual([send === check ? 'FLAG' : 'UNDER_INVESTIGATION', 1]);
      expect(r.row.riskAssessment.reasoning).toMatch(/was not finished.*time limit/);
    } finally { spy.mockRestore(); delete process.env.BUYER_RUN_TIMEOUT_MS; }
  });

  it.each(both)('B-7 %s: a row that still says EVALUATING after the limit is marked as stuck', async (_name, name, _s, path) => {
    const row = (id, status, hours) => table(name).set(id, { returnId: id, check_id: id, status, createdAt: hours === null ? undefined : ago(hours) });
    row('OLD', 'EVALUATING', 5); row('NEW', 'EVALUATING', 0); row('DONE', 'FLAG', 5); row('UNDATED', 'EVALUATING', null);
    const marks = Object.fromEntries((await call('GET', path)).body.data.map(r => [r.check_id, r.stuck]));
    expect(marks).toEqual({ OLD: true, NEW: undefined, DONE: undefined, UNDATED: true });
    expect((await call('GET', `${path}/OLD`)).body.data.stuck).toBe(true);
    const { stats, data } = (await call('GET', `${path}/stats`)).body;
    expect((stats ?? data).stuck).toBe(2);
    expect(table(name).get('OLD')).not.toHaveProperty('stuck');
  });

  it.each(both)('B-7, B-9 %s: a run that throws ends in a case with the cause', async (_name, _t, send) => {
    const agent = send === check ? buyerAgent : returnsAgent;
    const spy = vi.spyOn(agent, 'reason').mockRejectedValue(new Error('model gone'));
    try {
      const r = await send();
      expect(r.cases).toHaveLength(1);
      expect(r.row.riskAssessment.reasoning).toMatch(/was not finished \(model gone\)/);
    } finally { spy.mockRestore(); }
  });
  it.each(both)('B-9 %s: when neither row nor case can be written, the error is announced and the gateway lives', async (_name, name, send) => {
    state.before = async (op, t) => { if (op === 'update' || t === 'cases') throw new Error(`no ${t}`); };
    const r = await send();
    expect([r.announced.type, r.cases.length, r.row.status]).toEqual(['agent:decision:error', 0, 'EVALUATING']);
    expect(r.announced.error).toMatch(new RegExp(`no ${name}.*no cases`));
  });

  it.each(both)('B-8 %s: a person who decides between the read and the write of the run is not overwritten, nor is the result', async (_name, name, send, path) => {
    order(); let go; const gate = new Promise(r => { go = r; }); let held = false;
    state.before = async (op, t) => { if (op === 'update' && t === name && !held) { held = true; await gate; } };
    const going = send();
    await until(() => held);
    const id = [...table(name).keys()][0];
    const status = name === 'returns' ? 'REJECTED' : 'RESTRICT';
    const patch = call('PATCH', `${path}/${id}/status`, { status }, admin);
    await new Promise(r => setTimeout(r, 60)); go();
    expect((await patch).status).toBe(200); await going;
    expect(table(name).get(id)).toMatchObject({ status, riskAssessment: { decision: 'APPROVE' } });
  });

  it.each(both)('B-9 %s: no case is opened after a person decided', async (_name, name, send, path) => {
    const agent = send === check ? buyerAgent : returnsAgent;
    let go; const gate = new Promise(r => { go = r; });
    const spy = vi.spyOn(agent, 'reason').mockImplementation(async () => { await gate; throw new Error('late'); });
    const going = send();
    await until(() => table(name).size === 1);
    const id = [...table(name).keys()][0];
    const status = name === 'returns' ? 'REJECTED' : 'RESTRICT';
    expect((await call('PATCH', `${path}/${id}/status`, { status }, admin)).status).toBe(200);
    go(); const r = await going; spy.mockRestore();
    expect([r.row.status, r.cases]).toEqual([status, []]);
  });

  it.each(both)('%s: a person cannot set EVALUATING', async (_name, name, _s, path) => {
    table(name).set('X', { status: 'FLAG' });
    expect((await call('PATCH', `${path}/X/status`, { status: 'EVALUATING' }, admin)).status).toBe(400);
  });
  it('the device fingerprint stands in no case, no answer and no event of the run', async () => {
    const r = await check({ deviceFingerprint: 'FP-SECRET', purchaseAmount: 70 });
    expect(r.cases[0].stated.purchaseAmount).toBe(70);
    expect(state.published.length).toBeGreaterThan(5);
    for (const text of [state.published, r.cases, (await call('GET', '/buyer')).body, (await call('GET', `/buyer/${r.id}`)).body, (await call('GET', '/buyer/stats')).body]) expect(JSON.stringify(text)).not.toMatch(/FP-SECRET/);
    expect(r.row.stated.deviceFingerprint).toBe('FP-SECRET');
  });  it('nor in an event when the model repeats it while it works; two runs side by side do not mix that up', async () => {
    const think = vi.spyOn(buyerAgent, 'think').mockImplementation(async (input) => ({ understanding: `Seen ${input.buyerData.deviceFingerprint.toLowerCase()}`, key_risks: ['FP-SECRET', 'other'] }));
    try {
      const [first, second] = [check({ deviceFingerprint: 'FP-SECRET' }), check({ deviceFingerprint: 'FP-"TWO"' })];
      await Promise.all([first, second]);
      for (let i = 0; i < 400 && state.published.filter(e => e.type === 'agent:decision:complete').length < 2; i++) await new Promise(r => setTimeout(r, 5));
    } finally { think.mockRestore(); }
    const seen = state.published.filter(e => e.step === 'THINK' && e.understanding);
    expect(seen.map(e => e.understanding)).toEqual(['Seen [device, not shown]', 'Seen [device, not shown]']);
    expect(seen[0].keyRisks).toEqual(['[device, not shown]', 'other']);
    expect(buyerAgent.devices.size).toBe(0);
  });


});

describe('review: limits of the rules themselves (B-9)', () => {
  const did = (type, data, success = true) => ({ action: { type }, result: { success, data } });
  const buyer = (fields, success) => ['check_chargeback_history', 'check_dispute_ratio'].map(t => did(t, { buyerId: 'BUY-1', complete: true, paidPurchases: 1, ...fields }, success));
  it('an approval of a buyer needs complete, successful answers about this buyer', () => {
    expect(buyerHold(buyer({}), 'BUY-1')).toBeNull();
    for (const bad of [buyer({ buyerId: 'BUY-2' }), buyer({ complete: false }), buyer({}, false), buyer({ paidPurchases: 0 }), buyer({}).slice(1), []]) expect(buyerHold(bad, 'BUY-1')).not.toBeNull();
  });
  const amounts = (fields, success) => did('check_refund_amount_validity', { thisReturn: { returnId: 'R', order: 'known', withinAmountPaid: true, sameBuyer: true, sameSeller: true, ...fields } }, success);
  const profile = (fields, success) => did('get_buyer_return_profile', { thisBuyer: { buyerId: 'BUY-1', complete: true, ...fields } }, success);
  it('an approval of a return needs complete, successful answers about this return and this buyer', () => {
    const held = (...actions) => returnHold(actions, { returnId: 'R', buyerId: 'BUY-1' });
    expect(held(amounts(), profile())).toBeNull();
    for (const bad of [[amounts({ returnId: 'R2' }), profile()], [amounts({}, false), profile()], [amounts(), profile({ buyerId: 'BUY-2' })], [amounts(), profile({ complete: false })], [amounts(), profile({}, false)],
      [amounts({ order: 'unknown' }), profile()], [amounts({ withinAmountPaid: null }), profile()], [amounts({ sameBuyer: null }), profile()], [amounts({ sameSeller: null }), profile()]]) expect(held(...bad)).not.toBeNull();
  });
  it('a table that was cut off gives no approval', async () => {
    const { db_ops } = await import('../../../shared/common/database.js');
    order(); const real = db_ops.getAll;
    const spy = vi.spyOn(db_ops, 'getAll').mockImplementation(async (t, limit, offset) => (t === 'transactions' ? Array(limit).fill((await real(t, limit, offset))[0]).map((r, i) => (i ? { data: { transactionId: `Z-${i}` } } : r)) : real(t, limit, offset)));
    try { for (const send of [check, giveBack]) expect((await send()).row.status).not.toMatch(/^APPROVE/); } finally { spy.mockRestore(); }
  });
  it('guests and unnamed buyers are many people, so their name is no id', () => {
    for (const id of ['guest', 'Anonymous', 'none', ' ', 'a\nb', 'x'.repeat(201)]) expect(idOf(id), id).toBeNull();
    expect([idOf(' BUY-1 '), idOf(7)]).toEqual(['BUY-1', '7']);
  });
  it('a list has at most 1000 rows', async () => {
    for (let i = 0; i < 1100; i++) table('returns').set(`R-${i}`, { returnId: `R-${i}` });
    expect((await call('GET', '/returns?limit=5000')).body).toMatchObject({ pagination: { total: 1100, limit: 1000 }, data: { length: 1000 } });
  });
  it('the score of the platform is not stored for a return', async () => {
    const spy = vi.spyOn(returnsAgent, 'reason').mockResolvedValue({ result: { success: true, recommendation: { action: 'REVIEW' }, riskScore: 17, overallRisk: { score: 88 } } });
    try { expect((await giveBack()).row.riskScore).toBe(17); } finally { spy.mockRestore(); }
  });
});

// Third round: the findings of the second review (R-1 to R-3, F-1 to F-5).
describe('second review: a database that does not answer', () => {
  const both = [['returns', 'returns', giveBack, '/returns', 'REJECTED'], ['buyer trust', 'buyer_checks', check, '/buyer', 'RESTRICT']];
  beforeEach(() => { process.env.BUYER_DB_TIMEOUT_MS = '60'; });
  afterEach(() => { delete process.env.BUYER_DB_TIMEOUT_MS; });
  const firstHangs = (name) => { let go; const gate = new Promise(r => { go = r; }); let held = false; state.before = async (op, t) => { if (op === 'update' && t === name && !held) { held = true; await gate; } }; return { go, held: () => held }; };

  it.each(both)('R-1 %s: a write that hangs opens a case, does not block the person, and does not overwrite them when it lands late', async (_name, name, send, path, status) => {
    order(); const late = firstHangs(name);
    const r = await send();
    expect([r.announced.type, r.row.status]).toEqual(['agent:decision:error', 'EVALUATING']);
    expect(r.cases).toEqual([expect.objectContaining({ status: 'OPEN', reasoning: expect.stringMatching(/could not be stored.*did not answer in time/) })]);
    expect((await call('PATCH', `${path}/${r.id}/status`, { status }, admin)).status).toBe(200);
    late.go(); await new Promise(x => setTimeout(x, 30));
    expect(table(name).get(r.id).status).toBe(status);
  });
  it.each(both)('R-1 %s: a person whose write hangs gets 503, and that write does not overwrite the next one', async (_name, name, _s, path, status) => {
    table(name).set('X', { status: 'UNDER_REVIEW' }); const late = firstHangs(name);
    expect(await call('PATCH', `${path}/X/status`, { status }, admin)).toMatchObject({ status: 503, body: { error: expect.stringMatching(/did not answer in time/) } });
    const next = name === 'returns' ? 'APPROVED' : 'APPROVE';
    expect((await call('PATCH', `${path}/X/status`, { status: next }, admin)).status).toBe(200);
    late.go(); await new Promise(x => setTimeout(x, 30));
    expect(table(name).get('X').status).toBe(next);
  });
  it.each(both)('R-1 %s: a read that answers after the limit is followed by no write', async (_name, name, _s, path, status) => {
    table(name).set('X', { status: 'UNDER_REVIEW' });
    const { db_ops } = await import('../../../shared/common/database.js');
    const real = db_ops.getById;
    const spy = vi.spyOn(db_ops, 'getById').mockImplementationOnce(async (...a) => { await new Promise(x => setTimeout(x, 120)); return real(...a); });
    try { expect((await call('PATCH', `${path}/X/status`, { status }, admin)).status).toBe(503); await new Promise(x => setTimeout(x, 100)); } finally { spy.mockRestore(); }
    expect(table(name).get('X').status).toBe('UNDER_REVIEW');
  });

  it.each(both)('R-2 %s: a case that fails twice is opened at the third try', async (_name, name, send) => {
    let tries = 0; state.before = async (_op, t) => { if (t === 'cases' && ++tries < 3) throw new Error('busy'); };
    const r = await send();
    expect([tries, r.cases.length, r.announced.type, table(name).get(r.id).caseMissing]).toEqual([3, 1, 'agent:decision:complete', undefined]);
  });
  it.each(both)('R-2 %s: without a case the row says so, is counted, and loses the mark when a person decides', async (_name, name, send, path, status) => {
    let tries = 0; state.before = async (_op, t) => { if (t === 'cases') { tries++; throw new Error('no space'); } };
    const r = await send();
    expect([tries, r.cases.length, r.announced.type]).toEqual([3, 0, 'agent:decision:error']);
    expect((await call('GET', path)).body.data[0]).toMatchObject({ caseMissing: true, riskAssessment: expect.any(Object) });
    const count = async () => { const { stats, data } = (await call('GET', `${path}/stats`)).body; return (stats ?? data).caseMissing; };
    expect(await count()).toBe(1);
    expect((await call('PATCH', `${path}/${r.id}/status`, { status }, admin)).body.data).not.toHaveProperty('caseMissing');
    expect(await count()).toBe(0);
  });
  it.each(both)('R-2 %s: a result that fails to be written once, and no case, leaves the mark on the open row', async (_name, name, send) => {
    let first = true; state.before = async (_op, t) => { if (t === 'cases') throw new Error('no space'); if (_op === 'update' && first) { first = false; throw new Error('busy'); } };
    expect((await send()).row).toMatchObject({ status: 'EVALUATING', caseMissing: true });
    expect(table(name).size).toBe(1);
  });
  it.each(both)('R-2 %s: a case that never answers does not hold the run for ever', async (_name, _t, send) => {
    state.before = async (_op, t) => { if (t === 'cases') await new Promise(() => {}); };
    const r = await send();
    expect([r.announced?.type, r.row.caseMissing]).toEqual(['agent:decision:error', true]);
  });
});

describe('third review: a write that lands after the case (N-1, N-2)', () => {
  const both = [['returns', 'returns', giveBack, '/returns', 'REJECTED'], ['buyer trust', 'buyer_checks', check, '/buyer', 'RESTRICT']];
  beforeEach(() => { process.env.BUYER_DB_TIMEOUT_MS = '60'; });
  afterEach(() => { delete process.env.BUYER_DB_TIMEOUT_MS; });
  const later = () => new Promise(r => setTimeout(r, 30));
  const hang = (name, cases) => { let go; const gate = new Promise(r => { go = r; }); let first = true; state.before = async (op, t) => { if (t === 'cases') await cases?.(); if (op === 'update' && t === name && first) { first = false; await gate; } }; return () => { go(); return later(); }; };

  it.each(both)('N-1 %s: an approval that lands after its case does nothing', async (_name, name, send) => {
    order(); const land = hang(name);
    const r = await send(); await land();
    expect(r.cases).toEqual([expect.objectContaining({ reasoning: expect.stringMatching(/could not be stored/) })]);
    expect(table(name).get(r.id)).toMatchObject({ status: 'EVALUATING' });
    expect(table(name).get(r.id)).not.toHaveProperty('riskAssessment.decision');
  });
  it.each(both)('N-1 %s: a result without approval that lands late leaves no mark beside its case', async (_name, name, send) => {
    const land = hang(name);
    const r = await send(); await land();
    expect([r.cases.length, table(name).get(r.id).caseMissing, table(name).get(r.id).status]).toEqual([1, undefined, 'EVALUATING']);
  });
  it.each(both)('N-1 %s: the status that a person sets while the case is opened stays', async (_name, name, send, path, status) => {
    order(); const patched = [];
    const land = hang(name, async () => { if (!patched.length) { patched.push(0); patched[0] = (await call('PATCH', `${path}/${[...table(name).keys()][0]}/status`, { status }, admin)).status; } });
    const r = await send(); await land();
    expect([patched, r.cases.length, table(name).get(r.id).status]).toEqual([[200], 1, status]);
  });
  it.each(both)('N-2 %s: a row that a person decided gets no mark when the case fails after the write', async (_name, name, send, path, status) => {
    order(); let patched = null;
    const land = hang(name, async () => { patched ??= call('PATCH', `${path}/${[...table(name).keys()][0]}/status`, { status }, admin); await patched; throw new Error('no space'); });
    const r = await send(); await land();
    expect([r.cases.length, table(name).get(r.id).status, table(name).get(r.id).caseMissing]).toEqual([0, status, undefined]);
  });
});

describe('third review: rules', () => {
  it.each([
    [5, 25, 'DENY'], [5, 10, 'INVESTIGATE'], [5, 10.01, 'DENY'], [100, 120, 'INVESTIGATE'], [100, 120.01, 'DENY'], [1000, 1050, 'DENY'], [0, 1, 'DENY'], [0, 20, 'DENY'],
  ])('N-3 paid %d, asked %d: a refusal ends as %s, and the reason names both amounts', async (paid, asked, decision) => {
    order({ amount: paid }); state.script.assessment = says('BLOCK', 95);
    const { riskAssessment } = (await giveBack({ refundAmount: asked })).row;
    expect(riskAssessment.decision).toBe(decision);
    expect(riskAssessment.reasoning).toContain(asked.toFixed(2)); expect(riskAssessment.reasoning).toContain(paid.toFixed(2));
  });

  it.each([['false'], ['no'], ['0'], ['null'], ['undefined'], [''], [' No '], [false], [0], [null]])('N-4 the mark %j is none', async (mark) => {
    order({ disputed: mark, chargedBack: mark });
    expect([(await check()).row.status, (await giveBack()).row.status]).toEqual(['APPROVE', 'APPROVED']);
  });
  it.each([['true'], ['yes'], ['1'], [true], [1], ['2026-01-01']])('N-4 the mark %j counts', async (mark) => {
    for (const field of ['disputed', 'chargedBack']) {
      state.tables.delete('transactions'); table('returns').clear(); order({ [field]: mark });
      expect([(await check()).row.status, (await giveBack()).row.status], field).toEqual(['FLAG', 'UNDER_INVESTIGATION']);
    }
  });
});

describe('second review: rules and words', () => {
  it('R-3 the refund check compares what the return asks for, not what the model wrote into its plan', async () => {
    order(); state.script.plan = [{ tool: 'check_refund_amount_validity', params: { returnId: 'RET-X', orderId: 'ORD-9', buyerId: 'BUY-9', sellerId: 'SLR-9', refundAmount: 1 } }];
    const r = await giveBack({ refundAmount: 500 });
    expect(dataOf(r.thought, 'check_refund_amount_validity').data.thisReturn).toMatchObject({ returnId: r.id, withinAmountPaid: false, sameBuyer: true, sameSeller: true });
    expect([r.row.status, r.row.riskFactors]).toEqual(['UNDER_INVESTIGATION', ['REFUND_ABOVE_AMOUNT_PAID']]);
  });

  it.each([
    ['the order of another buyer', { buyerId: 'BUY-2' }, {}, 'ORDER_OF_ANOTHER_BUYER'],
    ['a refund with shipping costs', {}, { refundAmount: 109.95 }, 'REFUND_SLIGHTLY_ABOVE'],
  ])('F-1 %s leads to a person, supports no refusal and makes no urgent case', async (_name, fields, body, factor) => {
    order(fields); state.script.assessment = says('BLOCK', 95);
    const r = await giveBack(body);
    expect([r.row.status, r.row.riskAssessment.decision, r.row.riskFactors, r.cases[0].priority]).toEqual(['UNDER_INVESTIGATION', 'INVESTIGATE', [factor], 'MEDIUM']);
    state.script.assessment = says('APPROVE'); table('returns').clear();
    expect((await giveBack(body)).row.status).toBe('UNDER_INVESTIGATION');
  });
  it.each([['another seller', { sellerId: 'SLR-2' }, {}], ['a refund far above the order', {}, { refundAmount: 121 }]])('F-1 %s still supports a refusal', async (_name, fields, body) => {
    order(fields); state.script.assessment = says('BLOCK', 95);
    const r = await giveBack(body);
    expect([r.row.riskAssessment.decision, r.cases[0].priority]).toEqual(['DENY', 'CRITICAL']);
  });

  it('F-2 the words about the findings and the sentence below them agree', async () => {
    const text = async () => { state.script = { model: false }; return (await check()).row.riskAssessment.reasoning; };
    for (let i = 0; i < 5; i++) purchase({ amount: 20, createdAt: ago(0.1) });
    const fast = await text();
    expect(fast).toMatch(/RAPID PURCHASING: noticeable, no sign of fraud by itself/);
    expect(fast).not.toMatch(/CRITICAL|HIGH/);
    state.tables.delete('transactions'); for (let i = 0; i < 17; i++) purchase({ status: i < 3 ? 'DISPUTED' : 'APPROVE', createdAt: ago(3000) });
    const disputed = await text();
    expect(disputed).toMatch(/HIGH DISPUTE RATIO: HIGH/);
    expect(disputed).not.toMatch(/no sign of fraud/);
    state.tables.delete('transactions'); purchase();
    expect(await text()).toMatch(/show no sign of fraud/);
  });

  it.each([[10.005], ['10.005'], [0.001], [1e-7]])('F-4 the amount %j has more than two decimals and is refused', async (amount) => {
    expect((await giveBack({ refundAmount: amount })).answer.status).toBe(400);
    expect((await check({ purchaseAmount: amount })).answer.status).toBe(400);
    for (const fine of [0.29, 1.1, '19.90', 4500]) expect((await giveBack({ refundAmount: fine })).answer.status).toBe(202);
  });

  it.each([['shipments'], ['returns'], ['transactions']])('F-5 %s that were cut off give no order and no approval', async (cut) => {
    const { db_ops } = await import('../../../shared/common/database.js');
    order(); const real = db_ops.getAll;
    const spy = vi.spyOn(db_ops, 'getAll').mockImplementation(async (t, limit, offset) => (t === cut ? [...await real(t, limit, offset), ...Array(limit).fill({ data: {} })].slice(0, limit) : real(t, limit, offset)));
    try {
      const r = await giveBack();
      expect([r.row.status, dataOf(r.thought, 'check_refund_amount_validity').data.thisReturn.order]).toEqual(['UNDER_INVESTIGATION', 'unknown']);
    } finally { spy.mockRestore(); }
  });
  it('F-5 a run that says it failed is no approval, whatever else it says', () => {
    const run = (success) => outcomeOf({ result: { success, decision: 'APPROVE', approvalHold: null } }, { refuse: 'DENY', review: 'INVESTIGATE' });
    expect([run(false).approved, run(true).approved]).toEqual([false, true]);
    expect(run(false).reasoning).toMatch(/was not finished/);
  });
});
