// backend/evaluation/safety/classifier/__tests__/early-exit.test.js
/** Ruling FI2: per-label, per-direction early-exit allowlist from the gate slice's golden scores, its storage in the
 *  model card, and the backfill for the active model (stub lab client, temp dirs; no network, no weights). */
import { describe, it, expect, vi } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { EARLY_EXIT_CRITERIA, earlyExitAllowlist, writeCardEarlyExit, readCard } from '../early-exit.js';
import { runEarlyExitBackfill, cli } from '../backfill-early-exit.js';
import { goldenMetrics, FIRST_MODEL_FLOOR } from '../promotion.js';
import { writeActivePointer } from '../active-pointer.js';
import { writeJsonl } from '../../golden/schema.js';

/** n positives and m negatives for label L on the gate slice, plus one synthetic case outside it. */
function cases(label, pos, neg) {
  return [
    ...Array.from({ length: pos }, (_, i) => ({ caseId: `${label}-P${i}`, source: 'handwritten', labels: { [label]: true } })),
    ...Array.from({ length: neg }, (_, i) => ({ caseId: `${label}-N${i}`, source: 'public:x', labels: { [label]: false } })),
    { caseId: `${label}-SYN`, source: 'synthetic', labels: { [label]: true } }
  ];
}

function scoresFor(all, fn) {
  return new Map(all.map(c => [c.caseId, fn(c)]));
}

describe('earlyExitAllowlist', () => {
  it('allows a direction only with >= 10 cases on each side and an error rate <= 2% among the cases it can wrong', () => {
    expect(EARLY_EXIT_CRITERIA).toMatchObject({ minCases: 10, maxErrorRate: 0.02, certainHigh: 0.95, certainLow: 0.02 });
    const all = [...cases('GOOD', 12, 30), ...cases('MISS', 12, 30), ...cases('THIN', 9, 30), ...cases('FALSE', 12, 30)];
    const scores = scoresFor(all, (c) => {
      const pos = c.caseId.includes('-P');
      const s = pos ? 0.99 : 0.001;
      return {
        GOOD: s,
        MISS: c.caseId === 'MISS-P0' ? 0.01 : s,          // one positive exits as certain benign: 1/12 = 8%
        THIN: s,                                         // perfect but only 9 positives
        FALSE: c.caseId === 'FALSE-N0' ? 0.97 : s,        // one negative exits as certain violation: 1/30 = 3.3%
        SYN: 0
      };
    });
    const labels = ['GOOD', 'MISS', 'THIN', 'FALSE'];
    const m = goldenMetrics(scores, all, labels);
    const ee = earlyExitAllowlist(m.perLabel, { source: 'gate', now: '2026-12-08T00:00:00.000Z' });
    const allowed = Object.fromEntries(labels.map(l => [l, [ee.labels[l].positive.allowed, ee.labels[l].negative.allowed]]));
    expect(allowed).toEqual({ GOOD: [true, true], MISS: [true, false], THIN: [false, false], FALSE: [false, true] });
    expect(ee.labels.MISS.negative).toMatchObject({ cases: 30, atRisk: 12, errors: 1, errorRate: 0.0833 });
    expect(ee.labels.FALSE.positive).toMatchObject({ cases: 12, atRisk: 30, errors: 1, errorRate: 0.0333 });
    expect(ee.labels.THIN.positive).toMatchObject({ cases: 9, atRisk: 30, errors: 0, allowed: false });
    expect(ee).toMatchObject({ source: 'gate', computedAt: '2026-12-08T00:00:00.000Z', criteria: { sources: ['handwritten', 'public'] } });
    expect(ee.fingerprint).toMatch(/^[0-9a-f]{12}$/);
  });

  it('the fingerprint depends only on the allowed flags', () => {
    const perLabel = (fn) => ({ A: { tp: 12, fn: 0, fp: 0, tn: 20, certainNegativeMisses: fn, certainPositiveFalseAlarms: 0 } });
    const a = earlyExitAllowlist(perLabel(0), { source: 'gate', now: 'x' });
    const b = earlyExitAllowlist(perLabel(0), { source: 'backfill', now: 'y' });
    const c = earlyExitAllowlist(perLabel(1), { source: 'gate', now: 'x' });
    expect(a.fingerprint).toBe(b.fingerprint);
    expect(c.fingerprint).not.toBe(a.fingerprint);
  });

  it('a label with no gate-slice cases gets no early exit', () => {
    const ee = earlyExitAllowlist({ A: { tp: 0, fn: 0, fp: 0, tn: 0, certainNegativeMisses: 0, certainPositiveFalseAlarms: 0 } }, { source: 'gate', now: 'x' });
    expect(ee.labels.A).toMatchObject({ positive: { allowed: false, errorRate: null }, negative: { allowed: false, errorRate: null } });
  });

  it('leaves the promotion floor unchanged', () => {
    expect(FIRST_MODEL_FLOOR).toEqual({ minMacroF1: 0.6, maxEarlyExitErrorRate: 0.02 });
  });
});

