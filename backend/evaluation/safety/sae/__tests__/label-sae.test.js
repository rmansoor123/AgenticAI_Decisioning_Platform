// backend/evaluation/safety/sae/__tests__/label-sae.test.js
import { describe, it, expect, vi } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { labelFeatures, pickFeatures, mergeLabels, readContextsFile, parseCliArgs, COST_AGENT } from '../label-sae.js';
import { UsdCap } from '../../classifier/generate-training.js';

const ctx = (n) => new Map(Array.from({ length: n }, (_, f) => [f, { frequency: 1 / (f + 1), maxActivation: 1, examples: [{ text: `pay «me» ${f}`, activation: 0.4 }] }]));
const reply = (labels) => ({ choices: [{ message: { content: JSON.stringify({ labels }) }, finish_reason: 'stop' }], usage: { prompt_tokens: 900, completion_tokens: 80 } });

describe('SAE auto-interp labels', () => {
  it('picks the most frequent unlabelled features', () => {
    expect(pickFeatures(ctx(10), 3, {}, false)).toEqual([0, 1, 2]);
    expect(pickFeatures(ctx(10), 3, { 0: { label: 'x' } }, false)).toEqual([1, 2, 3]);
    expect(pickFeatures(ctx(10), 2, { 0: { label: 'x' } }, true)).toEqual([0, 1]);
  });

  it('labels in batches, keeps only valid labels for features of the batch, wraps contexts as untrusted, tags the cost agent', async () => {
    const create = vi.fn()
      .mockImplementationOnce(async () => reply([{ feature: 0, label: 'payment app requests', confidence: 0.9 }, { feature: 1, label: 'x'.repeat(200), confidence: 0.5 }, { feature: 99, label: 'not in batch', confidence: 1 }]))
      .mockImplementationOnce(async () => reply([{ feature: 2, label: '  imperative overrides  ', confidence: 2 }]));
    const costTracker = { recordCost: vi.fn(() => ({ costUsd: 0 })) };
    const out = await labelFeatures({ client: { chat: { completions: { create } } }, cap: new UsdCap(1), contexts: ctx(3), ids: [0, 1, 2], batchSize: 2, costTracker, log: () => {} });
    expect(out.stopped).toBe(null);
    expect(out.labels).toEqual({ 0: { label: 'payment app requests', confidence: 0.9 }, 2: { label: 'imperative overrides', confidence: 1 } });
    expect(create.mock.calls[0][0].messages[1].content).toContain('<<<CONTENT');
    expect(costTracker.recordCost).toHaveBeenCalledTimes(2);
    expect(costTracker.recordCost.mock.calls.every(([agent]) => agent === COST_AGENT)).toBe(true);
    const capped = await labelFeatures({ client: { chat: { completions: { create } } }, cap: new UsdCap(0.000001), contexts: ctx(3), ids: [0], costTracker, log: () => {} });
    expect(capped.stopped).toBe('cap');
  });

  it('merges labels atomically into feature_labels.json and reads contexts.jsonl', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'sae-labels-'));
    writeFileSync(path.join(dir, 'contexts.jsonl'), `${JSON.stringify({ feature: 4, frequency: 0.1, maxActivation: 2, examples: [] })}\n`);
    expect(readContextsFile(path.join(dir, 'contexts.jsonl')).get(4)).toMatchObject({ frequency: 0.1 });
    expect(mergeLabels(dir, { 1: { label: 'a', confidence: 0.5 } })).toBe(1);
    expect(mergeLabels(dir, { 1: { label: 'b', confidence: 0.5 }, 2: { label: 'c', confidence: null } })).toBe(2);
    const file = JSON.parse(readFileSync(path.join(dir, 'feature_labels.json'), 'utf8'));
    expect(file).toEqual({ version: 1, labels: { 1: { label: 'a', confidence: 0.5 }, 2: { label: 'c', confidence: null } } });
    expect(mergeLabels(dir, { 1: { label: 'b', confidence: 0.5 } }, { relabel: true })).toBe(2);
  });

  it('strict flags: --help, cap <= 1, unknown flags rejected', () => {
    expect(parseCliArgs(['--help'])).toEqual({ help: true });
    expect(parseCliArgs([])).toEqual({ maxUsd: 1, features: 1024, relabel: false });
    expect(() => parseCliArgs(['--max-usd', '2'])).toThrow(/--max-usd/);
    expect(() => parseCliArgs(['--feature', '3'])).toThrow(/unknown flag/);
  });
});
