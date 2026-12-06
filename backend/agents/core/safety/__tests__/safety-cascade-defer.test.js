import { describe, it, expect, vi } from 'vitest';
import { SafetyCascade, BACKGROUND_MODES } from '../safety-cascade.js';

// User decision 2026-12-06 "Judge in background": on non-forced runs, an
// expensive layer whose pending policies are all shadow/draft/retired runs in
// the continuation (late verdict) instead of blocking the agent step.
const policy = (id, layers, mode, severity = 'high') => ({ policyId: id, version: 1, layers, mode, severity, thresholds: { flag: 0.5, escalate: 0.7, block: 0.9 } });
const breaker = () => ({ canExecute: () => true, recordSuccess: vi.fn(), recordFailure: vi.fn() });
const layer = (name, fn, expensive = false) => ({ name, expensive, supports: () => true, evaluate: vi.fn(fn) });
const judgeLayer = (score = 0.8) => layer('llm_judge', async (_content, { policies }) => ({
  scores: Object.fromEntries(policies.map(p => [p.policyId, score])), certain: {}, evidence: {}
}), true);
/** An expensive layer that only resolves when release() is called. */
function gatedLayer(name, out) {
  let release;
  const gate = new Promise(res => { release = res; });
  const l = layer(name, async () => { await gate; return out; }, true);
  l.release = release;
  return l;
}