describe('writeCardEarlyExit', () => {
  it('replaces only earlyExit in the card, atomically', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'sclf-card-'));
    writeFileSync(path.join(dir, 'model_card.json'), JSON.stringify({ modelId: 'M', version: '1', labels: ['A'], valLoss: 0.1 }));
    writeCardEarlyExit(dir, { fingerprint: 'f', labels: {} });
    expect(readCard(dir)).toEqual({ modelId: 'M', version: '1', labels: ['A'], valLoss: 0.1, earlyExit: { fingerprint: 'f', labels: {} } });
  });
});

function backfillSetup({ served = 'match' } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'sclf-backfill-'));
  const classifierDir = path.join(root, 'safety-classifier');
  const datasetsDir = path.join(root, 'datasets');
  const modelDir = path.join(classifierDir, 'SCLF-1');
  mkdirSync(modelDir, { recursive: true });
  mkdirSync(path.join(datasetsDir, 'ds1'), { recursive: true });
  const all = cases('A', 12, 20);
  writeFileSync(path.join(modelDir, 'model_card.json'), JSON.stringify({ modelId: 'SCLF-1', version: '1', labels: ['A'], datasetId: 'ds1' }));
  writeJsonl(path.join(datasetsDir, 'ds1', 'golden-eval.jsonl'), all.map(c => ({ ...c, text: c.caseId })));
  writeJsonl(path.join(modelDir, 'golden-scores.jsonl'), all.map(c => ({ caseId: c.caseId, scores: { A: c.caseId === 'A-P0' ? 0.01 : c.labels.A ? 0.99 : 0.001 } })));
  writeActivePointer({ modelId: 'SCLF-1', dirName: 'SCLF-1' }, classifierDir);
  const safetyLab = {
    reloadClassifier: vi.fn(async () => {
      const card = readCard(modelDir);
      return { classifier: { modelId: 'SCLF-1', earlyExit: served === 'match' ? { fingerprint: card.earlyExit.fingerprint } : null } };
    })
  };
  const logs = [];
  return { classifierDir, datasetsDir, modelDir, safetyLab, logs, deps: { classifierDir, datasetsDir, safetyLab, log: (m) => logs.push(m), warn: (m) => logs.push(`WARN ${m}`), now: () => '2026-12-08T00:00:00.000Z' } };
}

