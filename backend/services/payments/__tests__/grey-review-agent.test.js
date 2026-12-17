// Plan P2 rulings 12-13 (R3): the adapter runs the real PaymentRiskAgent reasoning loop with bounded tools inside the
// private scope. Every prompt any LLM client receives (getLLMClient mocked, recording; nothing reaches the network) passes
// the PAN guard and an identity-pattern scan; agent events are whitelisted; no legacy 10,000-row scan, no KB/vector write.
// Amendment A1: every base-agent channel that can put OTHER agents' data into a prompt (vector + KB retrieval, short- and
// long-term memory, temporal memory, pattern memory, the context engine) is seeded with leaking records; a plain
// PaymentRiskAgent under the same mocks leaks them (non-vacuity), the adapter never reads them.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { withCheckDigit } from '../../../agents/core/payment-risk/__tests__/helpers/luhn.js';

const bus = [];
const subs = [];   // [type, callback] in subscription order (fix round 1: outcome events are deliverable in the test)
// Fix round 2: publish delivers to exact-topic subscribers, so a real ActiveLearningManager reacts to what agents emit.
vi.mock('../../../gateway/websocket/event-bus.js', () => ({ getEventBus: () => ({ publish: (type, data) => { bus.push({ type, data }); for (const [t, cb] of [...subs]) if (t === type) cb(data); }, subscribe: (type, cb) => { subs.push([type, cb]); return () => {}; } }) }));
const getAll = vi.fn(async () => []);
const dbInsert = vi.fn(async () => ({}));
vi.mock('../../../shared/common/database.js', async (importOriginal) => ({ ...(await importOriginal()), db_ops: { getAll, getById: async () => null, query: async () => [], insert: dbInsert, update: async () => ({}), count: async () => 0 } }));

// Seeded leaking records (A1). The PAN is built at runtime, so no PAN-shaped literal is in this file.
const PAN = withCheckDigit('5' + '3'.repeat(14));
const SEEDED = Object.freeze([{ text: 'seller SLR-LEAKVEC01 buyer BYR-LEAKKBXYZW card ' + PAN }]);
const KB_ONLY = Object.freeze({ text: 'kb record seller SLR-LEAKKBONLY buyer BYR-LEAKKBONLY' });
const MARK = Object.freeze({ vector: 'SLR-LEAKVEC01', kb: 'SLR-LEAKKBONLY', shortTerm: 'SLR-LEAKSTM01', longTerm: 'SLR-LEAKLTM01', pattern: 'SLR-LEAKPAT01', temporal: 'SLR-LEAKTMP01', context: 'SLR-LEAKCTX01' });
const kb = { addKnowledge: vi.fn(), searchKnowledge: vi.fn(() => [...SEEDED, KB_ONLY]) };   // synchronous, as base-agent's dualRetrieve iterates it
vi.mock('../../../agents/core/knowledge-base.js', () => ({ getKnowledgeBase: () => kb, default: {} }));
const vectorIngest = vi.fn(async () => {});
const vectorSearch = vi.fn(async () => SEEDED.map(r => ({ ...r, score: 0.9 })));
vi.mock('../../../agents/core/vector-backend.js', () => ({ vectorIngest, vectorSearch }));
const memoryBackend = {
  getShortTerm: vi.fn(async () => [{ type: 'insight', summary: `buyer BYR-LEAKSTMXYZ seller ${MARK.shortTerm}` }]),
  queryLongTerm: vi.fn(async () => [{ type: 'insight', summary: `buyer BYR-LEAKLTMXYZ seller ${MARK.longTerm}` }]),
  saveShortTerm: vi.fn(async () => {}), saveLongTerm: vi.fn(async () => {}), saveEpisode: vi.fn(async () => {}), consolidatePatterns: vi.fn(async () => {})
};
vi.mock('../../../agents/core/memory-factory.js', async (importOriginal) => ({ ...(await importOriginal()), getMemoryBackend: async () => memoryBackend }));
const temporal = { queryTemporalHistory: vi.fn(async () => [{ summary: `seller ${MARK.temporal}` }]), saveTemporalFact: vi.fn(async () => {}) };
vi.mock('../../../agents/core/temporal-factory.js', async (importOriginal) => ({ ...(await importOriginal()), getTemporalMemory: async () => temporal }));
const patternMemory = {
  matchPatterns: vi.fn(() => ({ matches: [{ patternId: 'PAT-LEAK', score: 1, pattern: { type: `seller ${MARK.pattern}`, outcome: 'BYR-LEAKPATXYZ', confidence: 1, successRate: 1, occurrences: 1 } }], recommendation: null })),
  learnPattern: vi.fn(), getTopPatterns: vi.fn(() => []), provideFeedback: vi.fn(), getStats: vi.fn(() => ({}))
};
vi.mock('../../../agents/core/pattern-memory.js', async (importOriginal) => ({ ...(await importOriginal()), getPatternMemory: () => patternMemory }));
const contextEngine = { assembleContext: vi.fn(async () => ({ sections: { shortTermMemory: `seller ${MARK.context}` } })) };
vi.mock('../../../agents/core/context-engine.js', async (importOriginal) => ({ ...(await importOriginal()), getContextEngine: () => contextEngine }));
const SHARED_READS = () => [kb.searchKnowledge, vectorSearch, memoryBackend.getShortTerm, memoryBackend.queryLongTerm, temporal.queryTemporalHistory, patternMemory.matchPatterns, contextEngine.assembleContext];
// Tool discovery (M-2): a plain agent registers whatever the shared discovery service returns.
const discovery = { discoverTools: vi.fn(async (name) => [{ name, description: 'discovered', handler: async () => ({ success: true, data: {} }) }]) };
vi.mock('../../../agents/core/tool-discovery.js', async (importOriginal) => ({ ...(await importOriginal()), getToolDiscovery: () => discovery }));
const SHARED_WRITES = () => [kb.addKnowledge, vectorIngest, memoryBackend.saveShortTerm, memoryBackend.saveLongTerm, memoryBackend.saveEpisode, memoryBackend.consolidatePatterns, temporal.saveTemporalFact, patternMemory.learnPattern, patternMemory.provideFeedback, discovery.discoverTools];

