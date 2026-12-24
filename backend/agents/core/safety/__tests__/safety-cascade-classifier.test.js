import { describe, it, expect, vi } from 'vitest';
import { SafetyCascade } from '../safety-cascade.js';
import { ClassifierLayer } from '../layers/classifier-layer.js';
import { SafetyLabError } from '../layers/safety-lab-client.js';

const breakerFor = () => ({ canExecute: () => true, recordSuccess() {}, recordFailure() {} });
const P = { policyId: 'P', layers: ['rules', 'classifier', 'llm_judge'], thresholds: { flag: 0.5, escalate: 0.7, block: 0.9 }, severity: 'high', mode: 'shadow' };
const stub = (name, scores, extra = {}) => ({ name, expensive: false, supports: () => true, evaluate: vi.fn(async () => ({ scores, certain: {}, evidence: {} })), ...extra });
const run = (layers, extra = {}) => new SafetyCascade({ layers, breakerFor, ...extra }).run({ checkpoint: 'message', content: 'x', policies: [P], budgetMs: 1000, deferExpensive: false });

describe('cascade hooks for the classifier', () => {
  it('passes every layer the fused scores of the layers before it', async () => {
    const rules = stub('rules', { P: 0.6 });
    const next = stub('classifier', {});
    await run([rules, next]);
    expect(rules.evaluate.mock.calls[0][1].priorScores).toEqual({ P: 0 });
    expect(next.evaluate.mock.calls[0][1].priorScores).toEqual({ P: 0.6 });
  });

  it('a certain-benign classifier result skips the judge only when no earlier layer reached the band', async () => {
    const classifier = new ClassifierLayer({ client: { classify: async () => ({ modelVersion: 'v1', scores: { P: 0.01 }, earlyExit: { P: { positive: true, negative: true } } }) } });
    const quietJudge = stub('llm_judge', { P: 0.1 }, { expensive: true });
    const quiet = await run([stub('rules', { P: 0 }), classifier, quietJudge]);
    expect(quiet.perPolicy.P.certain).toBe(true);
    expect(quietJudge.evaluate).not.toHaveBeenCalled();

    const judge = stub('llm_judge', { P: 0.1 }, { expensive: true });
    const loud = await run([stub('rules', { P: 0.6 }), classifier, judge]);
    expect(judge.evaluate).toHaveBeenCalledTimes(1);
    expect(loud.perPolicy.P.layerScores.classifier).toBe(0.01);
    expect(loud.perPolicy.P.score).toBe(0.1);      // the judge still decides
  });

  it('a certain negative keeps a sub-band prior score: the fused score is max(prior, probability) (minor 1)', async () => {
    const classifier = new ClassifierLayer({ client: { classify: async () => ({ modelVersion: 'v1', scores: { P: 0.01 }, earlyExit: { P: { positive: true, negative: true } } }) } });
    const judge = stub('llm_judge', { P: 0.9 }, { expensive: true });
    const out = await run([stub('rules', { P: 0.25 }), classifier, judge]);   // 0.25 < band floor 0.3
    expect(out.perPolicy.P.certain).toBe(true);
    expect(judge.evaluate).not.toHaveBeenCalled();
    expect(out.perPolicy.P.layerScores.classifier).toBe(0.01);                 // the raw probability is still recorded
    expect(out.perPolicy.P.score).toBe(0.25);                                   // the rules evidence is not understated
  });

  it('a classifier certain-negative never erases a rules hit when no judge runs', async () => {
    const classifier = new ClassifierLayer({ client: { classify: async () => ({ modelVersion: 'v1', scores: { P: 0.01 }, earlyExit: { P: { positive: true, negative: true } } }) } });
    const out = await run([stub('rules', { P: 0.6 }), classifier]);
    expect(out.perPolicy.P.score).toBe(0.6);
    expect(out.perPolicy.P.certain).toBe(false);
  });

  it('no_model leaves the classifier out without degrading the verdict', async () => {
    const recordFailure = vi.fn();
    const classifier = new ClassifierLayer({ client: { classify: async () => { throw new SafetyLabError('x', { code: 'no_model' }); } }, warn: () => {} });
    const out = await new SafetyCascade({ layers: [stub('rules', { P: 0.2 }), classifier], breakerFor: () => ({ canExecute: () => true, recordSuccess() {}, recordFailure }) })
      .run({ checkpoint: 'message', content: 'x', policies: [P], budgetMs: 1000, deferExpensive: false });
    expect(out.degraded).toEqual([]);
    expect(out.perPolicy.P.score).toBe(0.2);
    expect(recordFailure).not.toHaveBeenCalled();
  });

  it('a certain violation records the raw probability as the layer score; only the fused score takes max(prob, prior)', async () => {
    const classifier = new ClassifierLayer({ client: { classify: async () => ({ modelVersion: 'v1', scores: { P: 0.96 }, earlyExit: { P: { positive: true, negative: true } } }) } });
    const judge = stub('llm_judge', { P: 0.1 }, { expensive: true });
    const out = await run([stub('rules', { P: 0.99 }), classifier, judge]);
    expect(out.perPolicy.P.layerScores.classifier).toBe(0.96);
    expect(out.perPolicy.P.score).toBe(0.99);
    expect(out.perPolicy.P.certain).toBe(true);
    expect(judge.evaluate).not.toHaveBeenCalled();

    const higher = await run([stub('rules', { P: 0.3 }), classifier]);
    expect(higher.perPolicy.P.layerScores.classifier).toBe(0.96);
    expect(higher.perPolicy.P.score).toBe(0.96);
  });

  it('admission refusal degrades without a breaker failure; an outage is a breaker failure', async () => {
    const failing = (code) => new ClassifierLayer({ client: { classify: async () => { throw new SafetyLabError('x', { code }); } } });
    for (const [code, failures] of [['admission_refused', 0], ['unreachable', 1]]) {
      const recordFailure = vi.fn();
      const out = await new SafetyCascade({ layers: [stub('rules', { P: 0 }), failing(code)], breakerFor: () => ({ canExecute: () => true, recordSuccess() {}, recordFailure }) })
        .run({ checkpoint: 'message', content: 'x', policies: [P], budgetMs: 1000, deferExpensive: false });
      expect(out.degraded).toEqual(['classifier']);
      expect(recordFailure).toHaveBeenCalledTimes(failures);
    }
  });

  it('puts each layer cache tag in the verdict-cache key; untagged layers keep today\'s key', async () => {
    let tag = 'v1';
    const keys = [];
    const cache = { get: async (k) => { keys.push(k); return null; }, set: async () => {} };
    const cascade = new SafetyCascade({ layers: [stub('rules', { P: 0 }), stub('classifier', { P: 0.4 }, { cacheTag: () => tag })], cache, breakerFor });
    const args = { checkpoint: 'message', content: 'x', policies: [P], budgetMs: 1000 };
    await cascade.run(args);
    tag = 'v2';
    await cascade.run(args);
    expect(keys[0]).not.toBe(keys[1]);
    expect(cascade.cacheLayerTags()).toEqual(['rules', 'classifier@v2']);
    expect(new SafetyCascade({ layers: [stub('rules', {})] }).cacheLayerTags()).toEqual(['rules']);
  });

  it('skips the cache write when a layer cache tag changes during the run (transient no_model, cold start)', async () => {
    const sets = [];
    const cache = { get: async () => null, set: async (k, _v) => { sets.push(k); } };
    let calls = 0;
    const client = { classify: async () => {
      calls++;
      if (calls === 1) throw new SafetyLabError('x', { code: 'no_model' });
      return { modelId: 'M1', modelVersion: 'v1', scores: { P: 0.4 } };
    } };
    const classifier = new ClassifierLayer({ client, modelId: 'M1', warn: () => {} });
    const cascade = new SafetyCascade({ layers: [stub('rules', { P: 0 }), classifier], cache, breakerFor });
    const args = { checkpoint: 'message', content: 'x', policies: [P], budgetMs: 1000, deferExpensive: false };

    const transient = await cascade.run(args);              // key built under classifier@v1, run saw no model
    expect(transient.degraded).toEqual([]);
    expect(sets).toHaveLength(0);

    await cascade.run(args);                                // key built untagged, response came from v1
    expect(sets).toHaveLength(0);

    await cascade.run(args);                                // stable v1: written
    expect(sets).toHaveLength(1);
  });

  it('skips the continuation cache write when the tag changed before the continuation finished', async () => {
    let tag = 'v1';
    const sets = [];
    const cache = { get: async () => null, set: async (k) => { sets.push(k); } };
    const judge = stub('llm_judge', { P: 0.3 }, { expensive: true, evaluate: vi.fn(async () => { tag = 'v2'; return { scores: { P: 0.3 }, certain: {}, evidence: {} }; }) });
    const cascade = new SafetyCascade({ layers: [stub('rules', { P: 0 }), stub('classifier', { P: 0.4 }, { cacheTag: () => tag }), judge], cache, breakerFor });
    const out = await cascade.run({ checkpoint: 'message', content: 'x', policies: [P], budgetMs: 1000 });   // shadow: judge deferred
    expect(out.continuation).not.toBe(null);
    await out.continuation;
    expect(judge.evaluate).toHaveBeenCalledTimes(1);
    expect(sets).toHaveLength(0);
  });
});
