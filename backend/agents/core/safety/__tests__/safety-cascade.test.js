// backend/agents/core/safety/__tests__/safety-cascade.test.js
import { describe, it, expect, vi } from 'vitest';
import { SafetyCascade } from '../safety-cascade.js';
import { VerdictCache } from '../verdict-cache.js';

const T = { flag: 0.5, escalate: 0.7, block: 0.9 };
const pol = (policyId, layers) => ({ policyId, version: 1, layers, thresholds: T });

function stubLayer(name, scoresFn, { expensive = false, certainFn = () => ({}), delayMs = 0, fail = false } = {}) {
  return {
    name, expensive,
    supports: () => true,
    evaluate: vi.fn(async (_content, { policies }) => {
      if (delayMs) await new Promise(r => setTimeout(r, delayMs));
      if (fail) throw new Error(`${name} down`);
      const scores = {}; const certain = {};
      for (const p of policies) { scores[p.policyId] = scoresFn(p); certain[p.policyId] = certainFn(p)[p.policyId] ?? false; }
      return { scores, certain, evidence: {}, latencyMs: 1, costUsd: name === 'llm_judge' ? 0.0002 : 0 };
    })
  };
}

const okBreaker = () => ({ canExecute: () => true, recordSuccess: vi.fn(), recordFailure: vi.fn() });
const run = (cascade, policies, extra = {}) => cascade.run({ checkpoint: 'agent_input', contentType: 'text', content: 'hello', policies, budgetMs: 1000, ...extra });