const prompts = [];
let reply = '{"action":"CHALLENGE","confidence":0.6,"reason":"grey"}';
// M-4: a per-phase stub, so THINK and PLAN take their LLM branches (PLAN names an unknown tool), REFLECT raises three
// concerns (multi-turn follow-up planning, again with an unknown tool), the judge answers, and re-plan returns actions.
// Every other call (the payment decision) gets `reply`.
const PHASE = Object.freeze({
  think: JSON.stringify({ understanding: 'grey checkout with device fan-out', key_risks: ['device_cards_h24'], confidence: 0.5, suggested_approach: 'device tools' }),
  plan: JSON.stringify({ goal: 'check device fan-out', reasoning: 'r', actions: [{ tool: 'detect_card_testing', params: { sellerId: 'SLR-PLANNED' }, rationale: 'x' }, { tool: 'lookup_account_history', params: {}, rationale: 'unknown tool' }] }),
  reflect: JSON.stringify({ shouldRevise: false, concerns: ['a', 'b', 'c'], contraArgument: 'missing evidence', reflectionConfidence: 0.6 }),
  followUp: JSON.stringify({ actions: [{ tool: 'detect_bin_attack', params: {} }, { tool: 'fetch_card_numbers', params: {} }] }),
  judge: JSON.stringify({ quality: 0.8, recommendation: 'uphold', issues: [], reasoning: 'ok' })
});
const phaseOf = (system, user) => (user.includes('<recent_activity>') ? 'think' : user.includes('<past_experience>') ? 'plan' : user.includes('<proposed_decision>') ? 'reflect' : system.includes('follow-up investigation round') ? 'followUp' : system.includes('independent judge') ? 'judge' : 'decision');
const phasesSeen = new Set();
let phaseOverride = {};   // fix round 2: per-test replies (reflection revision, judge overturn)
const llm = {
  enabled: true,
  complete: vi.fn(async (system, user) => { prompts.push(`${system}\n${user}`); const ph = phaseOf(system, user); phasesSeen.add(ph); return { content: phaseOverride[ph] ?? PHASE[ph] ?? reply }; }),
  completeWithJsonRetry: vi.fn(async (system, user) => { prompts.push(`${system}\n${user}`); phasesSeen.add('replan'); return { actions: [{ tool: 'detect_3ds_bypass', params: {} }, { tool: 'unknown_replan_tool', params: {} }] }; })
};
vi.mock('../../../agents/core/llm-client.js', async (importOriginal) => ({ ...(await importOriginal()), getLLMClient: () => llm }));

