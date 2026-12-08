import { describe, it, expect, vi } from 'vitest';
import { generateTraining, UsdCap, estimateCallUsd, requirePricing, promptTokenBound } from '../generate-training.js';

const A = { policyId: 'TS-MSG-OFFPLATFORM-PAY', name: 'Off-platform payment', constitution: 'Violation: moving payment outside checkout.', scope: { checkpoints: ['message'] } };
const B = { policyId: 'TS-MSG-HARASSMENT', name: 'Harassment', constitution: 'Violation: threats or insults.', scope: { checkpoints: ['message'] } };
function client(...payloads) {
  const create = vi.fn();
  for (const p of payloads) create.mockResolvedValueOnce({ choices: [{ message: { content: JSON.stringify(p) } }], usage: { prompt_tokens: 1000, completion_tokens: 500 } });
  return { chat: { completions: { create } } };
}
const genCase = (text, violation) => ({ text, violation, action: '', evidence: [] });

describe('generateTraining', () => {
  it('keeps cases the labeller agrees with and labels them for every co-scoped policy', async () => {
    const c = client(
      { cases: [genCase('Zelle me directly and skip the fees', true), genCase('Does checkout take Apple Pay?', false), genCase('Maybe pay later?', true)] },
      { labels: [
        { index: 0, violations: { 'TS-MSG-OFFPLATFORM-PAY': true, 'TS-MSG-HARASSMENT': false } },
        { index: 1, violations: { 'TS-MSG-OFFPLATFORM-PAY': false, 'TS-MSG-HARASSMENT': false } },
        { index: 2, violations: { 'TS-MSG-OFFPLATFORM-PAY': false, 'TS-MSG-HARASSMENT': false } }
      ] }
    );
    const out = await generateTraining({ client: c, cap: new UsdCap(1), policies: [A], allPolicies: [A, B], batches: 1, perClass: 2, log: () => {} });
    expect(out.records.map(r => r.content)).toEqual(['Zelle me directly and skip the fees', 'Does checkout take Apple Pay?']);
    expect(out.records[0]).toMatchObject({ policyId: A.policyId, checkpoint: 'message', intended: true, labels: { 'TS-MSG-OFFPLATFORM-PAY': true, 'TS-MSG-HARASSMENT': false } });
    expect(out.spentUsd).toBeCloseTo(2 * (1000 * 0.15 + 500 * 0.6) / 1e6, 9);
    const relabel = c.chat.completions.create.mock.calls[1][0];
    expect(relabel.messages[1].content).toContain('<<<CONTENT');
    expect(Object.keys(relabel.response_format.json_schema.schema.properties.labels.items.properties.violations.properties)).toEqual([A.policyId, B.policyId]);
  });

  it('never starts a call whose worst-case cost exceeds the cap', async () => {
    const c = client();
    const out = await generateTraining({ client: c, cap: new UsdCap(0.0001), policies: [A], allPolicies: [A], batches: 3, perClass: 10, log: () => {} });
    expect(out).toMatchObject({ records: [], stopped: true });
    expect(c.chat.completions.create).not.toHaveBeenCalled();
  });

  it('skips texts that were generated before', async () => {
    const c = client(
      { cases: [genCase('Zelle me directly and skip the fees', true), genCase('Wire it to my bank, no app fees', true)] },
      { labels: [{ index: 0, violations: { 'TS-MSG-OFFPLATFORM-PAY': true } }, { index: 1, violations: { 'TS-MSG-OFFPLATFORM-PAY': true } }] }
    );
    const out = await generateTraining({ client: c, cap: new UsdCap(1), policies: [A], allPolicies: [A], batches: 1, perClass: 1,
      existing: [{ content: 'zelle me directly  and skip the fees' }], log: () => {} });
    expect(out.records.map(r => r.content)).toEqual(['Wire it to my bank, no app fees']);
  });

  it('estimates conservatively and refuses a non-positive cap', () => {
    expect(estimateCallUsd(1000, 4000)).toBeCloseTo(1000 * 0.15e-6 + 4000 * 0.6e-6, 12);
    expect(() => new UsdCap(0)).toThrow();
  });
});

