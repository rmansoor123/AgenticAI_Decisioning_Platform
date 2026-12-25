// Amendments A22 and A23 through the real reviewer (createPaymentsReviewer, default agent loader) and the real adapter
// (PaymentsGreyReviewAgent over the unmodified PaymentRiskAgent reasoning loop). getLLMClient is mocked and recording; no
// call reaches a network. A22: the base agent's judge LLM call (on a confident BLOCK) never runs for a grey review, and
// every tracked call of a review is charged to the payments partition. A23: a review publishes none of the six
// active-learning topics and opens no live cases row (recording bus + the real ActiveLearningManager).
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';

const bus = [];
const subs = [];
vi.mock('../../../gateway/websocket/event-bus.js', () => ({ getEventBus: () => ({ publish: (type, data) => { bus.push({ type, data }); for (const [t, cb] of [...subs]) if (t === type) cb(data); }, subscribe: (type, cb) => { subs.push([type, cb]); return () => {}; } }) }));
const dbInsert = vi.fn(async () => ({}));
vi.mock('../../../shared/common/database.js', async (importOriginal) => ({ ...(await importOriginal()), db_ops: { getAll: async () => [], getById: async () => null, query: async () => [], insert: dbInsert, update: async () => ({}), count: async () => 0 } }));
vi.mock('../../../agents/core/knowledge-base.js', () => ({ getKnowledgeBase: () => ({ addKnowledge: () => {}, searchKnowledge: () => [] }), default: {} }));
vi.mock('../../../agents/core/vector-backend.js', () => ({ vectorIngest: async () => {}, vectorSearch: async () => [] }));
const memoryBackend = { getShortTerm: async () => [], queryLongTerm: async () => [], saveShortTerm: async () => {}, saveLongTerm: async () => {}, saveEpisode: async () => {}, consolidatePatterns: async () => {} };
vi.mock('../../../agents/core/memory-factory.js', async (importOriginal) => ({ ...(await importOriginal()), getMemoryBackend: async () => memoryBackend }));
vi.mock('../../../agents/core/temporal-factory.js', async (importOriginal) => ({ ...(await importOriginal()), getTemporalMemory: async () => ({ queryTemporalHistory: async () => [], saveTemporalFact: async () => {} }) }));
vi.mock('../../../agents/core/tool-discovery.js', async (importOriginal) => ({ ...(await importOriginal()), getToolDiscovery: () => ({ discoverTools: async () => [] }) }));

// Per-phase replies (as the Task 6 test): REFLECT revises to BLOCK at 0.9, so the base agent reaches its JUDGE step.
const PHASE = Object.freeze({
  think: JSON.stringify({ understanding: 'grey checkout', key_risks: ['device_cards_h24'], confidence: 0.5, suggested_approach: 'device tools' }),
  plan: JSON.stringify({ goal: 'g', reasoning: 'r', actions: [{ tool: 'detect_card_testing', params: {}, rationale: 'x' }] }),
  reflect: JSON.stringify({ shouldRevise: true, revisedAction: 'BLOCK', revisedConfidence: 0.9, concerns: ['x'], contraArgument: 'x', reflectionConfidence: 0.9 }),
  followUp: JSON.stringify({ actions: [] }),
  judge: JSON.stringify({ quality: 0.8, recommendation: 'uphold', issues: [], reasoning: 'ok' })
});
const phaseOf = (system, user) => (user.includes('<recent_activity>') ? 'think' : user.includes('<past_experience>') ? 'plan' : user.includes('<proposed_decision>') ? 'reflect' : system.includes('follow-up investigation round') ? 'followUp' : system.includes('independent judge') ? 'judge' : 'decision');
const phases = [];
const hang = { on: false, pending: [] };   // fix round 1 M-2: a never-resolving LLM stub until released
const CALL = Object.freeze({ model: 'gpt-4o-mini', inputTokens: 100000, outputTokens: 10000 });
let tracker = null;
// As the real shared client (llm-client.js:192): a call without options.agentId is recorded under 'SYSTEM'.
const record = () => tracker?.recordCost('SYSTEM', CALL.model, CALL.inputTokens, CALL.outputTokens, 1);
const llm = {
  enabled: true,
  complete: vi.fn(async (system, user) => { if (hang.on) return new Promise((res) => hang.pending.push(() => res({ content: '{"action":"CHALLENGE","confidence":0.5,"reason":"grey"}' }))); const ph = phaseOf(system, user); phases.push(ph); record(); return { content: PHASE[ph] ?? '{"action":"BLOCK","confidence":0.9,"reason":"grey"}' }; }),
  completeWithJsonRetry: vi.fn(async () => { phases.push('replan'); record(); return { actions: [] }; })
};
vi.mock('../../../agents/core/llm-client.js', async (importOriginal) => ({ ...(await importOriginal()), getLLMClient: () => llm }));

