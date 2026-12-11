import { describe, it, expect, vi } from 'vitest';
import { SemanticEntropyEstimator, createSemanticEntropyEstimator, clusterEntropy, clusterSamples, MAX_SAMPLES, COST_AGENT_ID } from '../grounding/semantic-entropy.js';

const choice = (action, statement) => ({ message: { content: JSON.stringify({ action, statement }) } });
const client = (choices) => ({ chat: { completions: { create: vi.fn(async () => ({ choices, usage: { prompt_tokens: 400, completion_tokens: 150 } })) } } });
const budget = (ok = true) => ({ canSpend: vi.fn(async () => ok), record: vi.fn(async () => {}) });
const costTracker = { recordCost: vi.fn(() => ({ costUsd: 0.0002 })) };
/** NLI stub: statements entail each other when their first word after "because" matches. */
const nli = { classifyBatch: vi.fn(async (pairs) => pairs.map(p => ({ label: p.premise.split('because ')[1]?.split(' ')[0] === p.hypothesis.split('because ')[1]?.split(' ')[0] ? 'supported' : 'unsupported', confidence: 0.9 }))) };
const EVIDENCE = [{ id: 'E1', source: 'check_velocity', trust: 'INTERNAL', text: '42 transactions in 24h' }];

describe('clusterEntropy / clusterSamples', () => {
  it('computes normalised discrete entropy', () => {
    expect(clusterEntropy([5])).toEqual({ entropy: 0, normalized: 0 });
    expect(clusterEntropy([1, 1, 1, 1, 1]).normalized).toBe(1);
    expect(clusterEntropy([3, 2]).normalized).toBe(0.4182);
    expect(clusterEntropy([3, 1, 1]).normalized).toBe(0.5904);
    expect(clusterEntropy([1])).toEqual({ entropy: 0, normalized: 0 });
  });

  it('never clusters different actions together, even when NLI would', () => {
    const s = [{ action: 'BLOCK' }, { action: 'REVIEW' }, { action: 'BLOCK' }];
    expect(clusterSamples(s, () => true)).toEqual([[0, 2], [1]]);
    expect(clusterSamples(s, (i, j) => !(i === 2 && j === 0))).toEqual([[0], [1], [2]]);   // entailment must hold both ways
  });
});