const { PaymentRiskAgent, getPaymentRiskAgent } = await import('../../../agents/specialized/payment-risk-agent.js');
const { PaymentsGreyReviewAgent, getPaymentsGreyReviewAgent } = await import('../agent/grey-review-agent.js');
const { BOUNDED_TOOL_NAMES } = await import('../agent/bounded-tools.js');
const { buildReviewContext, reviewInput, runWithReview, PAYMENTS_GREY_REVIEW_TYPE, amountBand, accountAgeBand } = await import('../agent/review-context.js');
const { CheckoutStore, ScoreStore } = await import('../stores.js');
const { runPrivate } = await import('../../../agents/core/private-scope.js');
const { setSafetyRuntime } = await import('../../../agents/core/safety/index.js');
const { AGENT_MANIFESTS } = await import('../../../agents/core/safety/containment/capability-manifest.js');
const { findPanLike, luhnValid, normalizeForScan, PAN_RUN_RE } = await import('../../../agents/core/payment-risk/pan-guard.js');
const { getThresholdManager } = await import('../../../agents/core/threshold-manager.js');
const { getConfidenceCalibrator } = await import('../../../agents/core/confidence-calibrator.js');
const { getOutcomeSimulator } = await import('../../../agents/core/outcome-simulator.js');
const { getPlatformIntegrator } = await import('../../../agents/core/platform-integrator.js');
const { getAgentMessenger } = await import('../../../agents/core/agent-messenger.js');
const { getAgentRateLimiter } = await import('../../../agents/core/agent-rate-limiter.js');
const { GREY_REVIEW_RATE_LIMIT_KEY, ACTIVE_LEARNING_TOPICS } = await import('../agent/grey-review-agent.js');
const { getActiveLearningManager } = await import('../../../agents/core/active-learning.js');
const { getReasoningCheckpoint } = await import('../../../agents/core/reasoning-checkpoint.js');
const { getPolicyEngine } = await import('../../../agents/core/policy-engine.js');
const checkpointSave = vi.spyOn(getReasoningCheckpoint(), 'save').mockImplementation(async () => {});
const checkpointClear = vi.spyOn(getReasoningCheckpoint(), 'clear').mockImplementation(async () => {});
// Every topic the process ActiveLearningManager subscribes to (active-learning.js start()); each becomes a live `cases` row.
const AL_TOPICS = ['agent:decision:complete', 'agent:policy:override', 'agent:reflection:revision', 'agent:eval:regression', 'agent:judge:overturn', 'agent:citation:downgrade'];
const caseInserts = () => dbInsert.mock.calls.filter(([table]) => table === 'cases');
// Live, shared learning state (fix round 1): spied with no-op bodies (no DB write, no timer); a review must call none.
const LIVE = {
  recordOutcome: vi.spyOn(getThresholdManager(), 'recordOutcome').mockImplementation(() => {}),
  recordPrediction: vi.spyOn(getConfidenceCalibrator(), 'recordPrediction').mockImplementation(() => {}),
  scheduleOutcome: vi.spyOn(getOutcomeSimulator(), 'scheduleOutcome').mockImplementation(() => null),
  enrich: vi.spyOn(getPlatformIntegrator(), 'enrich').mockImplementation(async () => ({ enrichedRiskFactors: [{ factor: 'RULE_X', severity: 'HIGH', score: 20 }], triggeredRules: [], mlScore: null, platformLatencyMs: 0 }))
};
/** Prompts may legitimately carry 13-digit epoch values (findPanLike rejects any 13+ digit run by design), so each prompt is
 *  scanned the way the repository no-PAN test scans files: no Luhn-valid 13-19 digit run, and no run longer than 19. The
 *  agent input and every tool result get the strict findPanLike. */
const panRuns = (text) => [...normalizeForScan(text).matchAll(PAN_RUN_RE)].map(m => m[0].replace(/[ -]/g, '')).filter(d => d.length > 19 || luhnValid(d));

const ID = Object.freeze({ checkoutId: 'CHK-PRIVTEST-000042', eventId: 'PCE-PRIVTEST-000042', buyerId: 'BYR-QWERTYUIOP', merchantId: 'SLR-MERCHPRIV', cardToken: 'ctok_' + 'qwertyui'.repeat(3), cardFingerprint: 'cfp_' + 'k'.repeat(32), deviceKey: 'dvk_' + 'm'.repeat(32), ipKey: 'ipk_' + 'n'.repeat(32), billingHash: 'adr_' + 'o'.repeat(32), shippingHash: 'adr_' + 'p'.repeat(32), bin: '990007', last4: '8431', runId: 'PSIM-4242_20261210T1200' });
// last 4 ('8431') is not in the pattern: any 4-digit number in a prompt would match it; it never enters the context.
const LEAK_RE = new RegExp(['SLR-LEAKVEC01|BYR-LEAKKBXYZW', 'CHK-', 'BYR-', 'ctok_', 'cfp_', 'adr_', 'dvk_', 'ipk_', 'PSIM-', 'SLR-', 'PCE-', 'PIE-', 'PAC-', 'PHD-', 'RE-PAY-', '\\b990007\\b', '\\b\\d{1,3}(\\.\\d{1,3}){3}\\b'].join('|'));

