// Live-verification fix (P2): every live grey review stored verdict null with riskFactors []. Both root causes are proven
// here through the REAL PaymentsGreyReviewAgent / PaymentRiskAgent reasoning loop (think, plan, act over the bounded tools,
// observe + analyzeEvidence, reflect, the real policy engine) with only the LLM stubbed (realistic structured replies).
//  1. The shared confidence calibrator (live buckets: observed accuracy <= 0.2 in every bucket, >= 20 samples each) pulls
//     every calibrated confidence below 0.3, so the policy engine's hard rule POL-004 (low-confidence-escalate) overrides
//     every decision to REVIEW. The reviewer now records the agent's own action truthfully with a code-only escalation
//     marker, and an escalated review never raises the band.
//  2. The LLM planner picks a subset of the tools; a grey checkout's signals live mostly in check_stolen_card_velocity
//     (country mismatch) and check_virtual_card_velocity (prepaid), which a plausible plan omits. The adapter now always
//     runs the five deterministic detectors (free, in-memory), so the agent's existing factor logic sees every signal.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { ACTIONS_V1 } from './helpers/actions-v1.js';

const bus = [];
vi.mock('../../../gateway/websocket/event-bus.js', () => ({ getEventBus: () => ({ publish: (type, data) => { bus.push({ type, data }); }, subscribe: () => () => {} }) }));
vi.mock('../../../shared/common/database.js', async (importOriginal) => ({ ...(await importOriginal()), db_ops: { getAll: async () => [], getById: async () => null, query: async () => [], insert: async () => ({}), update: async () => ({}), count: async () => 0 } }));
vi.mock('../../../agents/core/knowledge-base.js', () => ({ getKnowledgeBase: () => ({ addKnowledge: () => {}, searchKnowledge: () => [] }), default: {} }));
vi.mock('../../../agents/core/vector-backend.js', () => ({ vectorIngest: async () => {}, vectorSearch: async () => [] }));
const memoryBackend = { getShortTerm: async () => [], queryLongTerm: async () => [], saveShortTerm: async () => {}, saveLongTerm: async () => {}, saveEpisode: async () => {}, consolidatePatterns: async () => {} };
vi.mock('../../../agents/core/memory-factory.js', async (importOriginal) => ({ ...(await importOriginal()), getMemoryBackend: async () => memoryBackend }));
vi.mock('../../../agents/core/temporal-factory.js', async (importOriginal) => ({ ...(await importOriginal()), getTemporalMemory: async () => ({ queryTemporalHistory: async () => [], saveTemporalFact: async () => {} }) }));
vi.mock('../../../agents/core/tool-discovery.js', async (importOriginal) => ({ ...(await importOriginal()), getToolDiscovery: () => ({ discoverTools: async () => [] }) }));

// Realistic structured replies. The PLAN reply is a plausible gpt-4o-mini plan: five tools (the live evidence count), two of
// them the no-op retrieval tools, and neither detector that carries this checkout's signals.
const LLM_PLAN = Object.freeze([
  { tool: 'detect_card_testing', params: {}, rationale: 'small-amount probing on the device' },
  { tool: 'detect_bin_attack', params: {}, rationale: 'BIN-level enumeration' },
  { tool: 'detect_3ds_bypass', params: {}, rationale: 'authentication failures' },
  { tool: 'search_knowledge_base', params: { query: 'grey checkout' }, rationale: 'similar cases' },
  { tool: 'retrieve_memory', params: { context: 'payment risk' }, rationale: 'learned patterns' }
]);
const PHASE = Object.freeze({
  think: JSON.stringify({ understanding: 'grey-zone checkout with a country mismatch and a prepaid card', key_risks: ['bin_ip_country', 'card_type'], confidence: 0.6, suggested_approach: 'run the payment detectors' }),
  plan: JSON.stringify({ goal: 'assess the grey checkout', reasoning: 'probing, enumeration and 3DS first', actions: LLM_PLAN }),
  reflect: JSON.stringify({ shouldRevise: false, revisedAction: null, concerns: [], contraArgument: 'No significant concerns found.', reflectionConfidence: 0.7 }),
  followUp: JSON.stringify({ actions: [] }),
  decision: JSON.stringify({ action: 'BLOCK', confidence: 0.85, reason: 'country mismatch with a prepaid card on a grey checkout' })
});
const phaseOf = (system, user) => (user.includes('<recent_activity>') ? 'think' : user.includes('<past_experience>') ? 'plan' : user.includes('<proposed_decision>') ? 'reflect' : system.includes('follow-up investigation round') ? 'followUp' : system.includes('independent judge') ? 'judge' : 'decision');
const phases = [];
const PHASE_OVERRIDE = {};
const llm = {
  enabled: true,
  complete: vi.fn(async (system, user) => { const ph = phaseOf(system, user); phases.push(ph); return { content: PHASE_OVERRIDE[ph] ?? PHASE[ph] ?? PHASE.decision }; }),
  completeWithJsonRetry: vi.fn(async () => { phases.push('replan'); return { actions: [] }; })
};
vi.mock('../../../agents/core/llm-client.js', async (importOriginal) => ({ ...(await importOriginal()), getLLMClient: () => llm }));