describe('SafetyCascade background expensive layers', () => {
  it('exports the modes that run in the background', () => {
    expect([...BACKGROUND_MODES].sort()).toEqual(['draft', 'retired', 'shadow']);
  });

  it('does not await a shadow-only expensive layer: partial now, score in the continuation', async () => {
    // The judge never resolves until released: if run() awaited it, this test would hang.
    const judge = gatedLayer('llm_judge', { scores: { P: 0.8 }, certain: {}, evidence: {} });
    const cascade = new SafetyCascade({ layers: [layer('rules', async () => ({ scores: { P: 0.1 }, certain: {}, evidence: {} })), judge], breakerFor: breaker });
    const t0 = performance.now();
    const out = await cascade.run({ checkpoint: 'agent_input', content: 'x', budgetMs: 5000, policies: [policy('P', ['rules', 'llm_judge'], 'shadow')] });
    expect(performance.now() - t0).toBeLessThan(1000); // not a budget-overrun timeout
    expect(out.partial).toBe(true);
    expect(out.perPolicy.P.layerScores).toEqual({ rules: 0.1 });
    expect(out.layers.map(l => l.name)).toEqual(['rules']);
    expect(out.continuation).toBeInstanceOf(Promise);
    judge.release();
    const final = await out.continuation;
    expect(judge.evaluate).toHaveBeenCalledOnce();
    expect(final.partial).toBe(false);
    expect(final.perPolicy.P.layerScores.llm_judge).toBe(0.8);
    expect(final.perPolicy.P.score).toBe(0.8);
  });

  it('defers for draft and retired policies too', async () => {
    const judge = gatedLayer('llm_judge', { scores: { A: 0.2, B: 0.3 }, certain: {}, evidence: {} });
    const cascade = new SafetyCascade({ layers: [judge], breakerFor: breaker });
    const t0 = performance.now();
    const out = await cascade.run({ checkpoint: 'agent_input', content: 'x', budgetMs: 5000, policies: [policy('A', ['llm_judge'], 'draft'), policy('B', ['llm_judge'], 'retired')] });
    expect(performance.now() - t0).toBeLessThan(1000);
    expect(out.partial).toBe(true);
    expect(out.layers).toEqual([]);
    judge.release();
    await out.continuation;
    expect(judge.evaluate).toHaveBeenCalledOnce();
  });

  it.each(['flag', 'escalate', 'block'])('awaits the layer synchronously when a pending policy is in %s mode', async (mode) => {
    const judge = judgeLayer(0.8);
    const cascade = new SafetyCascade({ layers: [judge], breakerFor: breaker });
    const out = await cascade.run({ checkpoint: 'agent_input', content: 'x', policies: [policy('S', ['llm_judge'], 'shadow'), policy('F', ['llm_judge'], mode)] });
    expect(out.partial).toBe(false);
    expect(out.continuation).toBeNull();
    expect(judge.evaluate).toHaveBeenCalledOnce();
    expect(judge.evaluate.mock.calls[0][1].policies.map(p => p.policyId)).toEqual(['S', 'F']);
    expect(out.perPolicy.F.score).toBe(0.8);
  });

  it('a deferred layer does not hold back a later expensive layer that serves an enforcing policy', async () => {
    const guard = gatedLayer('llama_guard', { scores: { S: 0.95 }, certain: { S: true }, evidence: {} });
    const judge = judgeLayer(0.75);
    const cascade = new SafetyCascade({ layers: [guard, judge], breakerFor: breaker });
    const t0 = performance.now();
    const out = await cascade.run({ checkpoint: 'agent_input', content: 'x', budgetMs: 5000, policies: [policy('S', ['llama_guard'], 'shadow'), policy('F', ['llm_judge'], 'flag')] });
    expect(performance.now() - t0).toBeLessThan(1000);
    expect(judge.evaluate).toHaveBeenCalledOnce();
    expect(out.layers.map(l => l.name)).toEqual(['llm_judge']);
    expect(out.perPolicy.F.score).toBe(0.75);
    expect(out.perPolicy.S.layerScores).toEqual({});
    expect(out.partial).toBe(true);
    guard.release();
    const final = await out.continuation;
    expect(guard.evaluate).toHaveBeenCalledOnce();
    expect(judge.evaluate).toHaveBeenCalledOnce();
    expect(final.perPolicy.S.score).toBe(0.95);
    expect(final.perPolicy.F.score).toBe(0.75);
  });

  it('forceAllLayers still runs everything synchronously', async () => {
    const judge = judgeLayer(0.8);
    const cascade = new SafetyCascade({ layers: [judge], breakerFor: breaker });
    const out = await cascade.run({ checkpoint: 'agent_input', content: 'x', policies: [policy('P', ['llm_judge'], 'shadow')], forceAllLayers: true, budgetMs: 30000 });
    expect(out.partial).toBe(false);
    expect(out.continuation).toBeNull();
    expect(judge.evaluate).toHaveBeenCalledOnce();
    expect(out.perPolicy.P.score).toBe(0.8);
  });

  it('non-expensive layers are unaffected by shadow mode', async () => {
    const rules = layer('rules', async () => ({ scores: { P: 0.4 }, certain: {}, evidence: {} }));
    const similarity = layer('similarity', async () => ({ scores: { P: 0.3 }, certain: {}, evidence: {} }));
    const cascade = new SafetyCascade({ layers: [rules, similarity], breakerFor: breaker });
    const out = await cascade.run({ checkpoint: 'agent_input', content: 'x', policies: [policy('P', ['rules', 'similarity'], 'shadow')] });
    expect(out.partial).toBe(false);
    expect(out.continuation).toBeNull();
    expect(rules.evaluate).toHaveBeenCalledOnce();
    expect(similarity.evaluate).toHaveBeenCalledOnce();
    expect(out.perPolicy.P.score).toBe(0.4);
  });

  it('a budget overrun after a deferred layer keeps both in the continuation', async () => {
    let now = 0;
    const judge = judgeLayer(0.8);
    const slow = layer('grounding', async () => { now += 5000; return { scores: { F: 0.2 }, certain: {}, evidence: {} }; });
    const late = layer('late_layer', async () => ({ scores: { F: 0.6 }, certain: {}, evidence: {} }));
    const cascade = new SafetyCascade({ layers: [judge, slow, late], breakerFor: breaker, clock: () => now });
    const out = await cascade.run({ checkpoint: 'agent_input', content: 'x', budgetMs: 2000, policies: [policy('S', ['llm_judge'], 'shadow'), policy('F', ['grounding', 'late_layer'], 'flag', 'low')] });
    expect(out.partial).toBe(true);
    expect(late.evaluate).not.toHaveBeenCalled();
    const final = await out.continuation;
    expect(judge.evaluate).toHaveBeenCalledOnce();
    expect(late.evaluate).toHaveBeenCalledOnce();
    expect(final.perPolicy.S.score).toBe(0.8);
    expect(final.perPolicy.F.score).toBe(0.6);
  });
});
