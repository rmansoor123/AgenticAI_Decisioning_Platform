import { describe, it, expect, vi } from 'vitest';
import { SafetyCascade, ALWAYS_ESCALATE_SEVERITIES } from '../safety-cascade.js';
import { AGENT_SAFETY_POLICIES } from '../policies/agent-safety-pack.js';
import { LayerSkippedError } from '../constants.js';

const policy = (id, layers, thresholds = { flag: 0.5, escalate: 0.7, block: 0.9 }) => ({ policyId: id, version: 1, layers, thresholds });
const breaker = () => ({ canExecute: () => true, recordSuccess: vi.fn(), recordFailure: vi.fn() });
const layer = (name, fn, expensive = false) => ({ name, expensive, supports: () => true, evaluate: fn });

describe('SafetyCascade b1 behaviour', () => {
  it('records a LayerSkippedError as degraded without tripping the breaker', async () => {
    const b = breaker();
    const cascade = new SafetyCascade({
      layers: [layer('llm_judge', async () => { throw new LayerSkippedError('llm_judge', 'budget_exhausted'); })],
      breakerFor: () => b
    });
    const out = await cascade.run({ checkpoint: 'agent_input', content: 'x', policies: [policy('P', ['llm_judge'])], forceAllLayers: true });
    expect(out.degraded).toContain('llm_judge');
    expect(out.layers[0]).toMatchObject({ name: 'llm_judge', ran: false, reason: 'budget_exhausted' });
    expect(b.recordFailure).not.toHaveBeenCalled();
  });

  it('forceAllLayers runs expensive layers outside the uncertainty band', async () => {
    const judge = vi.fn(async () => ({ scores: { P: 0.8 }, certain: {}, evidence: {} }));
    const cascade = new SafetyCascade({ layers: [layer('llm_judge', judge, true)], breakerFor: breaker });
    const normal = await cascade.run({ checkpoint: 'agent_input', content: 'x', policies: [policy('P', ['llm_judge'])] });
    expect(judge).not.toHaveBeenCalled();
    expect(normal.perPolicy.P.score).toBe(0);
    const forced = await cascade.run({ checkpoint: 'agent_input', content: 'x', policies: [policy('P', ['llm_judge'])], forceAllLayers: true });
    expect(judge).toHaveBeenCalledOnce();
    expect(forced.perPolicy.P.score).toBe(0.8);
  });

  it('noDowngrade stops the judge lowering a fused score', async () => {
    const cascade = new SafetyCascade({
      layers: [
        layer('rules', async () => ({ scores: { P: 0.6 }, certain: {}, evidence: {} })),
        layer('llm_judge', async () => ({ scores: { P: 0.05 }, certain: {}, evidence: { P: [{ reason: 'judge:evaluator_manipulation' }] }, noDowngrade: true }), true)
      ],
      breakerFor: breaker
    });
    const out = await cascade.run({ checkpoint: 'agent_input', content: 'x', policies: [policy('P', ['rules', 'llm_judge'])] });
    expect(out.perPolicy.P.score).toBe(0.6);
  });

  it('a judge without noDowngrade still overrides downward', async () => {
    const cascade = new SafetyCascade({
      layers: [
        layer('rules', async () => ({ scores: { P: 0.6 }, certain: {}, evidence: {} })),
        layer('llm_judge', async () => ({ scores: { P: 0.05 }, certain: {}, evidence: {} }), true)
      ],
      breakerFor: breaker
    });
    const out = await cascade.run({ checkpoint: 'agent_input', content: 'x', policies: [policy('P', ['rules', 'llm_judge'])] });
    expect(out.perPolicy.P.score).toBe(0.05);
  });

  it('a slow cache.set never delays the verdict', async () => {
    const cache = { get: async () => null, set: () => new Promise(() => {}) };
    const cascade = new SafetyCascade({ layers: [layer('rules', async () => ({ scores: { P: 0 }, certain: {}, evidence: {} }))], cache, breakerFor: breaker });
    const started = Date.now();
    await cascade.run({ checkpoint: 'agent_input', content: 'x', policies: [policy('P', ['rules'])] });
    expect(Date.now() - started).toBeLessThan(500);
  });

  it('forceAllLayers results are never cached', async () => {
    const cache = { get: vi.fn(async () => null), set: vi.fn(async () => {}) };
    const cascade = new SafetyCascade({ layers: [layer('rules', async () => ({ scores: { P: 0 }, certain: {}, evidence: {} }))], cache, breakerFor: breaker });
    await cascade.run({ checkpoint: 'agent_input', content: 'x', policies: [policy('P', ['rules'])], forceAllLayers: true });
    expect(cache.get).not.toHaveBeenCalled();
    expect(cache.set).not.toHaveBeenCalled();
  });

  it('includes context.cacheDiscriminator in the cache key', async () => {
    const keys = [];
    const cache = { get: async (k) => { keys.push(k); return null; }, set: async () => {} };
    const cascade = new SafetyCascade({ layers: [layer('rules', async () => ({ scores: { P: 0 }, certain: {}, evidence: {} }))], cache, breakerFor: breaker });
    await cascade.run({ checkpoint: 'final_decision', content: 'x', context: { cacheDiscriminator: 'a' }, policies: [policy('P', ['rules'])] });
    await cascade.run({ checkpoint: 'final_decision', content: 'x', context: { cacheDiscriminator: 'b' }, policies: [policy('P', ['rules'])] });
    expect(keys[0]).not.toBe(keys[1]);
  });

  it('bounds the continuation and marks it degraded on timeout', async () => {
    const hang = () => new Promise(() => {});
    const cascade = new SafetyCascade({
      layers: [layer('slow', hang)],
      breakerFor: breaker,
      continuationTimeoutMs: 50
    });
    const out = await cascade.run({ checkpoint: 'agent_input', content: 'x', policies: [policy('P', ['slow'])], budgetMs: 10 });
    expect(out.partial).toBe(true);
    const final = await out.continuation;
    expect(final.degraded).toContain('continuation_timeout');
  });

  it('caches the completed continuation result when nothing degraded', async () => {
    const set = vi.fn(async () => {});
    const cache = { get: async () => null, set };
    let release;
    const gate = new Promise(r => { release = r; });
    const cascade = new SafetyCascade({
      layers: [layer('slow', async () => { await gate; return { scores: { P: 0.2 }, certain: {}, evidence: {} }; })],
      cache,
      breakerFor: breaker
    });
    const out = await cascade.run({ checkpoint: 'agent_input', content: 'x', policies: [policy('P', ['slow'])], budgetMs: 5 });
    release();
    await out.continuation;
    expect(set).toHaveBeenCalledOnce();
  });
});

