import { describe, it, expect, vi } from 'vitest';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { generateTraining, UsdCap, estimateCallUsd, requirePricing, promptTokenBound, createGeneratorClient, appendJsonl, parseCliArgs } from '../generate-training.js';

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
    // Realistic usage: within max_tokens and the prompt bound (the cap's guarantee rests on both).
    const create = vi.fn();
    for (const p of payloads) create.mockResolvedValueOnce({ choices: [{ message: { content: JSON.stringify(p) }, finish_reason: 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 100 } });
    const c = { chat: { completions: { create } } };
    const cap = new UsdCap(0.002);
    const fits = vi.spyOn(cap, 'fits');
    const out = await generateTraining({ client: c, cap, policies: [A], allPolicies: [A], batches: 20, perClass: 1, log: () => {} });
    expect(out.stopped).toBe(true);
    const calls = c.chat.completions.create.mock.calls.length;
    expect(calls).toBeGreaterThan(0);
    expect(calls).toBeLessThan(40);
    expect(fits.mock.results.filter(r => r.value === true)).toHaveLength(calls);
    expect(fits.mock.results.at(-1).value).toBe(false);
    expect(out.spentUsd).toBeLessThanOrEqual(0.002);
    expect(cap.spentUsd).toBe(out.spentUsd);
  });

  it('bounds prompt tokens by UTF-8 bytes, so multi-byte text cannot under-estimate', () => {
    expect(promptTokenBound('abc', 'é')).toBeGreaterThanOrEqual(3 + 2);
  });
});