async function world() {
  const db = fakeQueryDb();
  await db.insert('pay_checkouts', 'checkout_id', ID.checkoutId, { ...ID, ts: '2026-12-10T12:00:00.000Z', simulated: true, accountCreatedAt: '2026-12-01T00:00:00.000Z', accountCountry: 'US', amount: 129.5, currency: 'USD', itemCount: 1, resaleClass: 'high', channel: 'web', cardBrand: 'synthetic', cardType: 'prepaid', cardCountry: 'GB', ipCountry: 'US', networkType: 'vpn', billingCountry: 'US', shippingCountry: 'GB', issuer: null });
  await db.insert('pay_scores', 'checkout_id', ID.checkoutId, { checkoutId: ID.checkoutId, ts: '2026-12-10T12:00:00.000Z', runId: ID.runId, simulated: true, merchantId: ID.merchantId, value: 48, band: 'grey', factors: [{ feature: 'device_cards_h24', points: 20 }, { feature: 'ship_bill_mismatch', points: 12 }, { feature: 'not_a_feature', points: 1 }], weightsVersion: 'pay-weights-v0' });
  return db;
}
const RAW = { device_cards_h24: 4, small_device_h1: 3, bin_small_m15: 2, card_devices_d7: 3, card_velocity_h1: 1, declines_card_h24: 0, three_ds_failed_card_d7: 2, bin_ip_country: 'mismatch', ship_bill_mismatch: 'cross_border', card_type: 'prepaid', deviceKey: ID.deviceKey };
const ctxFor = async (db) => buildReviewContext({ checkouts: new CheckoutStore({ getDb: () => db }), scores: new ScoreStore({ getDb: () => db }), checkoutId: ID.checkoutId, raw: RAW });
const settle = () => new Promise(r => setTimeout(r, 30));
const clearMocks = (fns) => fns.forEach(f => f.mockClear());

// A fixed wall clock (Date only; timers stay real) so ids and timestamps inside prompts are deterministic; the precondition
// keeps the prompt scan meaningful (verified while writing: its epoch value is not Luhn-valid; asserted in beforeEach).
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-10T12:00:05.000Z'));
  expect(luhnValid(String(Date.now()))).toBe(false);
  bus.length = 0; prompts.length = 0; phasesSeen.clear(); phaseOverride = {}; getAll.mockClear(); dbInsert.mockClear(); checkpointSave.mockClear(); checkpointClear.mockClear(); clearMocks([...SHARED_READS(), ...SHARED_WRITES(), ...Object.values(LIVE)]); reply = '{"action":"CHALLENGE","confidence":0.6,"reason":"grey"}'; setSafetyRuntime(null);
});
afterEach(() => { setSafetyRuntime(null); vi.useRealTimers(); });

describe('review context and input (ruling 13)', () => {
  it('two bounded reads; vocabulary values and buckets only; null unless the committed checkout is grey', async () => {
    const db = await world();
    const ctx = await ctxFor(db);
    expect(ctx).toMatchObject({ score: 48, band: 'grey', factors: ['device_cards_h24', 'ship_bill_mismatch'], amountBand: '100_to_500', resaleClass: 'high', cardType: 'prepaid', networkType: 'vpn', shipKind: 'cross_border', accountAgeBand: '1_to_30d', channel: 'web' });
    expect(ctx.counts).toEqual({ card_velocity_h1: 1, card_devices_d7: 3, device_cards_h24: 4, ip_cards_h1: null, bin_small_m15: 2, small_device_h1: 3, declines_device_h24: null, declines_card_h24: 0, three_ds_failed_card_d7: 2, ship_accounts_d30: null, bin_ip_country: 'mismatch', ship_bill_mismatch: 'cross_border', card_type: 'prepaid' });
    expect(db.calls.filter(c => c.op !== 'insert').map(c => c.op)).toEqual(['getById', 'getById']);
    const input = reviewInput(ctx);
    expect(Object.keys(input).sort()).toEqual(['accountAgeBand', 'amountBand', 'band', 'cardType', 'channel', 'factors', 'networkType', 'resaleClass', 'score', 'shipKind', 'type']);
    expect(input.type).toBe(PAYMENTS_GREY_REVIEW_TYPE);
    expect(JSON.stringify(input)).not.toMatch(LEAK_RE);
    expect(findPanLike(input)).toBeNull();
    await db.insert('pay_scores', 'checkout_id', ID.checkoutId, { checkoutId: ID.checkoutId, value: 70, band: 'high' });
    expect(await ctxFor(db)).toBeNull();
    expect(await buildReviewContext({ checkouts: new CheckoutStore({ getDb: () => fakeQueryDb() }), scores: new ScoreStore({ getDb: () => fakeQueryDb() }), checkoutId: 'CHK-NONE-000001', raw: RAW })).toBeNull();
  });
  it('buckets', () => {
    expect([1, 5, 24.99, 25, 99, 100, 499, 500, NaN].map(amountBand)).toEqual(['under_5', '5_to_25', '5_to_25', '25_to_100', '25_to_100', '100_to_500', '100_to_500', '500_plus', null]);
    expect([0, 1, 29, 30, 364, 365, null].map(accountAgeBand)).toEqual(['under_1d', '1_to_30d', '1_to_30d', '30_to_365d', '30_to_365d', '365d_plus', null]);
  });
});