const { getCostTracker } = await import('../../../agents/core/cost-tracker.js');
clearInterval(getCostTracker().flushInterval);
const { PaymentRiskAgent } = await import('../../../agents/specialized/payment-risk-agent.js');
const { PaymentsGreyReviewAgent, getPaymentsGreyReviewAgent, ACTIVE_LEARNING_TOPICS, DETECTOR_TOOL_NAMES } = await import('../agent/grey-review-agent.js');
const { createPaymentsReviewer, verdictOf, reviewOutcome, GREY_REVIEW_JUDGE } = await import('../review.js');
const { buildReviewContext, reviewInput, runWithReview } = await import('../agent/review-context.js');
const { CheckoutStore, ScoreStore } = await import('../stores.js');
const { createPaymentsPrevention } = await import('../prevention.js');
const { PAYMENTS_POLICIES } = await import('../policies/payments-pack.js');
const { runPrivate } = await import('../../../agents/core/private-scope.js');
const { setSafetyRuntime } = await import('../../../agents/core/safety/index.js');
const { getConfidenceCalibrator } = await import('../../../agents/core/confidence-calibrator.js');
const { getReasoningCheckpoint } = await import('../../../agents/core/reasoning-checkpoint.js');
vi.spyOn(getReasoningCheckpoint(), 'save').mockImplementation(async () => {});
vi.spyOn(getReasoningCheckpoint(), 'clear').mockImplementation(async () => {});
const recordPrediction = vi.spyOn(getConfidenceCalibrator(), 'recordPrediction').mockImplementation(() => {});

// The live agent_calibration buckets (read-only probe, 2026-12-16): every bucket has >= 20 samples, so the calibrated
// confidence is the observed accuracy (0.0134 .. 0.2), below POL-004's 0.3 floor for ANY raw confidence.
const LIVE_BUCKETS = Object.freeze([[1266, 17], [1606, 48], [317, 19], [121, 4], [25, 5]]);
const calibrator = getConfidenceCalibrator();
const setBuckets = (pairs) => { calibrator.buckets = pairs.map(([predictionCount, correctCount]) => ({ predictionCount, correctCount })); };