describe('SemanticEntropyEstimator', () => {
  it('agreeing samples: low entropy, no abstain; one paid call with n samples, costed under SAFETY_SEMANTIC_ENTROPY', async () => {
    const c = client(Array.from({ length: 5 }, () => choice('BLOCK', 'The case should be BLOCK because velocity is extreme.')));
    const b = budget();
    const est = new SemanticEntropyEstimator({ client: c, nli, budget: b, costTracker, samples: 5 });
    const u = await est.estimate({ agentId: 'PAYOUT_RISK', action: 'block', evidence: EVIDENCE });
    expect(u).toMatchObject({ status: 'ok', abstain: false, samples: 5, normalizedEntropy: 0, majorityAction: 'BLOCK', agreesWithDecision: true, method: 'nli' });
    const req = c.chat.completions.create.mock.calls[0][0];
    expect(req).toMatchObject({ model: 'gpt-4o-mini', n: 5, temperature: 1 });
    expect(req.messages[1].content).toContain('<<<CONTENT');
    expect(req.messages[1].content).not.toMatch(/block/i);               // the proposed decision is never shown
    expect(costTracker.recordCost).toHaveBeenCalledWith(COST_AGENT_ID, 'gpt-4o-mini', 400, 150, expect.any(Number));
    expect(b.record).toHaveBeenCalledWith(0.0002, true);   // the canSpend grant is passed back so a reserving budget settles its own reservation
  });

  it('disagreeing samples abstain at normalised entropy >= threshold', async () => {
    const c = client([choice('BLOCK', 'x because velocity'), choice('BLOCK', 'x because velocity'), choice('REVIEW', 'x because unclear'),
      choice('APPROVE', 'x because history'), choice('HOLD', 'x because docs')]);
    const u = await new SemanticEntropyEstimator({ client: c, nli, budget: budget(), costTracker, samples: 5 }).estimate({ action: 'BLOCK', evidence: EVIDENCE });
    expect(u).toMatchObject({ status: 'ok', abstain: true, majorityAction: 'BLOCK' });
    expect(u.normalizedEntropy).toBeGreaterThanOrEqual(0.5);
    expect(u.clusters.map(k => k.size).sort()).toEqual([1, 1, 1, 2]);
  });

  it('caps the sample count at 5 and falls back to action-only clusters without NLI', async () => {
    expect(MAX_SAMPLES).toBe(5);
    const c = client(Array.from({ length: 5 }, (_, i) => choice('BLOCK', `s because reason${i}`)));
    const est = new SemanticEntropyEstimator({ client: c, nli: null, budget: budget(), costTracker, samples: 50 });
    expect(est.samples).toBe(5);
    expect(await est.estimate({ action: 'BLOCK', evidence: EVIDENCE })).toMatchObject({ method: 'action', normalizedEntropy: 0, abstain: false });
    const failingNli = { classifyBatch: async () => { throw new Error('lab down'); } };
    const u = await new SemanticEntropyEstimator({ client: c, nli: failingNli, budget: budget(), costTracker }).estimate({ action: 'BLOCK', evidence: EVIDENCE });
    expect(u.method).toBe('action');
  });

  it('never throws: budget, rate limit, API error, timeout and unparseable samples are recorded, never abstain', async () => {
    const c = client([]);
    expect(await new SemanticEntropyEstimator({ client: c, budget: budget(false), costTracker }).estimate({ evidence: [] })).toMatchObject({ status: 'skipped', reason: 'budget_exhausted', abstain: false });
    expect(c.chat.completions.create).not.toHaveBeenCalled();
    const limited = { tryAcquire: () => false };
    expect(await new SemanticEntropyEstimator({ client: c, budget: budget(), costTracker, rateLimiter: limited }).estimate({ evidence: [] })).toMatchObject({ status: 'skipped', reason: 'rate_limited' });
    const boom = { chat: { completions: { create: async () => { throw new Error('429'); } } } };
    expect(await new SemanticEntropyEstimator({ client: boom, budget: budget(), costTracker }).estimate({ evidence: [] })).toMatchObject({ status: 'error', abstain: false });
    const slow = { chat: { completions: { create: () => new Promise(() => {}) } } };
    expect(await new SemanticEntropyEstimator({ client: slow, budget: budget(), costTracker, timeoutMs: 20 }).estimate({ evidence: [] })).toMatchObject({ status: 'error', reason: expect.stringMatching(/timed out/) });
    const junk = client([{ message: { content: 'nope' } }, choice('NOT_AN_ACTION', 'x')]);
    expect(await new SemanticEntropyEstimator({ client: junk, budget: budget(), costTracker }).estimate({ evidence: [] })).toMatchObject({ status: 'insufficient_samples', abstain: false });
  });
});

describe('createSemanticEntropyEstimator', () => {
  it('is off unless SAFETY_SEMANTIC_ENTROPY_SAMPLES >= 2; reads the threshold', () => {
    const deps = { client: client([]), budget: budget(), costTracker };
    expect(createSemanticEntropyEstimator({ env: {}, ...deps })).toBe(null);
    expect(createSemanticEntropyEstimator({ env: { SAFETY_SEMANTIC_ENTROPY_SAMPLES: '1' }, ...deps })).toBe(null);
    const on = createSemanticEntropyEstimator({ env: { SAFETY_SEMANTIC_ENTROPY_SAMPLES: '9', SAFETY_SEMANTIC_ENTROPY_THRESHOLD: '0.6' }, ...deps });
    expect([on.samples, on.threshold]).toEqual([5, 0.6]);
    expect(createSemanticEntropyEstimator({ env: { SAFETY_SEMANTIC_ENTROPY_SAMPLES: '5', SAFETY_SEMANTIC_ENTROPY_THRESHOLD: 'x' }, ...deps }).threshold).toBe(0.5);
  });
});