describe('PaymentsGreyReviewAgent (ruling 12)', () => {
  it('non-vacuity (A1): a plain PaymentRiskAgent under the same mocks puts every seeded channel into its prompts', async () => {
    const plain = new PaymentRiskAgent();
    plain.evalTracker = { evaluateDecision: vi.fn(async () => null) };
    const ctx = await ctxFor(await world());
    await runPrivate(() => plain.reason(reviewInput(ctx), { input: reviewInput(ctx) }));
    await settle();
    const all = prompts.join('\n');
    for (const m of [MARK.vector, 'BYR-LEAKKBXYZW', MARK.kb, MARK.shortTerm, MARK.longTerm, MARK.pattern]) expect(all, m).toContain(m);
    expect(panRuns(all).length).toBeGreaterThan(0);                                   // the seeded PAN reached a plain prompt
    expect(contextEngine.assembleContext).toHaveBeenCalled();                          // the shared context engine is consulted
    // fix round 1 non-vacuity: the plain agent schedules a simulated outcome, enriches, learns a pattern and discovers a tool
    expect(LIVE.scheduleOutcome).toHaveBeenCalled();
    expect(LIVE.enrich).toHaveBeenCalled();
    expect(discovery.discoverTools).toHaveBeenCalledWith('lookup_account_history');
    expect(plain.tools.has('lookup_account_history')).toBe(true);
    expect(['think', 'plan', 'reflect', 'followUp'].every(ph => phasesSeen.has(ph))).toBe(true);
  });
  it('relevant memory (A1): in-process, long-term and temporal memory are never read, even for an entity-keyed input', async () => {
    const probe = { entityId: 'SLR-LEAKENTITY', summary: 'x' };
    const plain = new PaymentRiskAgent();
    await plain._ensureServicesInit();
    plain.memory.shortTerm.push({ summary: `seller ${MARK.shortTerm}` });
    const leaked = JSON.stringify(await plain.retrieveRelevantMemory(probe));
    for (const m of [MARK.longTerm, MARK.temporal]) expect(leaked).toContain(m);           // non-vacuity: the plain agent reads them
    clearMocks(SHARED_READS());
    const adapter = new PaymentsGreyReviewAgent();
    await adapter._ensureServicesInit();
    adapter.memory.shortTerm.push({ summary: `seller ${MARK.shortTerm}` });
    expect(await adapter.retrieveRelevantMemory(probe)).toEqual({ recent: [], learned: [], temporal: [] });
    expect(await adapter.memoryStore.queryLongTerm('PAYMENT_RISK', 'q', 3)).toEqual([]);
    expect(await adapter.memoryStore.getShortTerm('PAYMENT_RISK', 's')).toEqual([]);
    await adapter.memoryStore.saveLongTerm('PAYMENT_RISK', 'insight', { x: 1 }, 0.5);
    await adapter.memoryStore.consolidatePatterns('PAYMENT_RISK', []);
    expect(await adapter.dualRetrieve('q', 'fraud')).toEqual([]);
    expect(adapter.checkPatterns(probe)).toEqual({ matches: [] });
    expect(await adapter.contextEngine.assembleContext('PAYMENT_RISK', probe, {})).toEqual({});
    for (const f of [...SHARED_READS(), ...SHARED_WRITES()]) expect(f).not.toHaveBeenCalled();
  });
  it('wraps the unmodified agent: same seven manifest tools, bounded handlers on the adapter only, separate singleton', () => {
    const adapter = new PaymentsGreyReviewAgent();
    const original = new PaymentRiskAgent();
    expect([...adapter.tools.keys()].sort()).toEqual([...AGENT_MANIFESTS.PAYMENT_RISK.allowedTools].sort());
    expect([...BOUNDED_TOOL_NAMES].sort()).toEqual([...AGENT_MANIFESTS.PAYMENT_RISK.allowedTools].sort());
    for (const n of BOUNDED_TOOL_NAMES) expect(adapter.tools.get(n).handler).not.toBe(original.tools.get(n).handler);
    expect(adapter.agentId).toBe('PAYMENT_RISK');
    expect(getPaymentsGreyReviewAgent()).toBe(getPaymentsGreyReviewAgent());
    expect(getPaymentsGreyReviewAgent()).not.toBe(getPaymentRiskAgent());
  });
  it('bounded tools answer from the review context only, in the legacy shapes, with no ids; outside a review they fail softly', async () => {
    const adapter = new PaymentsGreyReviewAgent();
    const ctx = await ctxFor(await world());
    const out = await runWithReview(ctx, async () => Object.fromEntries(await Promise.all(BOUNDED_TOOL_NAMES.map(async n => [n, await adapter.tools.get(n).handler({ sellerId: 'SLR-INJECTED' })]))));
    expect(out.detect_card_testing.data).toMatchObject({ microTransactions: 3, uniqueCards: 4, cardTestingDetected: true, aggressiveProbing: false });
    expect(out.detect_3ds_bypass.data).toMatchObject({ repeatedFailures: true, bypassAttempted: false });
    expect(out.check_virtual_card_velocity.data).toMatchObject({ predominantlyVirtual: true });
    expect(out.check_stolen_card_velocity.data).toMatchObject({ multipleCards: true, geoMismatch: true, stolenCardPattern: true });
    expect(out.search_knowledge_base).toEqual({ success: true, data: { results: [], count: 0 } });
    expect(JSON.stringify(out)).not.toMatch(LEAK_RE);
    expect(getAll.mock.calls.filter(([table]) => table === 'transactions')).toEqual([]);   // no legacy 10,000-row scan (memory-store reads are base-agent's)
    for (const f of SHARED_READS()) expect(f).not.toHaveBeenCalled();
    expect(await adapter.tools.get('detect_bin_attack').handler({})).toEqual({ success: false, error: 'no_review_context' });
  });
  it.each([['CHALLENGE'], ['BLOCK']])('a full review (%s): every prompt passes the PAN guard and the identity scan; whitelisted events; no KB/vector write', async (action) => {
    reply = `{"action":"${action}","confidence":0.7,"reason":"grey"}`;
    const adapter = new PaymentsGreyReviewAgent();
    adapter.evalTracker = { evaluateDecision: vi.fn(async () => null) };
    const ctx = await ctxFor(await world());
    const res = await runPrivate(() => runWithReview(ctx, () => adapter.review(reviewInput(ctx))));
    await settle();
    expect(prompts.length).toBeGreaterThan(0);
    expect(prompts.join('\n')).toContain('device_cards_h24');                         // non-vacuous: the features reached the model
    for (const p of prompts) { expect(panRuns(p)).toEqual([]); expect(p).not.toMatch(LEAK_RE); }
    for (const m of Object.values(MARK)) expect(prompts.join('\n')).not.toContain(m);
    expect(findPanLike(reviewInput(ctx))).toBeNull();
    for (const a of res.actions) expect(findPanLike(a.result ?? null)).toBeNull();
    expect(res.actions.map(a => a.action.type).every(t => BOUNDED_TOOL_NAMES.includes(t))).toBe(true);
    const events = bus.filter(e => e.type.startsWith('agent:'));
    expect(events.length).toBeGreaterThan(3);
    expect(events.every(e => e.data.mode === PAYMENTS_GREY_REVIEW_TYPE && !('correlationId' in e.data) && !('input' in e.data))).toBe(true);
    expect(JSON.stringify(bus)).not.toMatch(LEAK_RE);
    expect(getAll.mock.calls.filter(([table]) => table === 'transactions')).toEqual([]);   // no legacy 10,000-row scan (memory-store reads are base-agent's)
    for (const f of SHARED_READS()) expect(f).not.toHaveBeenCalled();                  // A1: no other agent's data was read
    for (const f of SHARED_WRITES()) expect(f).not.toHaveBeenCalled();                 // nor any shared memory / KB / vector / pattern write, nor discovery
    expect(adapter.evalTracker.evaluateDecision).not.toHaveBeenCalled();             // private scope skips the paid eval service
    // M-4: THINK, PLAN (with an unknown tool), REFLECT and the follow-up round took their LLM branches; the scans above covered them
    expect(['think', 'plan', 'reflect', 'followUp', 'decision'].every(ph => phasesSeen.has(ph))).toBe(true);
    expect(res.reasoning[0].llmEnhanced).toBe(true);
    expect(res.reasoning[1].plan.llmEnhanced).toBe(true);
    expect(res.actions.some(a => a.investigationRound === 1)).toBe(true);
    expect([...adapter.tools.keys()].sort()).toEqual([...BOUNDED_TOOL_NAMES].sort());   // M-2: nothing discovered or registered
    // I-1 / I-4: no simulated outcome, no threshold / calibrator write, no platform enrichment (no score change)
    for (const f of Object.values(LIVE)) expect(f).not.toHaveBeenCalled();
    expect(res.result._platformSignals).toBeUndefined();
  });
  it('re-plan (M-4): a review whose tools all fail softly re-plans without discovery, leaks or shared writes', async () => {
    const adapter = new PaymentsGreyReviewAgent();
    adapter.evalTracker = { evaluateDecision: vi.fn(async () => null) };
    const ctx = await ctxFor(await world());
    const res = await runPrivate(() => adapter.review(reviewInput(ctx)));            // no runWithReview: every bounded tool answers no_review_context
    await settle();
    expect(phasesSeen.has('replan')).toBe(true);
    expect(res.actions.some(a => a.replanned)).toBe(true);
    for (const p of prompts) { expect(panRuns(p)).toEqual([]); expect(p).not.toMatch(LEAK_RE); }
    for (const f of [...SHARED_READS(), ...SHARED_WRITES(), ...Object.values(LIVE)]) expect(f).not.toHaveBeenCalled();
    expect([...adapter.tools.keys()].sort()).toEqual([...BOUNDED_TOOL_NAMES].sort());
  });
  it('outcomes (I-1): a delivered PAYMENT_RISK outcome reaches the live agent\'s handler but not the adapter\'s', async () => {
    const outcome = { agentId: 'PAYMENT_RISK', decisionId: 'DEC-PAYMENT_RISK-X', originalDecision: { action: 'BLOCK', riskScore: 70, confidence: 0.7 }, outcome: 'false_positive', wasCorrect: false };
    const handlersOf = async (make) => { const before = subs.length; const agent = make(); await agent._ensureServicesInit(); return subs.slice(before).filter(([t]) => t === 'agent:outcome:received').map(([, cb]) => cb); };
    const live = await handlersOf(() => new PaymentRiskAgent());
    expect(live.length).toBe(1);
    live[0](outcome);
    await settle();
    expect(LIVE.recordOutcome).toHaveBeenCalledWith('PAYMENT_RISK', 'BLOCK', 'false_positive', 70);   // non-vacuity: the live handler learns
    expect(LIVE.recordPrediction).toHaveBeenCalled();
    expect(memoryBackend.saveLongTerm).toHaveBeenCalled();
    clearMocks([...Object.values(LIVE), ...SHARED_WRITES()]);
    const grey = await handlersOf(() => new PaymentsGreyReviewAgent());
    expect(grey.length).toBe(1);
    grey[0](outcome);
    await settle();
    for (const f of [...Object.values(LIVE), ...SHARED_WRITES()]) expect(f).not.toHaveBeenCalled();
  });
  it('messenger (I-2): constructing the adapter leaves the live PAYMENT_RISK route in place and answers no message', async () => {
    const messenger = getAgentMessenger();
    const prior = messenger.subscribers.get('PAYMENT_RISK');
    const sentinel = () => 'live';
    messenger.register('PAYMENT_RISK', sentinel);
    try {
      const adapter = new PaymentsGreyReviewAgent();
      getPaymentsGreyReviewAgent();
      expect(messenger.subscribers.get('PAYMENT_RISK')).toBe(sentinel);
      expect(await adapter.handleMessage({ content: { sellerId: 'SLR-X' } })).toEqual({ success: false, error: 'grey_review_only' });
      expect(await adapter.messenger.send({ to: 'X' })).toEqual({ success: false, error: 'grey_review_only' });
      new PaymentRiskAgent();                                                           // non-vacuity: a plain construction takes the route
      expect(messenger.subscribers.get('PAYMENT_RISK')).not.toBe(sentinel);
    } finally {
      if (prior) messenger.subscribers.set('PAYMENT_RISK', prior); else messenger.subscribers.delete('PAYMENT_RISK');
    }
  });
  it('tools (M-2): after construction no tool can be registered, discovered or not', () => {
    const adapter = new PaymentsGreyReviewAgent();
    adapter.registerTool('lookup_account_history', 'x', async () => ({}));
    adapter.registerTool('detect_card_testing', 'replaced', async () => ({}));
    expect([...adapter.tools.keys()].sort()).toEqual([...BOUNDED_TOOL_NAMES].sort());
    expect(adapter.tools.get('detect_card_testing').description).not.toBe('replaced');
    expect(adapter.allowToolDiscovery).toBe(false);
    // I-3: learning from a result writes the shared pattern memory for a plain agent, never for the adapter
    const blocked = { success: true, recommendation: { action: 'BLOCK' }, confidence: 0.9 };
    new PaymentRiskAgent().learnFromResult({ type: 'x' }, blocked);
    expect(patternMemory.learnPattern).toHaveBeenCalledTimes(1);                       // non-vacuity
    patternMemory.learnPattern.mockClear();
    adapter.learnFromResult({ type: 'x' }, blocked);
    adapter.updateMemory({ timestamp: 't', actions: [], result: blocked });
    expect(patternMemory.learnPattern).not.toHaveBeenCalled();
    expect(adapter.patternMemory).not.toBe(patternMemory);                             // and the shared pattern memory is not even held
    expect(adapter.skipPlatformEnrich).toBe(true);
  });
  it('rate limit (M-5): reviews use their own window, not the live PAYMENT_RISK one', async () => {
    const limiter = getAgentRateLimiter();
    const adapter = new PaymentsGreyReviewAgent();
    adapter.evalTracker = { evaluateDecision: vi.fn(async () => null) };
    const ctx = await ctxFor(await world());
    limiter.windows.delete('PAYMENT_RISK');
    limiter.windows.delete(GREY_REVIEW_RATE_LIMIT_KEY);
    try {
      for (let i = 0; i < limiter.limits.decisionsPerMinute; i++) limiter.checkLimit('PAYMENT_RISK', 'decision');   // the live window is full
      const liveBefore = limiter.getAgentUsage('PAYMENT_RISK').minuteCount;
      const res = await runPrivate(() => runWithReview(ctx, () => adapter.review(reviewInput(ctx))));
      await settle();
      expect(res.result?._rateLimited).toBeUndefined();
      expect(limiter.getAgentUsage('PAYMENT_RISK').minuteCount).toBe(liveBefore);
      expect(limiter.getAgentUsage(GREY_REVIEW_RATE_LIMIT_KEY).minuteCount).toBe(1);
    } finally {
      limiter.windows.delete('PAYMENT_RISK');
      limiter.windows.delete(GREY_REVIEW_RATE_LIMIT_KEY);
    }
  });
  it('active learning (I-5): the adapter publishes none of the topics that open live cases; a plain agent does', async () => {
    const manager = getActiveLearningManager();
    manager.start();
    expect(subs.filter(([t]) => AL_TOPICS.includes(t)).length).toBe(AL_TOPICS.length);   // the real manager listens
    expect([...ACTIVE_LEARNING_TOPICS].sort()).toEqual([...AL_TOPICS].sort());
    const adapter = new PaymentsGreyReviewAgent();
    adapter.evalTracker = { evaluateDecision: vi.fn(async () => null) };
    for (const t of AL_TOPICS) adapter.emitEvent(t, { agentId: 'PAYMENT_RISK', originalAction: 'CHALLENGE', enforcedAction: 'REVIEW', revisedAction: 'BLOCK', confidence: 0.1 });
    const ctx = await ctxFor(await world());
    // run 1: REFLECT revises CHALLENGE to BLOCK at 0.9, so the judge runs and overturns (reflection revision + judge overturn)
    phaseOverride = { reflect: JSON.stringify({ shouldRevise: true, revisedAction: 'BLOCK', revisedConfidence: 0.9, concerns: ['x'], contraArgument: 'x' }), judge: JSON.stringify({ quality: 0.2, recommendation: 'overturn', issues: ['x'], reasoning: 'x' }) };
    await runPrivate(() => runWithReview(ctx, () => adapter.review(reviewInput(ctx))));
    // run 2: the policy engine overrides the decision (policy override)
    const override = { allowed: false, enforcedDecision: { action: 'REVIEW', confidence: 0.5 }, originalDecision: { action: 'BLOCK' }, violations: [{ policyId: 'POL-TEST' }], flags: [] };
    const enforce = vi.spyOn(getPolicyEngine(), 'enforce').mockImplementation(() => override);
    try {
      await runPrivate(() => runWithReview(ctx, () => adapter.review(reviewInput(ctx))));
      await settle();
      expect(phasesSeen.has('judge')).toBe(true);
      expect(enforce).toHaveBeenCalled();
      expect(bus.filter(e => AL_TOPICS.includes(e.type))).toEqual([]);
      expect(caseInserts()).toEqual([]);
      expect(bus.filter(e => e.type === 'active_learning:case_created')).toEqual([]);
      // non-vacuity: a plain agent under the same stubs opens cases through the same manager
      const plain = new PaymentRiskAgent();
      plain.evalTracker = { evaluateDecision: vi.fn(async () => null) };
      await runPrivate(() => plain.reason(reviewInput(ctx), { input: reviewInput(ctx) }));
      await settle();
      const topics = new Set(bus.filter(e => AL_TOPICS.includes(e.type)).map(e => e.type));
      expect(topics.has('agent:reflection:revision')).toBe(true);
      expect(topics.has('agent:policy:override')).toBe(true);
      expect(caseInserts().length).toBeGreaterThan(0);
    } finally {
      enforce.mockRestore();
    }
  });
  it('reasoning checkpoints (M-6): a review writes none; a plain agent does', async () => {
    const adapter = new PaymentsGreyReviewAgent();
    adapter.evalTracker = { evaluateDecision: vi.fn(async () => null) };
    const ctx = await ctxFor(await world());
    await runPrivate(() => runWithReview(ctx, () => adapter.review(reviewInput(ctx))));
    await settle();
    expect(checkpointSave).not.toHaveBeenCalled();
    expect(checkpointClear).not.toHaveBeenCalled();
    const plain = new PaymentRiskAgent();
    plain.evalTracker = { evaluateDecision: vi.fn(async () => null) };
    await runPrivate(() => plain.reason(reviewInput(ctx), { input: reviewInput(ctx) }));
    expect(checkpointSave).toHaveBeenCalled();
  });
});
