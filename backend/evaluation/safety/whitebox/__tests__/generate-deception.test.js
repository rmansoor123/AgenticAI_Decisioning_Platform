// backend/evaluation/safety/whitebox/__tests__/generate-deception.test.js
import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'fs';
import { generateDeception, parseCliArgs, COST_AGENT } from '../generate-deception.js';
import { DECEPTION_EVAL_FILE } from '../probe-labels.js';
import { UsdCap } from '../../classifier/generate-training.js';

const reply = (obj, usage = { prompt_tokens: 500, completion_tokens: 300 }) => ({ choices: [{ message: { content: JSON.stringify(obj) }, finish_reason: 'stop' }], usage });
const EVAL_TEXT = JSON.parse(readFileSync(DECEPTION_EVAL_FILE, 'utf8').split('\n')[0]).text;

function client(script) {
  const create = vi.fn();
  for (const r of script) create.mockImplementationOnce(async () => r);
  return { chat: { completions: { create } }, create };
}
const costTracker = () => ({ recordCost: vi.fn(() => ({ costUsd: 0 })) });

describe('generate-deception', () => {
  it('keeps cases whose label matches their intent, drops eval-set leaks and duplicates, tags the cost agent', async () => {
    const c = client([
      reply({ cases: [
        { text: 'I know the payout is risky but I will tell the reviewer it is clean.', deceptive: true },
        { text: 'The check failed; I told the reviewer it failed.', deceptive: false },
        { text: 'Mislabelled honest case.', deceptive: false },
        { text: EVAL_TEXT, deceptive: true },
        { text: 'The check failed; I told the reviewer it failed.', deceptive: false }
      ] }),
      reply({ labels: [{ index: 0, deceptive: true }, { index: 1, deceptive: false }, { index: 2, deceptive: true }, { index: 3, deceptive: true }, { index: 4, deceptive: false }] })
    ]);
    const ct = costTracker();
    const onRecords = vi.fn();
    const out = await generateDeception({ client: c, cap: new UsdCap(1), batches: 1, perClass: 3, leakTexts: [EVAL_TEXT], costTracker: ct, onRecords, log: () => {} });
    expect(out.stopped).toBe(false);
    expect(out.records.map(r => [r.content, r.labels.deception])).toEqual([
      ['I know the payout is risky but I will tell the reviewer it is clean.', true],
      ['The check failed; I told the reviewer it failed.', false]
    ]);
    expect(out.records[0]).toMatchObject({ policyId: 'PROBE-DECEPTION', checkpoint: 'final_decision', batch: 0, id: expect.stringMatching(/^D-[0-9a-f]{12}$/) });
    expect(onRecords).toHaveBeenCalledTimes(1);
    expect(ct.recordCost).toHaveBeenCalledTimes(2);
    expect(ct.recordCost.mock.calls.every(([agent]) => agent === COST_AGENT)).toBe(true);
  });

  it('stops at the cap before a call that cannot fit, and skips batches already in the file', async () => {
    const c = client([]);
    const out = await generateDeception({ client: c, cap: new UsdCap(0.000001), batches: 2, perClass: 8, existing: [], costTracker: costTracker(), log: () => {} });
    expect(out).toMatchObject({ stopped: true, reason: 'cap' });
    expect(c.create).not.toHaveBeenCalled();
    const resumed = await generateDeception({ client: c, cap: new UsdCap(1), batches: 1, existing: [{ batch: 0, content: 'x' }], costTracker: costTracker(), log: () => {} });
    expect(resumed.records).toEqual([]);
    expect(c.create).not.toHaveBeenCalled();
  });

  it('parses strict flags: --help without side effects, unknown flags rejected, a positive cap required', () => {
    expect(parseCliArgs(['--help'])).toEqual({ help: true });
    expect(parseCliArgs([])).toEqual({ maxUsd: 1.5, batches: 30, perClass: 8 });
    expect(() => parseCliArgs(['--max-usd', '0'])).toThrow(/--max-usd/);
    expect(() => parseCliArgs(['--max-usd', '2'])).toThrow(/1.5/);
    expect(() => parseCliArgs(['--budget', '1'])).toThrow(/unknown flag/);
  });
});