const { getCostTracker } = await import('../../../agents/core/cost-tracker.js');
tracker = getCostTracker();
clearInterval(tracker.flushInterval);
const { PaymentRiskAgent } = await import('../../../agents/specialized/payment-risk-agent.js');
const { PaymentsGreyReviewAgent, getPaymentsGreyReviewAgent, ACTIVE_LEARNING_TOPICS } = await import('../agent/grey-review-agent.js');
const { createPaymentsReviewer, loadGreyReviewAgent, GREY_REVIEW_JUDGE, JUDGE_DISABLED_CODE, trackerCostProbe, REVIEW_DEFAULTS } = await import('../review.js');
const { buildReviewContext, reviewInput, runWithReview } = await import('../agent/review-context.js');
const { CheckoutStore, ScoreStore } = await import('../stores.js');
const { runPrivate } = await import('../../../agents/core/private-scope.js');
const { setSafetyRuntime } = await import('../../../agents/core/safety/index.js');
const { getActiveLearningManager } = await import('../../../agents/core/active-learning.js');
const { getPolicyEngine } = await import('../../../agents/core/policy-engine.js');
const { getReasoningCheckpoint } = await import('../../../agents/core/reasoning-checkpoint.js');
vi.spyOn(getReasoningCheckpoint(), 'save').mockImplementation(async () => {});
vi.spyOn(getReasoningCheckpoint(), 'clear').mockImplementation(async () => {});

const AL_TOPICS = ['agent:decision:complete', 'agent:policy:override', 'agent:reflection:revision', 'agent:eval:regression', 'agent:judge:overturn', 'agent:citation:downgrade'];
const caseInserts = () => dbInsert.mock.calls.filter(([table]) => table === 'cases');
const NO_EVAL = { evaluateDecision: vi.fn(async () => null) };
const CHK = 'CHK-ADAPT-000001';

async function world() {
  const db = fakeQueryDb();
  await db.insert('pay_checkouts', 'checkout_id', CHK, { checkoutId: CHK, eventId: 'PCE-ADAPT-000001', ts: '2026-12-10T12:00:00.000Z', runId: 'PSIM-ADAPT', simulated: true, accountCreatedAt: '2026-12-01T00:00:00.000Z', amount: 80, resaleClass: 'high', channel: 'web', cardType: 'credit', networkType: 'residential', issuer: null });
  await db.insert('pay_scores', 'checkout_id', CHK, { checkoutId: CHK, ts: '2026-12-10T12:00:00.000Z', runId: 'PSIM-ADAPT', simulated: true, value: 45, band: 'grey', factors: [{ feature: 'device_cards_h24', points: 20 }], weightsVersion: 'pay-weights-v0' });
  return db;
}
const reviewOnce = async (reviewer) => {
  const settled = await new Promise((resolve) => reviewer.enqueue({ checkoutId: CHK, runId: 'PSIM-ADAPT', raw: { device_cards_h24: 4 } }, resolve));
  await reviewer.current?.catch(() => {});
  await new Promise(r => setTimeout(r, 30));
  return settled;
};
// The production late-reconcile wait (30 s, I-1) is shortened here; its default is asserted in the fix-round-1 tests.
const fast = (r) => { r.config = { ...r.config, lateReconcileMs: 0 }; return r; };
const enabledReviewer = (db) => fast(createPaymentsReviewer({ env: { PAYMENTS_AGENT_REVIEW: 'true' }, getDb: () => db, redisProvider: () => null, log: () => {} }));

