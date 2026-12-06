import { describe, it, expect } from 'vitest';
import { erroredCase, partitionResults, planMetricsRecording } from '../recording.js';

const m = (tp, fp, fn, tn) => ({ n: tp + fp + fn + tn, tp, fp, fn, tn });
const full = (over = {}) => ({
  errors: 0,
  degradedRate: 0,
  perPolicy: {
    P1: { all: m(30, 1, 6, 80), bySource: { handwritten: m(10, 0, 2, 12), 'public': m(20, 1, 4, 40), synthetic: m(0, 0, 0, 28) } },
    P2: { all: m(0, 0, 0, 10), bySource: { synthetic: m(0, 0, 0, 10) } },
    P3: { all: m(5, 0, 1, 10), bySource: { 'public': m(5, 0, 1, 10) } }
  },
  ...over
});
const opts = (over = {}) => ({ runId: 'SEVAL-1', goldenSha: 'abc123', limit: 0, noRecord: false, ...over });

describe('partitionResults', () => {
  it('separates errored cases by the explicit sentinel, even with an empty message', () => {
    const raw = [{ caseId: 'A', results: {} }, erroredCase('B', new Error('')), erroredCase('C', { message: undefined }), null];
    const { records, errored } = partitionResults(raw);
    expect(records.map(r => r.caseId)).toEqual(['A']);
    expect(errored.map(r => r.caseId)).toEqual(['B', 'C']);
    expect(errored[0]).toMatchObject({ errored: true, error: '' });
  });
});

describe('planMetricsRecording', () => {
  it('records the non-synthetic slice with in-domain samples and goldenSha in the source', () => {
    const plan = planMetricsRecording(full(), opts());
    expect(plan.record).toBe(true);
    const p1 = plan.entries.find(e => e.policyId === 'P1');
    expect(p1.metrics).toMatchObject({ sampleSize: 89, inDomainSamples: 24 });
    expect(p1.metrics.precision).toBeCloseTo(30 / 31);
    expect(p1.source).toBe('golden-set:SEVAL-1:golden-abc123:non-synthetic');
    expect(plan.entries.find(e => e.policyId === 'P3').metrics.inDomainSamples).toBe(0);
    expect(plan.entries.find(e => e.policyId === 'P2')).toBeUndefined();
  });

  it('skips recording when any full-config case errored', () => {
    const plan = planMetricsRecording(full({ errors: 2 }), opts());
    expect(plan).toMatchObject({ record: false, entries: [] });
    expect(plan.reason).toMatch(/2 case\(s\) errored/);
  });

  it('skips recording when any full-config case degraded', () => {
    const plan = planMetricsRecording(full({ degradedRate: 0.01 }), opts());
    expect(plan.record).toBe(false);
    expect(plan.reason).toMatch(/degraded/);
  });

  it('keeps the existing --limit and --no-record-metrics skips', () => {
    expect(planMetricsRecording(full(), opts({ limit: 15 })).reason).toMatch(/--limit/);
    expect(planMetricsRecording(full(), opts({ noRecord: true })).reason).toMatch(/--no-record-metrics/);
  });

  it('skips when the full config did not run', () => {
    expect(planMetricsRecording(undefined, opts()).record).toBe(false);
  });
});