const CHK = 'CHK-LIVEFIX-000001';
const SCORE = { checkoutId: CHK, ts: '2026-12-10T12:00:00.000Z', runId: 'PSIM-LIVEFIX', simulated: true, merchantId: 'SLR-LIVEFIX', value: 36, band: 'grey', floors: [], factors: [{ feature: 'ship_bill_mismatch', points: 12 }, { feature: 'bin_ip_country', points: 10 }, { feature: 'card_type', points: 8 }], weightsVersion: 'pay-weights-v0', featuresVersion: 'pay-features-v1', bands: { greyFrom: 30, highFrom: 60, criticalFrom: 85 }, inputsUnavailable: [], truncated: [], computedMs: 1 };
const CHECKOUT = { checkoutId: CHK, eventId: 'PCE-LIVEFIX-000001', ts: '2026-12-10T12:00:00.000Z', runId: 'PSIM-LIVEFIX', simulated: true, accountCreatedAt: '2026-11-01T00:00:00.000Z', amount: 140, resaleClass: 'high', channel: 'web', cardType: 'prepaid', networkType: 'residential', issuer: null };
// A typical grey checkout from the calibration seeds (offline measurement: 63% of grey checkouts carry signals only in
// check_stolen_card_velocity): one device per card, no small-amount burst, a BIN/IP country mismatch, cross-border
// shipping and a prepaid card.
const RAW = Object.freeze({ card_velocity_h1: 0, card_devices_d7: 1, device_cards_h24: 1, ip_cards_h1: 1, bin_small_m15: 0, small_device_h1: 0, declines_device_h24: 0, declines_card_h24: 0, three_ds_failed_card_d7: 0, ship_accounts_d30: 1, bin_ip_country: 'mismatch', ship_bill_mismatch: 'cross_border', card_type: 'prepaid' });

async function world() {
  const db = fakeQueryDb();
  await db.insert('pay_scores', 'checkout_id', CHK, structuredClone(SCORE));
  await db.insert('pay_checkouts', 'checkout_id', CHK, structuredClone(CHECKOUT));
  return db;
}
const ctxFor = (db) => buildReviewContext({ checkouts: new CheckoutStore({ getDb: () => db }), scores: new ScoreStore({ getDb: () => db }), checkoutId: CHK, raw: RAW });
const reviewDirect = async (db) => { const ctx = await ctxFor(db); const agent = new PaymentsGreyReviewAgent(); agent.evalTracker = { evaluateDecision: async () => null }; agent.agentJudge = GREY_REVIEW_JUDGE; return runPrivate(() => runWithReview(ctx, () => agent.review(reviewInput(ctx)))); };
const reviewer = (db) => { const r = createPaymentsReviewer({ env: { PAYMENTS_AGENT_REVIEW: 'true' }, getDb: () => db, redisProvider: () => null, log: () => {} }); r.config = { ...r.config, lateReconcileMs: 0 }; return r; };
const reviewOnce = async (r) => { const settled = await new Promise((resolve) => r.enqueue({ checkoutId: CHK, runId: 'PSIM-LIVEFIX', raw: RAW }, resolve)); await r.current?.catch(() => {}); return settled; };
const shadow = { get: (id) => PAYMENTS_POLICIES.find(p => p.policyId === id) ?? null };
const actionsOf = (db) => [...(db.tables.get('pay_actions')?.values() || [])].map(x => (typeof x.data === 'string' ? JSON.parse(x.data) : x.data));
const AL = new Set(ACTIVE_LEARNING_TOPICS);

beforeEach(() => {
  bus.length = 0; phases.length = 0; llm.complete.mockClear(); recordPrediction.mockClear(); setSafetyRuntime(null);
  setBuckets([[0, 0], [0, 0], [0, 0], [0, 0], [0, 0]]);
  getPaymentsGreyReviewAgent().evalTracker = { evaluateDecision: async () => null };
});
afterEach(() => setBuckets([[0, 0], [0, 0], [0, 0], [0, 0], [0, 0]]));