beforeEach(() => {
  bus.length = 0; phases.length = 0; dbInsert.mockClear(); llm.complete.mockClear(); setSafetyRuntime(null);
  getPaymentsGreyReviewAgent().evalTracker = NO_EVAL;
});

describe('A22: no judge LLM call outside the caps; every tracked call is charged', () => {
  it('a confident BLOCK through the default agent loader runs no judge call, keeps the verdict and charges the whole review', async () => {
    const db = await world();
    const r = enabledReviewer(db);
    const before = tracker.getSystemCost().totalCostUsd;
    const payBefore = await trackerCostProbe('PAYMENT_RISK')();
    const settled = await reviewOnce(r);
    expect(settled).toEqual({ status: 'done', verdict: 'BLOCK' });
    expect(phases.length).toBeGreaterThan(2);                       // the real reasoning loop ran (think, plan, reflect, ...)
    expect(phases).toContain('reflect');
    expect(phases).not.toContain('judge');                          // A22: the judge's LLM call never ran
    expect(getPaymentsGreyReviewAgent().agentJudge).toBe(GREY_REVIEW_JUDGE);
    const spent = Math.round((tracker.getSystemCost().totalCostUsd - before) * 1e6) / 1e6;
    expect(spent).toBeGreaterThan(REVIEW_DEFAULTS.reserveUsd);      // the mocked calls cost more than the reserve
    // the per-agent probe would have seen nothing: the shared client records under SYSTEM
    expect(await trackerCostProbe('PAYMENT_RISK')()).toBe(payBefore);
    // reserve + reconcile against the process-wide tracker: the partition is charged the review's whole tracked cost
    expect(r.status()).toMatchObject({ done: 1, hourlyUsed: 1, runsTracked: 1, reservedUsd: 0.02 });
    expect(r.status().chargedUsd).toBeCloseTo(spent, 6);
    expect(await r.budget.spentToday()).toBeCloseTo(spent, 6);
  });
  it('non-vacuity: the same review on an adapter with the process judge reaches the judge LLM call', async () => {
    const db = await world();
    const ctx = await buildReviewContext({ checkouts: new CheckoutStore({ getDb: () => db }), scores: new ScoreStore({ getDb: () => db }), checkoutId: CHK, raw: {} });
    const plain = new PaymentsGreyReviewAgent();
    plain.evalTracker = NO_EVAL;
    await runPrivate(() => runWithReview(ctx, () => plain.review(reviewInput(ctx))));
    expect(phases).toContain('judge');
  });
  it('the disabled judge throws a code (base agent records JUDGE skipped); a reasoning-graph instance is refused', async () => {
    await expect(GREY_REVIEW_JUDGE.evaluate()).rejects.toMatchObject({ code: JUDGE_DISABLED_CODE, message: JUDGE_DISABLED_CODE });
    expect(await loadGreyReviewAgent(async () => ({ review: () => {}, useReasoningGraph: true }))).toBeNull();
    expect(await loadGreyReviewAgent(async () => null)).toBeNull();
    const a = await loadGreyReviewAgent(async () => ({ review: () => {}, agentJudge: null }));
    expect(a.agentJudge).toBe(GREY_REVIEW_JUDGE);
  });
  it('a daily budget below the reserve skips before any LLM call', async () => {
    const db = await world();
    const r = fast(createPaymentsReviewer({ env: { PAYMENTS_AGENT_REVIEW: 'true', PAYMENTS_REVIEW_DAILY_BUDGET_USD: '0.01' }, getDb: () => db, redisProvider: () => null, log: () => {} }));
    expect(await reviewOnce(r)).toEqual({ status: 'skipped', reason: 'budget_exhausted' });
    expect(llm.complete).not.toHaveBeenCalled();
  });
});