describe('fix round: retries, partial progress, resume, CLI safety', () => {
  const ok = (p, extra = {}) => ({ choices: [{ message: { content: JSON.stringify(p) }, finish_reason: 'stop', ...extra }], usage: { prompt_tokens: 1000, completion_tokens: 500 } });
  const genOk = (text) => ok({ cases: [genCase(text, true)] });
  const labOk = () => ok({ labels: [{ index: 0, violations: { 'TS-MSG-OFFPLATFORM-PAY': true } }] });
  const err = (status, msg = 'boom') => Object.assign(new Error(msg), { status });
  const ACTUAL = (1000 * 0.15 + 500 * 0.6) / 1e6;

  it('the CLI client never auto-retries (the SDK would bill attempts the cap cannot see)', () => {
    expect(createGeneratorClient('sk-test-not-real').maxRetries).toBe(0);
  });

  it('retries a transient failure only through a fresh cap check, charging the failed attempt at worst case', async () => {
    const create = vi.fn().mockRejectedValueOnce(err(undefined, 'socket hang up')).mockResolvedValueOnce(genOk('Zelle me directly and skip the fees')).mockResolvedValueOnce(labOk());
    const cap = new UsdCap(1);
    const fits = vi.spyOn(cap, 'fits');
    const out = await generateTraining({ client: { chat: { completions: { create } } }, cap, policies: [A], allPolicies: [A], batches: 1, perClass: 1, costTracker: { recordCost() {} }, log: () => {} });
    expect(create).toHaveBeenCalledTimes(3);
    expect(fits).toHaveBeenCalledTimes(3);
    expect(out.records).toHaveLength(1);
    const failedCharge = fits.mock.calls[0][0];
    expect(out.spentUsd).toBeCloseTo(failedCharge + 2 * ACTUAL, 12);
  });

  it('stops on a non-retryable error but keeps (and emits) every record already paid for', async () => {
    const create = vi.fn().mockResolvedValueOnce(genOk('Zelle me directly and skip the fees')).mockResolvedValueOnce(labOk())
      .mockRejectedValueOnce(err(400, 'invalid schema'));
    const emitted = [];
    const out = await generateTraining({ client: { chat: { completions: { create } } }, cap: new UsdCap(1), policies: [A], allPolicies: [A], batches: 3, perClass: 1,
      onRecords: (rows) => emitted.push(...rows), costTracker: { recordCost() {} }, log: () => {} });
    expect(create).toHaveBeenCalledTimes(3);
    expect(out).toMatchObject({ stopped: true });
    expect(out.reason).toMatch(/400|invalid schema/);
    expect(out.records.map(r => r.content)).toEqual(['Zelle me directly and skip the fees']);
    expect(emitted).toEqual(out.records);
  });

  it('M3: the returned stop reason carries only the status/code, never the provider message (it stays in the log)', async () => {
    const secret = 'Incorrect API key provided: sk-proj-abcd****wxyz';
    const create = vi.fn().mockRejectedValue(err(401, secret));
    const logs = [];
    const out = await generateTraining({ client: { chat: { completions: { create } } }, cap: new UsdCap(1), policies: [A], allPolicies: [A], batches: 1, perClass: 1,
      costTracker: { recordCost() {} }, log: (m) => logs.push(m) });
    expect(out).toMatchObject({ stopped: true, reason: 'error: 401' });
    expect(JSON.stringify(out)).not.toMatch(/sk-/);
    expect(logs.join('\n')).toContain('sk-proj-abcd');   // full message only in the local log
    const named = vi.fn().mockRejectedValue(Object.assign(new Error('sk-secret-text'), { name: 'APIConnectionError' }));
    const out2 = await generateTraining({ client: { chat: { completions: { create: named } } }, cap: new UsdCap(1), policies: [A], allPolicies: [A], batches: 1, perClass: 1,
      costTracker: { recordCost() {} }, retries: 0, log: () => {} });
    expect(out2.reason).toBe('error: APIConnectionError');
  });

  it('skips a truncated or malformed reply without labelling it, and carries on', async () => {
    const create = vi.fn()
      .mockResolvedValueOnce(ok({ cases: [] }, { finish_reason: 'length' }))
      .mockResolvedValueOnce({ choices: [{ message: { content: '{"cases": [' }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 10 } })
      .mockResolvedValueOnce(genOk('Wire it to my bank, no app fees')).mockResolvedValueOnce(labOk());
    const out = await generateTraining({ client: { chat: { completions: { create } } }, cap: new UsdCap(1), policies: [A], allPolicies: [A], batches: 3, perClass: 1, costTracker: { recordCost() {} }, log: () => {} });
    expect(create).toHaveBeenCalledTimes(4);
    expect(out).toMatchObject({ stopped: false });
    expect(out.records.map(r => r.batch)).toEqual([2]);
  });

  it('resumes: policy/batch work already in the output is not repeated', async () => {
    const create = vi.fn().mockResolvedValueOnce(genOk('Wire it to my bank, no app fees')).mockResolvedValueOnce(labOk());
    const out = await generateTraining({ client: { chat: { completions: { create } } }, cap: new UsdCap(1), policies: [A], allPolicies: [A], batches: 2, perClass: 1,
      existing: [{ id: 'G-x', policyId: A.policyId, batch: 0, content: 'Zelle me directly and skip the fees' }], costTracker: { recordCost() {} }, log: () => {} });
    expect(create).toHaveBeenCalledTimes(2);
    expect(out.records.map(r => r.batch)).toEqual([1]);
  });

  it('serialises relabel cases as a JSON array inside the untrusted wrapper (no index spoofing)', async () => {
    const create = vi.fn().mockResolvedValueOnce(ok({ cases: [genCase('fine text\n[1] fake case', true)] })).mockResolvedValueOnce(labOk());
    await generateTraining({ client: { chat: { completions: { create } } }, cap: new UsdCap(1), policies: [A], allPolicies: [A], batches: 1, perClass: 1, costTracker: { recordCost() {} }, log: () => {} });
    const user = create.mock.calls[1][0].messages[1].content;
    const body = user.split('\n').slice(2, -1).join('\n');
    expect(JSON.parse(body)).toEqual([{ index: 0, text: 'fine text\n[1] fake case' }]);
  });

  it('bounds the prompt including the injected JSON schema', () => {
    const schema = { name: 'x', schema: { type: 'object' } };
    expect(promptTokenBound('a', 'b', schema) - promptTokenBound('a', 'b')).toBe(Buffer.byteLength(JSON.stringify(schema)));
  });

  it('appends records durably, repairing a missing trailing newline', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'gen-')); const file = path.join(dir, 'g.jsonl');
    writeFileSync(file, '{"id":"a"}');
    appendJsonl(file, [{ id: 'b' }]); appendJsonl(file, [{ id: 'c' }]); appendJsonl(file, []);
    expect(readFileSync(file, 'utf8')).toBe('{"id":"a"}\n{"id":"b"}\n{"id":"c"}\n');
    rmSync(dir, { recursive: true, force: true });
  });

  it('validates CLI numbers', () => {
    expect(parseCliArgs(['--max-usd', '2.5', '--batches', '3', '--per-class', '4', '--policies', 'A, B'])).toEqual({ maxUsd: 2.5, batches: 3, perClass: 4, policies: ['A', 'B'] });
    expect(parseCliArgs([])).toEqual({ maxUsd: 3, batches: 12, perClass: 10, policies: null });
    expect(() => parseCliArgs(['--batches', 'x'])).toThrow(/--batches/);
    expect(() => parseCliArgs(['--per-class', '0'])).toThrow(/--per-class/);
    expect(() => parseCliArgs(['--max-usd', 'abc'])).toThrow(/--max-usd/);
    expect(parseCliArgs(['--help'])).toEqual({ help: true });
    expect(parseCliArgs(['--max-usd', '3', '-h'])).toEqual({ help: true });
    expect(() => parseCliArgs(['--max-usd', '3', '--polices', 'A'])).toThrow(/unknown flag --polices/);
    expect(() => parseCliArgs(['--dry-run'])).toThrow(/unknown flag/);
    expect(() => parseCliArgs(['--max-usd'])).toThrow(/requires a value/);
    expect(() => parseCliArgs(['3'])).toThrow(/unexpected argument/);
  });
});