describe('budget partition (c1 ruling extra)', () => {
  it('checks and records spend on the semantic_entropy partition, never the judge/grounding base', async () => {
    const { createSafetyBudget } = await import('../budget.js');
    const b = createSafetyBudget(() => null, { SAFETY_DAILY_BUDGET_USD: '5', SAFETY_SEMANTIC_ENTROPY_DAILY_BUDGET_USD: '0.5' });
    const c = client(Array.from({ length: 5 }, () => choice('BLOCK', 'The case should be BLOCK because velocity is extreme.')));
    const est = new SemanticEntropyEstimator({ client: c, nli: null, budget: b, costTracker, samples: 5 });
    expect((await est.estimate({ action: 'BLOCK', evidence: EVIDENCE })).status).toBe('ok');
    expect(await b.forCheckpoint('semantic_entropy').spentToday()).toBeCloseTo(0.0002);
    expect(await b.base.spentToday()).toBe(0);

    await b.forCheckpoint('semantic_entropy').record(0.5);   // SE partition exhausted
    const skipped = await est.estimate({ action: 'BLOCK', evidence: EVIDENCE });
    expect(skipped).toMatchObject({ status: 'skipped', reason: 'budget_exhausted', abstain: false });
    expect(c.chat.completions.create).toHaveBeenCalledTimes(1);
    expect(await b.forCheckpoint('final_decision').canSpend(0.01)).toBe(true);   // judge/grounding still have budget
  });

  it('a judge/grounding budget that is exhausted does not stop semantic entropy (separate caps)', async () => {
    const { createSafetyBudget } = await import('../budget.js');
    const b = createSafetyBudget(() => null, { SAFETY_DAILY_BUDGET_USD: '0.001' });
    await b.base.record(0.001);
    const c = client(Array.from({ length: 3 }, () => choice('BLOCK', 'The case should be BLOCK because velocity is extreme.')));
    const out = await new SemanticEntropyEstimator({ client: c, nli: null, budget: b, costTracker, samples: 3 }).estimate({ action: 'BLOCK', evidence: EVIDENCE });
    expect(out.status).toBe('ok');
  });
});

describe('timeout timer (review M3)', () => {
  it('unrefs the race timer so a pending estimate never keeps a short-lived process alive', async () => {
    const realSetTimeout = globalThis.setTimeout;
    const handles = [];
    const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementation((fn, ms, ...rest) => {
      const h = realSetTimeout(fn, ms, ...rest);
      if (ms === 7777) { h.unref = vi.fn(h.unref.bind(h)); handles.push(h); }
      return h;
    });
    try {
      const c = client(Array.from({ length: 3 }, () => choice('BLOCK', 'The case should be BLOCK because velocity is extreme.')));
      await new SemanticEntropyEstimator({ client: c, budget: budget(), costTracker, samples: 3, timeoutMs: 7777 }).estimate({ action: 'BLOCK', evidence: EVIDENCE });
    } finally {
      spy.mockRestore();
    }
    expect(handles).toHaveLength(1);
    expect(handles[0].unref).toHaveBeenCalledTimes(1);
  });
});

describe('review M2 and M4 (c2b)', () => {
  it('majorityAction is the most frequent action even when NLI splits its samples', async () => {
    const c = client([choice('BLOCK', 'x because a'), choice('BLOCK', 'x because b'), choice('BLOCK', 'x because c'),
      choice('REVIEW', 'x because same'), choice('REVIEW', 'x because same')]);
    const u = await new SemanticEntropyEstimator({ client: c, nli, budget: budget(), costTracker, samples: 5 }).estimate({ action: 'BLOCK', evidence: EVIDENCE });
    expect(u.clusters.map(k => k.size).sort()).toEqual([1, 1, 1, 2]);               // the largest cluster is REVIEW
    expect(u).toMatchObject({ majorityAction: 'BLOCK', agreesWithDecision: true });
  });

  it('the timeout covers a budget check that never answers', async () => {
    const hanging = { canSpend: () => new Promise(() => {}), record: vi.fn() };
    const t0 = Date.now();
    const u = await new SemanticEntropyEstimator({ client: client([]), budget: hanging, costTracker, timeoutMs: 30 }).estimate({ evidence: [] });
    expect(u).toMatchObject({ status: 'error', abstain: false, reason: expect.stringMatching(/timed out/) });
    expect(Date.now() - t0).toBeLessThan(1000);
  });
});