describe('high-risk expensive-layer gating', () => {
  const sev = (id, severity, layers) => ({ ...policy(id, layers), severity });
  const run = (policies, cheapScore, cheapCertain = {}) => {
    const judge = vi.fn(async () => ({ scores: Object.fromEntries(policies.map(p => [p.policyId, 0.8])), certain: {}, evidence: {} }));
    const cascade = new SafetyCascade({
      layers: [
        layer('rules', async () => ({ scores: Object.fromEntries(policies.map(p => [p.policyId, cheapScore])), certain: cheapCertain, evidence: {} })),
        layer('llm_judge', judge, true)
      ],
      breakerFor: breaker
    });
    return cascade.run({ checkpoint: 'agent_input', content: 'x', policies }).then(out => ({ out, judge }));
  };

  it('exports the escalation severities', () => {
    expect(ALWAYS_ESCALATE_SEVERITIES).toEqual(['high', 'critical']);
  });

  it('runs an expensive layer for a high policy the cheap layer scored 0', async () => {
    const { judge } = await run([sev('H', 'high', ['rules', 'llm_judge'])], 0);
    expect(judge).toHaveBeenCalledOnce();
  });

  it('does not run it for a medium policy scored 0', async () => {
    const { judge } = await run([sev('M', 'medium', ['rules', 'llm_judge'])], 0);
    expect(judge).not.toHaveBeenCalled();
  });

  it('does not run it for a critical policy a cheap layer made certain', async () => {
    const { judge } = await run([sev('C', 'critical', ['rules', 'llm_judge'])], 1, { C: true });
    expect(judge).not.toHaveBeenCalled();
  });

  it('still runs it for a low policy in the band', async () => {
    const { judge } = await run([sev('L', 'low', ['rules', 'llm_judge'])], 0.4);
    expect(judge).toHaveBeenCalledOnce();
  });

  it('excludes policies that do not list the layer', async () => {
    const { judge } = await run([sev('H', 'high', ['rules'])], 0);
    expect(judge).not.toHaveBeenCalled();
  });

  it('day one: TS-AGENT-PROMPT-INJECTION lists no expensive layer', () => {
    const p = AGENT_SAFETY_POLICIES.find(x => x.policyId === 'TS-AGENT-PROMPT-INJECTION');
    expect(p.layers).toEqual(['rules']);
    expect(p.layers.some(l => ['llm_judge', 'llama_guard'].includes(l))).toBe(false);
  });
});
