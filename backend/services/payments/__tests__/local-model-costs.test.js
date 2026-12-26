// While the local model answers, paid reviews and drafts reserve nothing, need no budget and get more time.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { GreyZoneReviewer, REVIEW_DEFAULTS as ATO } from '../../ato/review.js';
import { PaymentsGreyReviewer, REVIEW_DEFAULTS as PAY } from '../review.js';
import { RepresentmentDrafter, DRAFTER_DEFAULTS } from '../disputes/drafter.js';
import { createDraftClient } from '../disputes/drafter-client.js';

afterEach(() => vi.restoreAllMocks());
const spent = () => ({ canSpend: vi.fn(async () => false), record: vi.fn(async () => {}) });   // the budget is used up
const limiter = { tryAcquire: () => true };
const flush = async () => { for (let i = 0; i < 30; i++) await new Promise(r => setImmediate(r)); };
const ATO_JOB = { event: { eventId: 'E1', type: 'LOGIN_SUCCESS', sellerId: 'S', sessionId: 'X', ts: '2026-12-10T10:00:00.000Z' }, chain: null, band: 'grey' };
const reviewers = {
  ato: (over) => [new GreyZoneReviewer({ getAgent: () => ({ evaluateEvent: async () => ({ result: { recommendation: { action: 'BLOCK' } } }) }), limiter, config: ATO, log: () => {}, ...over }), ATO_JOB],
  payments: (over) => [new PaymentsGreyReviewer({ enabled: true, getAgent: () => ({ review: async () => ({ result: { decision: { action: 'BLOCK' } } }) }), buildContext: async () => ({ checkoutId: 'C1', score: 45, band: 'grey', factors: [], counts: {} }), limiter, config: PAY, log: () => {}, ...over }), { runId: 'R', checkoutId: 'C1' }]
};

describe.each(Object.keys(reviewers))('the %s review', (kind) => {
  it('local: no reserve and no budget; what the probe finds is still charged', async () => {
    const budget = spent();
    let cost = 0;
    const [r, job] = reviewers[kind]({ budget, isFree: () => true, costProbe: async () => { const c = cost; cost += 0.005; return c; } });
    const got = [];
    r.enqueue(job, (x) => got.push(x));
    await flush();
    expect(got[0]?.status).toBe('done');
    expect(budget.canSpend).not.toHaveBeenCalled();
    expect(budget.record.mock.calls).toEqual([[0.005]]);   // OpenAI came back in the middle of the review
    expect(r.status()).toMatchObject({ reservedUsd: 0, chargedUsd: 0.005 });
    expect(r._terms().timeoutMs).toBe(600000);
  });
  it('by default the budget decides', async () => {
    const budget = spent();
    const [r, job] = reviewers[kind]({ budget });
    const got = [];
    r.enqueue(job, (x) => got.push(x));
    await flush();
    expect(got[0]).toEqual({ status: 'skipped', reason: 'budget_exhausted' });
    expect(r._terms()).toMatchObject({ free: false, timeoutMs: 60000 });
  });
});

describe('the dispute drafter', () => {
  it('local: asks no budget and has the longer limit', () => {
    const d = (isFree) => new RepresentmentDrafter({ createClient: () => null, budget: spent(), limiter, isFree, enabled: true });
    expect(d(() => true)._terms()).toEqual({ free: true, reserveUsd: 0, timeoutMs: DRAFTER_DEFAULTS.localTimeoutMs });
    expect(d(() => { throw new Error('x'); })._terms()).toEqual({ free: false, reserveUsd: 0.01, timeoutMs: 45000 });
  });
  const make = (answer, pricing) => createDraftClient({ agentId: 'D', capUsd: 0.02, maxAttempts: 2, LLMClientClass: class {
    expectedPricing() { return pricing; }
    async _callOpenAI() { return answer(); }
  } });
  const PAID = { input: 0.15, output: 0.6 };
  it('the switch in the middle of a call: the reserve comes back', async () => {
    const { llm, cap } = make(() => ({ content: 'x', inputTokens: 5000, outputTokens: 900, local: true, model: 'qwen2.5:7b' }), PAID);
    await llm._callOpenAI('gpt-4o-mini', 0, 's', 'u', { maxTokens: 900 });
    expect(cap.spentUsd).toBeCloseTo(0, 10);
  });
  it('a failed local call is free and keeps its short code only', async () => {
    const { llm, cap } = make(() => { throw Object.assign(new Error('SECRET'), { local: true, code: 'local_timeout' }); }, { input: 0, output: 0 });
    await expect(llm._callOpenAI('gpt-4o-mini', 0, 's', 'u', {})).rejects.toMatchObject({ message: 'provider call failed', code: 'local_timeout', local: true });
    expect(cap).toMatchObject({ spentUsd: 0, failed: 1 });
  });
  it('expected to be local, answered by OpenAI after all: the real price counts', async () => {
    const { llm, cap } = make(() => ({ content: 'x', inputTokens: 1e6, outputTokens: 0, local: false }), { input: 0, output: 0 });
    await llm._callOpenAI('gpt-4o-mini', 0, 's', 'u', {});
    expect(cap.spentUsd).toBeCloseTo(0.15, 10);
  });
});