describe('root cause 2: the grey checkout signals reach the real factor extraction', () => {
  it('a grey checkout with strong signals yields non-empty riskFactors and a non-null verdict, whatever tools the LLM planned', async () => {
    const res = await reviewDirect(await world());
    expect(phases).toContain('plan');                                   // the LLM plan branch ran (not the all-tools fallback)
    const planned = new Set(LLM_PLAN.map(a => a.tool));
    expect(planned.has('check_stolen_card_velocity') || planned.has('check_virtual_card_velocity')).toBe(false);
    const sources = res.result.evidence.map(e => e.source);
    for (const t of DETECTOR_TOOL_NAMES) expect(sources).toContain(t);   // every deterministic detector ran
    const factors = res.result.riskFactors.map(f => f.factor);
    expect(factors).toEqual(expect.arrayContaining(['GEO_MISMATCH', 'HIGH_VIRTUAL_RATIO']));
    expect(res.result.overallRisk.score).toBeGreaterThan(0);
    // non-vacuity: the agent's own analyzeEvidence over only the LLM-planned tools (the pre-fix evidence) finds nothing
    const llmOnly = res.result.evidence.filter(e => planned.has(e.source));
    expect(llmOnly.length).toBe(LLM_PLAN.length);
    expect(PaymentRiskAgent.prototype.analyzeEvidence(llmOnly)).toEqual([]);
    expect(verdictOf(res)).toBe('BLOCK');
    expect(res.result.policyOverride).toBeUndefined();
  });
  it('the planned actions keep the LLM order and rationale, add only missing detectors, and never exceed the 10-action guardrail', async () => {
    const agent = new PaymentsGreyReviewAgent();
    const many = Array.from({ length: 10 }, () => ({ tool: 'retrieve_memory', params: {} }));
    try {
      PHASE_OVERRIDE.plan = JSON.stringify({ goal: 'g', actions: many });
      const p = await agent.plan({ understanding: 'x' }, { input: { type: 'payments_grey_review' } });
      expect(p.actions.length).toBeLessThanOrEqual(10);
      for (const t of DETECTOR_TOOL_NAMES) expect(p.actions.map(a => a.type)).toContain(t);
    } finally { delete PHASE_OVERRIDE.plan; }
    const p2 = await agent.plan({ understanding: 'x' }, { input: { type: 'payments_grey_review' } });
    expect(p2.actions.slice(0, LLM_PLAN.length).map(a => [a.type, a.rationale])).toEqual(LLM_PLAN.map(a => [a.tool, a.rationale]));
    expect(p2.actions.slice(LLM_PLAN.length).map(a => a.type).sort()).toEqual(['check_stolen_card_velocity', 'check_virtual_card_velocity']);
  });
});

describe('root cause 1: the policy-engine escalation is recorded truthfully and never raises', () => {
  it('live calibrator buckets: POL-004 overrides the real decision to REVIEW; verdictOf reads the agent\'s own BLOCK', async () => {
    setBuckets(LIVE_BUCKETS);
    const res = await reviewDirect(await world());
    expect(res.result._rawConfidence).toBe(0.85);
    expect(res.result.confidence).toBeLessThan(0.3);                    // calibrated down by the shared calibrator
    expect(res.result.policyOverride).toBe(true);
    expect(res.result.decision).toBe('REVIEW');
    expect(res.result.recommendation).toMatchObject({ action: 'REVIEW', overriddenBy: ['POL-004'], escalated: true });
    expect(res.result.recommendation.originalAction).toMatchObject({ action: 'BLOCK' });   // the observe() decision object
    expect(res.result.riskFactors.length).toBeGreaterThan(0);
    expect(verdictOf(res)).toBe('BLOCK');
    expect(reviewOutcome(res)).toEqual({ verdict: 'BLOCK', escalated: true, overriddenBy: ['POL-004'] });
    expect(bus.filter(e => AL.has(e.type))).toEqual([]);                // A23 still holds on the escalation path
    expect(phases).not.toContain('judge');                              // REVIEW: no judge call (A22 unaffected)
  });
  it('through the real reviewer and prevention: verdict BLOCK + escalated marker stored, band stays grey, no agent_raise row', async () => {
    setBuckets(LIVE_BUCKETS);
    const db = await world();
    const settled = await reviewOnce(reviewer(db));
    expect(settled).toEqual({ status: 'done', verdict: 'BLOCK', escalated: true, overriddenBy: ['POL-004'] });
    const p = createPaymentsPrevention({ getDb: () => db, getRegistry: () => shadow, getControls: () => ({ isKillSwitchOn: () => false }), config: ACTIONS_V1, log: () => {} });
    await p.onCheckout({ checkout: CHECKOUT, score: SCORE, raw: RAW });
    const before = actionsOf(db).map(a => a.policyId).sort();
    const agent = await p.onReviewSettled(CHK, settled);
    expect(agent).toMatchObject({ status: 'done', verdict: 'BLOCK', escalated: true, overriddenBy: ['POL-004'], band: 'grey', raised: false });
    expect(actionsOf(db).map(a => a.policyId).sort()).toEqual(before);
    expect(actionsOf(db).some(a => a.basis === 'agent_raise')).toBe(false);
    expect(p.status()).toMatchObject({ agentStored: 1, agentRaised: 0 });
    // non-vacuity: the same verdict without the escalation marker raises (raise-only path intact)
    const db2 = await world();
    const p2 = createPaymentsPrevention({ getDb: () => db2, getRegistry: () => shadow, getControls: () => ({ isKillSwitchOn: () => false }), config: ACTIONS_V1, log: () => {} });
    await p2.onCheckout({ checkout: CHECKOUT, score: SCORE, raw: RAW });
    expect(await p2.onReviewSettled(CHK, { status: 'done', verdict: 'BLOCK' })).toMatchObject({ band: 'high', raised: true, escalated: false, overriddenBy: [] });
  });
  it('without the calibrator degradation the same review is not escalated and settles a plain verdict', async () => {
    const settled = await reviewOnce(reviewer(await world()));
    expect(settled).toEqual({ status: 'done', verdict: 'BLOCK' });
  });
});