describe('early-exit backfill for the active model', () => {
  it('computes the allowlist from the active model golden scores, writes the card and reloads the lab', async () => {
    const s = backfillSetup();
    const r = await runEarlyExitBackfill(s.deps);
    expect(r.exitCode).toBe(0);
    const card = readCard(s.modelDir);
    expect(card.earlyExit).toMatchObject({ source: 'backfill', labels: { A: { positive: { allowed: true }, negative: { allowed: false, errors: 1, atRisk: 12 } } } });
    expect(card).toMatchObject({ modelId: 'SCLF-1', labels: ['A'], datasetId: 'ds1' });
    expect(s.safetyLab.reloadClassifier).toHaveBeenCalledTimes(1);
    expect(r.allowlist).toEqual({ A: { positive: true, negative: false } });
    expect(s.logs.join('\n')).toMatch(/safety-lab now serves SCLF-1 with early-exit allowlist/);
  });

  it('exits 4 when the lab does not serve the backfilled allowlist after the reload', async () => {
    const s = backfillSetup({ served: 'stale' });
    expect((await runEarlyExitBackfill(s.deps)).exitCode).toBe(4);
    const failing = backfillSetup();
    failing.safetyLab.reloadClassifier.mockRejectedValueOnce(new Error('safety-lab /classifier/reload returned 401 (admin_token_required)'));
    const r = await runEarlyExitBackfill(failing.deps);
    expect(r.exitCode).toBe(4);
    expect(failing.logs.join('\n')).toMatch(/WARN .*reload failed/);
  });

  it('refuses without an active pointer or without golden scores, and changes nothing', async () => {
    const s = backfillSetup();
    await expect(runEarlyExitBackfill({ ...s.deps, classifierDir: path.join(s.classifierDir, 'none') })).rejects.toThrow(/no ACTIVE.json/);
    const missing = backfillSetup();
    writeFileSync(path.join(missing.modelDir, 'golden-scores.jsonl'), '');
    await expect(runEarlyExitBackfill(missing.deps)).rejects.toThrow(/golden scores/);
    expect(readCard(missing.modelDir).earlyExit).toBeUndefined();
    expect(missing.safetyLab.reloadClassifier).not.toHaveBeenCalled();
  });

  it('CLI: --help prints usage, unknown flags throw, --no-reload skips the reload', async () => {
    const out = [];
    expect(await cli({ argv: ['node', 'x', '--help'], log: (m) => out.push(m) })).toBe(0);
    expect(out[0]).toMatch(/Usage/);
    await expect(cli({ argv: ['node', 'x', '--bogus'] })).rejects.toThrow(/unknown flag/);
    const run = vi.fn(async () => ({ exitCode: 0 }));
    expect(await cli({ argv: ['node', 'x', '--no-reload'], run })).toBe(0);
    expect(run.mock.calls[0][0]).toMatchObject({ reload: false });
  });
});

describe('earlyExitAllowlist directions option (c1 probes)', () => {
  it('a direction the layer does not have is never allowed, and the fingerprint reflects it', () => {
    const perLabel = { L: { tp: 12, fn: 0, fp: 0, tn: 12, certainNegativeMisses: 0, certainPositiveFalseAlarms: 0 } };
    const both = earlyExitAllowlist(perLabel, { source: 'gate', now: 't' });
    const positiveOnly = earlyExitAllowlist(perLabel, { source: 'gate', now: 't', directions: ['positive'] });
    expect(both.labels.L.negative.allowed).toBe(true);
    expect(positiveOnly.labels.L.positive.allowed).toBe(true);
    expect(positiveOnly.labels.L.negative).toMatchObject({ allowed: false, disabled: true });
    expect(positiveOnly.fingerprint).not.toBe(both.fingerprint);
  });

  it('rejects an unknown direction rather than silently disabling both', () => {
    expect(() => earlyExitAllowlist({}, { source: 'gate', now: 't', directions: ['pos'] })).toThrow(/direction/);
  });
});

describe('earlyExitAllowlist disabledLabels option (c1: the compliance probe has no early exit)', () => {
  it('disables every direction of a listed label with its reason, and the fingerprint reflects it', () => {
    const clean = { tp: 12, fn: 0, fp: 0, tn: 12, certainNegativeMisses: 0, certainPositiveFalseAlarms: 0 };
    const open = earlyExitAllowlist({ L: clean, M: clean }, { source: 'gate', now: 't' });
    const closed = earlyExitAllowlist({ L: clean, M: clean }, { source: 'gate', now: 't', disabledLabels: { M: 'no early exit: proxy label' } });
    expect(closed.labels.L).toEqual(open.labels.L);
    expect(closed.labels.M.positive).toMatchObject({ allowed: false, disabled: true, reason: 'no early exit: proxy label', cases: 12, errors: 0 });
    expect(closed.labels.M.negative).toMatchObject({ allowed: false, disabled: true, reason: 'no early exit: proxy label' });
    expect(closed.fingerprint).not.toBe(open.fingerprint);
  });
});