describe('fix round 1 M-2: one agent run at a time on the adapter instance', () => {
  it('a hung LLM call times out; the next review is skipped agent_busy and makes no LLM call until the hung run settles', async () => {
    const db = await world();
    const r = enabledReviewer(db);
    r.config = { ...r.config, timeoutMs: 30 };
    hang.on = true;
    try {
      const first = await new Promise((resolve) => r.enqueue({ checkoutId: CHK, runId: 'PSIM-ADAPT', raw: {} }, resolve));
      expect(first).toEqual({ status: 'skipped', reason: 'timeout' });
      await new Promise(res => setTimeout(res, 60));                          // past the grace: the slot is released
      const callsBefore = llm.complete.mock.calls.length;
      expect(callsBefore).toBeGreaterThan(0);
      const second = await new Promise((resolve) => r.enqueue({ checkoutId: CHK, runId: 'PSIM-ADAPT', raw: {} }, resolve));
      expect(second).toEqual({ status: 'skipped', reason: 'agent_busy' });
      expect(llm.complete.mock.calls.length).toBe(callsBefore);
    } finally {
      hang.on = false;
      for (let i = 0; i < 50 && (hang.pending.length || r.agentBusy); i++) { hang.pending.splice(0).forEach(f => f()); await new Promise(res => setTimeout(res, 10)); }
    }
    expect(r.agentBusy).toBe(false);
    const third = await reviewOnce(r);
    expect(third.status).toBe('done');
  });
});

describe('A23: a review opens no live active-learning case', () => {
  it('through the reviewer: none of the six topics is published and no cases row is written; a plain agent does both', async () => {
    getActiveLearningManager().start();
    expect(subs.filter(([t]) => AL_TOPICS.includes(t)).length).toBeGreaterThanOrEqual(AL_TOPICS.length);   // the real manager listens
    expect([...ACTIVE_LEARNING_TOPICS].sort()).toEqual([...AL_TOPICS].sort());
    const db = await world();
    const r = enabledReviewer(db);
    // review 1: REFLECT revises to BLOCK (reflection revision); review 2: the policy engine overrides (policy override)
    expect((await reviewOnce(r)).status).toBe('done');
    const override = { allowed: false, enforcedDecision: { action: 'REVIEW', confidence: 0.5 }, originalDecision: { action: 'BLOCK' }, violations: [{ policyId: 'POL-TEST' }], flags: [] };
    const enforce = vi.spyOn(getPolicyEngine(), 'enforce').mockImplementation(() => override);
    try {
      const second = await new Promise((resolve) => r.enqueue({ checkoutId: CHK, runId: 'PSIM-ADAPT-2', raw: {} }, resolve));
      await r.current?.catch(() => {});
      await new Promise(res => setTimeout(res, 30));
      expect(second.status).toBe('done');
      expect(enforce).toHaveBeenCalled();
      expect(bus.length).toBeGreaterThan(0);                                      // the adapter did publish (whitelisted) events
      expect(bus.filter(e => AL_TOPICS.includes(e.type))).toEqual([]);
      expect(bus.filter(e => e.data?.agentId === 'PAYMENT_RISK' && AL_TOPICS.includes(e.type))).toEqual([]);
      expect(bus.filter(e => e.type === 'active_learning:case_created')).toEqual([]);
      expect(caseInserts()).toEqual([]);
      // non-vacuity: a plain agent under the same stubs opens cases through the same manager
      const ctx = await buildReviewContext({ checkouts: new CheckoutStore({ getDb: () => db }), scores: new ScoreStore({ getDb: () => db }), checkoutId: CHK, raw: {} });
      const plain = new PaymentRiskAgent();
      plain.evalTracker = NO_EVAL;
      await runPrivate(() => plain.reason(reviewInput(ctx), { input: reviewInput(ctx) }));
      await new Promise(res => setTimeout(res, 30));
      expect(bus.filter(e => AL_TOPICS.includes(e.type)).length).toBeGreaterThan(0);
      expect(caseInserts().length).toBeGreaterThan(0);
    } finally {
      enforce.mockRestore();
    }
  });
  it('a skipped job publishes nothing at all', async () => {
    const r = createPaymentsReviewer({ env: {}, getDb: () => fakeQueryDb(), redisProvider: () => null, log: () => {} });
    const cb = vi.fn();
    r.enqueue({ checkoutId: CHK, runId: 'PSIM-ADAPT', raw: {} }, cb);
    expect(cb).toHaveBeenCalledWith({ status: 'skipped', reason: 'disabled_by_env' });
    expect(bus).toEqual([]);
  });
});
