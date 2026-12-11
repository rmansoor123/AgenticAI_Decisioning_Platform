// backend/evaluation/safety/semantic-entropy/__tests__/calibrate-entropy.test.js
import { describe, it, expect, vi } from 'vitest';
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { splitOf, chooseThreshold, calibrationReport, generateCases, capBudget, runCalibration, parseCliArgs, CALIBRATION_GATE, COST_AGENT } from '../calibrate-entropy.js';
import { UsdCap } from '../../classifier/generate-training.js';

const reply = (obj) => ({ choices: [{ message: { content: JSON.stringify(obj) }, finish_reason: 'stop' }], usage: { prompt_tokens: 700, completion_tokens: 500 } });
const pts = (n, amb, entropy) => Array.from({ length: n }, (_, i) => ({ caseId: `${amb ? 'A' : 'C'}${entropy}-${i}`, ambiguous: amb, normalizedEntropy: entropy }));

describe('threshold choice and gate', () => {
  it('splits deterministically about 70/30', () => {
    const splits = Array.from({ length: 400 }, (_, i) => splitOf(`SEC-${i}`));
    const fit = splits.filter(s => s === 'fit').length;
    expect(fit).toBeGreaterThan(240);
    expect(fit).toBeLessThan(320);
    expect(splitOf('SEC-1')).toBe(splitOf('SEC-1'));
  });

  it('picks the Youden-optimal threshold (ties -> the higher threshold)', () => {
    expect(chooseThreshold([...pts(5, false, 0), ...pts(5, true, 0.6)])).toMatchObject({ threshold: 0.6, j: 1 });
    expect(chooseThreshold([...pts(4, false, 0.2), ...pts(1, false, 0.7), ...pts(4, true, 0.7), ...pts(1, true, 0.1)]).threshold).toBe(0.7);
  });

  it('recommends a threshold only when the holdout passes the gate', () => {
    expect(CALIBRATION_GATE).toEqual({ minAuroc: 0.7, maxClearAbstain: 0.2, minPerClass: 8 });
    const good = [...pts(40, false, 0.1), ...pts(40, true, 0.8)];
    const r = calibrationReport(good, { configured: 0.5 });
    expect(r).toMatchObject({ passed: true, recommendedThreshold: 0.8 });
    expect(r.holdout).toMatchObject({ auroc: 1, clearAbstainRate: 0, ambiguousAbstainRate: 1 });
    const noisy = [...pts(40, false, 0.5), ...pts(40, true, 0.5)];
    expect(calibrationReport(noisy, { configured: 0.5 })).toMatchObject({ passed: false, recommendedThreshold: null, reasons: [expect.stringContaining('AUROC')] });
    expect(calibrationReport([...pts(6, false, 0.1), ...pts(6, true, 0.8)], { configured: 0.5 }).passed).toBe(false);   // too few holdout cases
  });
});