describe('verdictOf / reviewOutcome on the real result shapes', () => {
  it('policy override with an object or string originalAction; other escalations; REVIEW without a marker is no verdict', () => {
    const pol = (originalAction, overriddenBy = ['POL-004']) => ({ result: { decision: 'REVIEW', policyOverride: true, recommendation: { action: 'REVIEW', originalAction, overriddenBy, escalated: true } } });
    expect(reviewOutcome(pol({ action: 'CHALLENGE', confidence: 0.7 }))).toEqual({ verdict: 'CHALLENGE', escalated: true, overriddenBy: ['POL-004'] });
    expect(reviewOutcome(pol('APPROVE'))).toEqual({ verdict: 'APPROVE', escalated: true, overriddenBy: ['POL-004'] });
    expect(reviewOutcome(pol('REJECT'))).toEqual({ verdict: null, escalated: true, overriddenBy: ['POL-004'] });
    expect(reviewOutcome(pol('BLOCK', ['POL-004', 'free text with CHK-X', 7]))).toEqual({ verdict: 'BLOCK', escalated: true, overriddenBy: ['POL-004'] });
    expect(reviewOutcome({ result: { decision: 'REVIEW', recommendation: { action: 'REVIEW', originalAction: 'BLOCK', citationDowngrade: true } } })).toEqual({ verdict: 'BLOCK', escalated: true, overriddenBy: ['citation_downgrade'] });
    expect(reviewOutcome({ result: { decision: 'REVIEW', recommendation: { action: 'REVIEW', originalAction: 'BLOCK', judgeOverturned: true } } })).toEqual({ verdict: 'BLOCK', escalated: true, overriddenBy: ['judge_overturn'] });
    expect(reviewOutcome({ result: { decision: { action: 'REVIEW', safetyOverride: true }, recommendation: { action: 'REVIEW', safetyOverride: true }, safetyOverride: { originalAction: 'BLOCK', reason: 'x' } } })).toEqual({ verdict: 'BLOCK', escalated: true, overriddenBy: ['safety_override'] });
    // the agent's own reflection revising to REVIEW is not an escalation: no verdict
    expect(reviewOutcome({ result: { decision: 'REVIEW', recommendation: { action: 'REVIEW', originalAction: 'BLOCK', revisedByReflection: true } } })).toEqual({ verdict: null, escalated: false, overriddenBy: [] });
    // plain shapes: observe()'s decision object and a string recommendation
    expect(reviewOutcome({ result: { decision: { action: 'CHALLENGE', confidence: 0.6 } } })).toEqual({ verdict: 'CHALLENGE', escalated: false, overriddenBy: [] });
    expect(verdictOf(pol({ action: 'BLOCK' }))).toBe('BLOCK');
    for (const bad of [null, {}, { result: null }, { result: { decision: 'REVIEW' } }]) expect(reviewOutcome(bad)).toEqual({ verdict: null, escalated: false, overriddenBy: [] });
  });
});