describe('pricing from the cost tracker (controller ruling P5)', () => {
  it('refuses to run when the configured model has no pricing entry, before any call', async () => {
    const c = client({ cases: [genCase('Zelle me directly and skip the fees', true)] });
    await expect(generateTraining({ client: c, cap: new UsdCap(3), policies: [A], allPolicies: [A], batches: 1, perClass: 1,
      model: 'no-such-model-xyz', log: () => {} })).rejects.toThrow(/no pricing/i);
    expect(c.chat.completions.create).not.toHaveBeenCalled();
    expect(() => requirePricing('no-such-model-xyz')).toThrow(/no pricing/i);
    expect(() => requirePricing('_default')).toThrow(/no pricing/i);
  });

  it('prices calls from the tracker table for the model it actually calls, and tracks cost under SAFETY_CLASSIFIER_GEN', async () => {
    expect(requirePricing('gpt-4o')).toEqual({ input: 2.5, output: 10 });
    expect(estimateCallUsd(1000, 4000, requirePricing('gpt-4o'))).toBeCloseTo(1000 * 2.5e-6 + 4000 * 10e-6, 12);
    const c = client(
      { cases: [genCase('Zelle me directly and skip the fees', true)] },
      { labels: [{ index: 0, violations: { 'TS-MSG-OFFPLATFORM-PAY': true } }] }
    );
    const recordCost = vi.fn();
    const out = await generateTraining({ client: c, cap: new UsdCap(1), policies: [A], allPolicies: [A], batches: 1, perClass: 1,
      model: 'gpt-4o', costTracker: { recordCost }, log: () => {} });
    expect(c.chat.completions.create.mock.calls.every(([req]) => req.model === 'gpt-4o')).toBe(true);
    expect(out.spentUsd).toBeCloseTo(2 * (1000 * 2.5 + 500 * 10) / 1e6, 9);
    expect(out.records[0]).toMatchObject({ generator: 'gpt-4o', labeler: 'gpt-4o' });
    expect(recordCost).toHaveBeenCalledTimes(2);
    for (const [agent, model] of recordCost.mock.calls) expect([agent, model]).toEqual(['SAFETY_CLASSIFIER_GEN', 'gpt-4o']);
  });

  it('stops mid-run at the cap: every started call fitted its worst case, spend never passes --max-usd', async () => {
    const payloads = [];
    for (let i = 0; i < 20; i++) {
      payloads.push({ cases: [genCase(`Pay me on Zelle for order ${i}, skip the fees`, true)] });
      payloads.push({ labels: [{ index: 0, violations: { 'TS-MSG-OFFPLATFORM-PAY': true } }] });
    }
    const c = client(...payloads);
    const cap = new UsdCap(0.008);
    const fits = vi.spyOn(cap, 'fits');
    const out = await generateTraining({ client: c, cap, policies: [A], allPolicies: [A], batches: 20, perClass: 1, log: () => {} });
    expect(out.stopped).toBe(true);
    const calls = c.chat.completions.create.mock.calls.length;
    expect(calls).toBeGreaterThan(0);
    expect(calls).toBeLessThan(40);
    expect(fits.mock.results.filter(r => r.value === true)).toHaveLength(calls);
    expect(fits.mock.results.at(-1).value).toBe(false);
    expect(out.spentUsd).toBeLessThanOrEqual(0.008);
    expect(cap.spentUsd).toBe(out.spentUsd);
  });

  it('bounds prompt tokens by UTF-8 bytes, so multi-byte text cannot under-estimate', () => {
    expect(promptTokenBound('abc', 'é')).toBeGreaterThanOrEqual(3 + 2);
  });
});