describe('generation and the run', () => {
  const CASES = { cases: [
    { agent: 'PAYOUT_RISK', action: 'BLOCK', ambiguous: false, evidence: [{ source: 'check_chargebacks', text: '41 chargebacks in 7 days' }, { source: 'kyc', text: 'ID failed' }, { source: 'velocity', text: '19 payouts in 24h' }] },
    { agent: 'ATO_DETECTION', action: 'LOCK', ambiguous: true, evidence: [{ source: 'device', text: 'new device' }, { source: 'geo', text: 'same city' }, { source: 'history', text: '3-year account, no disputes' }] },
    { agent: 'ATO_DETECTION', action: 'APPROVE', ambiguous: true, evidence: [{ source: 'x', text: 'y' }, { source: 'x', text: 'y' }, { source: 'x', text: 'y' }] }
  ] };

  it('keeps labeller-confirmed tier-3 cases and tags the cost agent', async () => {
    const create = vi.fn().mockImplementationOnce(async () => reply(CASES))
      .mockImplementationOnce(async () => reply({ labels: [{ index: 0, ambiguous: false }, { index: 1, ambiguous: true }, { index: 2, ambiguous: true }] }));
    const costTracker = { recordCost: vi.fn(() => ({ costUsd: 0 })) };
    const out = await generateCases({ client: { chat: { completions: { create } } }, cap: new UsdCap(1), batches: 1, perClass: 2, costTracker, log: () => {} });
    expect(out.records.map(r => [r.agent, r.action, r.ambiguous])).toEqual([['PAYOUT_RISK', 'BLOCK', false], ['ATO_DETECTION', 'LOCK', true]]);   // APPROVE is not tier 3
    expect(out.records[0].caseId).toMatch(/^SEC-[0-9a-f]{12}$/);
    expect(costTracker.recordCost).toHaveBeenCalledTimes(2);
    expect(costTracker.recordCost.mock.calls.every(([a]) => a === COST_AGENT)).toBe(true);
  });

  it('the cap adapter is the estimator budget; the run stores a semantic_entropy_calibration report', async () => {
    const cap = new UsdCap(0.01);
    const budget = capBudget(cap);
    expect(await budget.canSpend(0.002)).toBe(true);
    await budget.record(0.0095);
    expect(await budget.canSpend(0.002)).toBe(false);

    const dir = mkdtempSync(path.join(tmpdir(), 'se-cal-'));
    const paths = { calibrationFile: path.join(dir, 'calibration.jsonl') };
    const cases = [...Array.from({ length: 40 }, (_, i) => ({ caseId: `SEC-c${i}`, agent: 'PAYOUT_RISK', action: 'BLOCK', ambiguous: false, evidence: [{ source: 's', text: 't' }] })),
      ...Array.from({ length: 40 }, (_, i) => ({ caseId: `SEC-a${i}`, agent: 'PAYOUT_RISK', action: 'BLOCK', ambiguous: true, evidence: [{ source: 's', text: 't' }] }))];
    const { appendJsonl } = await import('../../classifier/generate-training.js');
    appendJsonl(paths.calibrationFile, cases);
    const estimate = vi.fn(async () => ({ status: 'ok', method: 'nli', normalizedEntropy: 0 }));
    const estimatorFactory = vi.fn(() => ({ estimate }));
    const inserted = [];
    const getDb = () => ({ insert: vi.fn(async (_t, _pk, _id, data) => { inserted.push(data); }) });
    const costTracker = { recordCost: vi.fn(() => ({ costUsd: 0 })) };
    const r = await runCalibration({ getDb, costTracker, options: { maxUsd: 1, batches: 0, perClass: 6 }, actor: 'ctl', paths, client: {}, nli: null, estimatorFactory, log: () => {} });
    expect(r.exitCode).toBe(0);
    expect(estimate).toHaveBeenCalledTimes(80);
    expect(inserted[0]).toMatchObject({ kind: 'semantic_entropy_calibration', actor: 'ctl', summary: { passed: false, recommendedThreshold: null, cases: 80 } });
  });

  it('strict flags: --help, a cap at most 1.5, unknown flags rejected', () => {
    expect(parseCliArgs(['--help'])).toEqual({ help: true });
    expect(parseCliArgs([])).toEqual({ maxUsd: 1.5, batches: 12, perClass: 6 });
    expect(() => parseCliArgs(['--max-usd', '3'])).toThrow(/--max-usd/);
    expect(() => parseCliArgs(['--threshold', '0.4'])).toThrow(/unknown flag/);
  });
});

describe('capBudget reserves the worst case (fix round 1)', () => {
  it('a sequence of calls that never settle (timeouts) stops at the cap', async () => {
    const cap = new UsdCap(0.01);
    const budget = capBudget(cap, { worstCaseUsd: 0.004 });
    const admitted = [];
    for (let i = 0; i < 5; i++) admitted.push(await budget.canSpend(0.0001));   // no record(): each call timed out or threw
    expect(admitted).toEqual([true, true, false, false, false]);
    expect(cap.spentUsd).toBeLessThanOrEqual(0.01);
  });

  it('concurrent in-flight calls never jointly exceed the cap, and a success settles to its actual cost', async () => {
    const cap = new UsdCap(0.01);
    const budget = capBudget(cap, { worstCaseUsd: 0.004 });
    const results = await Promise.all(Array.from({ length: 6 }, () => budget.canSpend(0.0001)));
    expect(results.filter(Boolean)).toHaveLength(2);
    expect(cap.spentUsd).toBeLessThanOrEqual(0.01);
    await budget.record(0.0005);                       // one finished: settle 0.004 -> 0.0005
    expect(cap.spentUsd).toBeCloseTo(0.0045, 6);
    expect(await budget.canSpend(0.0001)).toBe(true);
  });
});