describe('SafetyCascade', () => {
  it('runs layers in order and only for policies that list them', async () => {
    const rules = stubLayer('rules', () => 0.3);
    const moderation = stubLayer('moderation', () => 0.6);
    const cascade = new SafetyCascade({ layers: [rules, moderation], breakerFor: okBreaker });
    const out = await run(cascade, [pol('A', ['rules']), pol('B', ['rules', 'moderation'])]);
    expect(out.perPolicy.A.score).toBe(0.3);
    expect(out.perPolicy.B.score).toBe(0.6);
    expect(moderation.evaluate.mock.calls[0][1].policies.map(p => p.policyId)).toEqual(['B']);
  });

  it('stops evaluating a policy once a layer is certain', async () => {
    const rules = stubLayer('rules', () => 1, { certainFn: () => ({ A: true }) });
    const moderation = stubLayer('moderation', () => 0);
    const cascade = new SafetyCascade({ layers: [rules, moderation], breakerFor: okBreaker });
    const out = await run(cascade, [pol('A', ['rules', 'moderation'])]);
    expect(out.perPolicy.A).toMatchObject({ score: 1, certain: true });
    expect(moderation.evaluate).not.toHaveBeenCalled();
  });

  it('runs expensive layers only inside the uncertainty band', async () => {
    const rules = stubLayer('rules', p => (p.policyId === 'LOW' ? 0.1 : 0.6));
    const judge = stubLayer('llm_judge', () => 0.2, { expensive: true });
    const cascade = new SafetyCascade({ layers: [rules, judge], breakerFor: okBreaker });
    const out = await run(cascade, [pol('LOW', ['rules', 'llm_judge']), pol('MID', ['rules', 'llm_judge'])]);
    expect(judge.evaluate.mock.calls[0][1].policies.map(p => p.policyId)).toEqual(['MID']);
    expect(out.perPolicy.MID.score).toBe(0.2);
    expect(out.perPolicy.MID.judged).toBe(true);
    expect(out.perPolicy.LOW.score).toBe(0.1);
  });

  it('marks failing layers degraded and records breaker failures', async () => {
    const breaker = okBreaker();
    const cascade = new SafetyCascade({ layers: [stubLayer('moderation', () => 0, { fail: true })], breakerFor: () => breaker });
    const out = await run(cascade, [pol('A', ['moderation'])]);
    expect(out.degraded).toEqual(['moderation']);
    expect(breaker.recordFailure).toHaveBeenCalled();
  });

  it('skips layers whose circuit is open', async () => {
    const layer = stubLayer('moderation', () => 0.9);
    const cascade = new SafetyCascade({ layers: [layer], breakerFor: () => ({ canExecute: () => false }) });
    const out = await run(cascade, [pol('A', ['moderation'])]);
    expect(layer.evaluate).not.toHaveBeenCalled();
    expect(out.degraded).toEqual(['moderation']);
  });

  it('returns a partial result on budget overrun and completes asynchronously without re-running the slow layer', async () => {
    const rules = stubLayer('rules', () => 0.55);
    const slow = stubLayer('moderation', () => 0.95, { delayMs: 60 });
    const cascade = new SafetyCascade({ layers: [rules, slow], breakerFor: okBreaker });
    const out = await run(cascade, [pol('A', ['rules', 'moderation'])], { budgetMs: 20 });
    expect(out.partial).toBe(true);
    expect(out.perPolicy.A.score).toBe(0.55);
    const final = await out.continuation;
    expect(final.partial).toBe(false);
    expect(final.perPolicy.A.score).toBe(0.95);
    expect(slow.evaluate).toHaveBeenCalledTimes(1);
  });

  it('caches complete, non-degraded results keyed by content and policy versions', async () => {
    const rules = stubLayer('rules', () => 0.4);
    const cache = new VerdictCache({ redisProvider: () => null });
    const cascade = new SafetyCascade({ layers: [rules], cache, breakerFor: okBreaker });
    await run(cascade, [pol('A', ['rules'])]);
    const second = await run(cascade, [pol('A', ['rules'])]);
    expect(second.cacheHit).toBe(true);
    expect(rules.evaluate).toHaveBeenCalledTimes(1);
    const bumped = await run(cascade, [{ ...pol('A', ['rules']), version: 2 }]);
    expect(bumped.cacheHit).toBe(false);
  });

  it('isolates cached verdicts from caller mutation', async () => {
    const rules = stubLayer('rules', () => 0.4);
    const cascade = new SafetyCascade({ layers: [rules], cache: new VerdictCache(), breakerFor: okBreaker });
    const first = await run(cascade, [pol('A', ['rules'])]);
    first.perPolicy.A.score = 99;
    const second = await run(cascade, [pol('A', ['rules'])]);
    expect(second.cacheHit).toBe(true);
    expect(second.perPolicy.A.score).toBe(0.4);
  });

  it('treats a hung cache lookup as a miss within budget', async () => {
    const rules = stubLayer('rules', () => 0.4);
    const cache = { get: () => new Promise(() => {}), set: async () => {} };
    const cascade = new SafetyCascade({ layers: [rules], cache, breakerFor: okBreaker });
    const t = Date.now();
    const out = await run(cascade, [pol('A', ['rules'])], { budgetMs: 100 });
    expect(out.cacheHit).toBe(false);
    expect(Date.now() - t).toBeLessThan(500);
  });

  it('treats a synchronous evaluate throw as a degraded layer', async () => {
    const breaker = okBreaker();
    const layer = { name: 'moderation', expensive: false, supports: () => true, evaluate: () => { throw new Error('sync'); } };
    const cascade = new SafetyCascade({ layers: [layer], breakerFor: () => breaker });
    const out = await run(cascade, [pol('A', ['moderation'])]);
    expect(out.degraded).toEqual(['moderation']);
    expect(breaker.recordFailure).toHaveBeenCalled();
  });
});

describe('SafetyCascade cache key', () => {
  it('hashes the full content: texts sharing the first 20k chars do not collide', async () => {
    const store = new Map();
    const cache = { get: async (k) => store.get(k) || null, set: async (k, v) => { store.set(k, v); } };
    const cascade = new SafetyCascade({ layers: [stubLayer('rules', () => 0.1)], cache, breakerFor: okBreaker });
    const prefix = 'a'.repeat(20000);
    const first = await run(cascade, [pol('A', ['rules'])], { content: prefix + 'one' });
    const second = await run(cascade, [pol('A', ['rules'])], { content: prefix + 'two' });
    expect(first.cacheHit).toBe(false);
    expect(second.cacheHit).toBe(false);
  });
});
