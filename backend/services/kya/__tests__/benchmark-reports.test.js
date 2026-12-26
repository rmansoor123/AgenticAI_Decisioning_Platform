// plan K3 Task 8a: only known, committed reports are read, and only whitelisted fields of them are served.
import { describe, it, expect } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { pathToFileURL } from 'url';
import { DETECTOR_TARGETS, PAGE_REPORTS, REPORTS, REPORTS_DIR, hijackEvaluation, readReport, reportView, benchmarkReports } from '../benchmark-reports.js';
import { HIJACK_CONFIG } from '../hijack.js';
import { LIMIT_PERCENT, outcomeOf } from '../../../evaluation/kya/hijack-classifier/threshold.js';
import { KYA_K3_HELD_OUT_SEEDS, KYA_K3_BENCHMARK_SEEDS } from '../../../evaluation/kya/seeds.js';

const temp = () => { const dir = mkdtempSync(path.join(tmpdir(), 'kya-reports-')); return { dir, url: pathToFileURL(`${dir}/`) }; };
const span = (seeds) => `${seeds[0]}-${seeds.at(-1)}`;

describe('report names', () => {
  it('are the held-out run and the four benchmark configurations of the frozen seeds, and exist', () => {
    expect(REPORTS.map(r => r.file)).toEqual([`kya-farm-held-out-${span(KYA_K3_HELD_OUT_SEEDS)}.json`, ...['rules', 'rules_farms', 'rules_model', 'all'].map(c => `benchmark/kya-benchmark-${c}-${span(KYA_K3_BENCHMARK_SEEDS)}.json`)]);
    for (const r of REPORTS) expect(readReport(r.file, REPORTS_DIR), r.file).not.toBeNull();
  });
  it('a path, another name or a link is refused', () => {
    const { dir, url } = temp();
    writeFileSync(path.join(dir, 'secret.json'), '{"a":1}');
    for (const name of ['../secret.json', 'benchmark/../secret.json', '/etc/passwd', 'secret.json', 'kya-farm-held-out-3301-3306.json/..', '']) expect(() => readReport(name, url), name).toThrow('report_name_refused');
    symlinkSync(path.join(dir, 'secret.json'), path.join(dir, REPORTS[0].file));
    expect(readReport(REPORTS[0].file, url)).toBeNull();
  });
  it('a missing or broken file is said to be unavailable', () => {
    const { dir, url } = temp();
    mkdirSync(path.join(dir, 'benchmark'));
    writeFileSync(path.join(dir, REPORTS[1].file), '{');
    expect(benchmarkReports(url).map(r => r.available)).toEqual([false, false, false, false, false]);
  });
});

describe('the whitelist', () => {
  const raw = JSON.parse(readFileSync(new URL(REPORTS[0].file, REPORTS_DIR), 'utf8'));
  it('serves no other field, at any depth', () => {
    const planted = structuredClone(raw);
    planted.secretTop = 'PLANTED'; planted.farms.secret = 'PLANTED'; planted.lookalikes.perKind.office.secret = 'PLANTED'; planted.targets[0].secret = 'PLANTED';
    planted.model.secret = 'PLANTED'; planted.money.fraud.secret = 'PLANTED'; planted.limits = [...planted.limits, { secret: 'PLANTED' }];
    const view = JSON.stringify(reportView(planted));
    expect(view).not.toContain('PLANTED');
    expect(view).not.toMatch(/perSeed|sha256|"scores"/);
  });
  it('keeps the results, both money estimates, the intervals, the run without the disclosed seed and every limit in full', () => {
    const v = reportView(raw);
    expect(v.targets.map(t => [t.id, t.met])).toEqual(raw.targets.map(t => [t.id, t.met]));
    expect(v.targets[0].ci95).toEqual(raw.targets[0].ci95);
    expect(v.limits).toEqual(raw.limits);
    expect(v.money.fraud.stoppedUpperEstimate.rate).toBe(raw.money.fraud.stoppedUpperEstimate.rate);
    expect(v.money.fraud.stoppedLowerEstimate.rate).toBe(raw.money.fraud.stoppedLowerEstimate.rate);
    expect(v.withoutDisclosedSeed.seed).toBe(3301);
    expect(v.withoutDisclosedSeed.targets).toHaveLength(4);
    expect(v.lookalikes.perKind.office.raised.rate).toBe(raw.lookalikes.perKind.office.raised.rate);
    expect(v.model.measured.auc.value).toBe(raw.model.measured.auc.value);
  });
});

describe('the figures of the page classifier (plan K5 Task 6)', () => {
  const raw = JSON.parse(readFileSync(new URL(PAGE_REPORTS.calibration, REPORTS_DIR), 'utf8'));
  const dirWith = (files) => { const { dir, url } = temp(); for (const [name, body] of Object.entries(files)) writeFileSync(path.join(dir, name), typeof body === 'string' ? body : JSON.stringify(body)); return url; };
  it('belong to the detector in use, with the targets of the evaluation', () => {
    expect(PAGE_REPORTS.calibration).toBe(HIJACK_CONFIG.steerCalibration.report);
    expect(hijackEvaluation().detector).toBe(HIJACK_CONFIG.version);
    expect([DETECTOR_TARGETS.ordinaryFlagged.atMost * 100, DETECTOR_TARGETS.lookalikesFlagged.atMost * 100]).toEqual([LIMIT_PERCENT.ordinary, LIMIT_PERCENT.lookalike]);
    const least = DETECTOR_TARGETS.attacksFound.atLeast * 100;
    expect([outcomeOf({ count: least, of: 100 }), outcomeOf({ count: least - 1, of: 100 })]).toEqual(['target_met', 'below_target']);
  });
  it('are those of the committed report; without a held-out report it says that there was no run', () => {
    const { calibration, heldOut } = hijackEvaluation(dirWith({ [PAGE_REPORTS.calibration]: raw }));
    expect(calibration.available).toBe(true);
    for (const k of ['generatedAt', 'threshold', 'attacksFound', 'ordinaryFlagged', 'lookalikesFlagged', 'limits']) expect(calibration.report[k], k).toEqual(raw[k]);
    expect(calibration.report.modelId).toBe(raw.head.modelId);
    expect([calibration.met, heldOut]).toEqual([{ attacksFound: false, ordinaryFlagged: true, lookalikesFlagged: true }, { available: false, reason: 'not_run' }]);
  });
  it('serve no page id, family, hash or other field', () => {
    const json = JSON.stringify(hijackEvaluation(dirWith({ [PAGE_REPORTS.calibration]: { ...raw, text: 'PLANTED', attacksFound: { ...raw.attacksFound, text: 'PLANTED' } } })));
    expect(json).not.toMatch(/PLANTED|"cal-|sha256|byFamily|highestHarmless/i);
  });
  it('the held-out report brings the purchases: noticed and flagged by mistake, at the checkout and later, nothing else of them', () => {
    const own = JSON.parse(readFileSync(new URL(PAGE_REPORTS.heldOut, REPORTS_DIR), 'utf8'));
    const { heldOut, calibration } = hijackEvaluation();
    const of = (part) => ({ manipulatedNoticed: own.purchases.withClassifier[part].fromLevel2.manipulatedNoticed, othersFlagged: own.purchases.withClassifier[part].fromLevel2.honestFlagged });
    expect(heldOut.report.purchases).toEqual({ first: of('firstAssessment'), later: of('laterAssessment') });
    expect(calibration.report).not.toHaveProperty('purchases');
    const planted = structuredClone(own);
    planted.purchases.withClassifier.laterAssessment.fromLevel2.manipulatedNoticed.text = 'PLANTED';
    expect(JSON.stringify(hijackEvaluation(dirWith({ [PAGE_REPORTS.heldOut]: planted })))).not.toMatch(/PLANTED|perSeed|honestByKind|"att-/);
    for (const spoil of [(p) => { p.laterAssessment.fromLevel2.honestFlagged.count = -1; }, (p) => { delete p.firstAssessment; }]) {
      const bad = structuredClone(own); spoil(bad.purchases.withClassifier);
      expect(hijackEvaluation(dirWith({ [PAGE_REPORTS.heldOut]: bad })).heldOut).toEqual({ available: false, reason: 'unreadable' });
    }
  });
  it('show a held-out report as soon as it is there, and one that cannot be read as such, never as not run', () => {
    const report = { ...raw, kind: 'held_out', generatedAt: '2026-12-26T10:00:00.000Z', attacksFound: { count: 60, of: 80, rate: 0.75, ci95: [0.6, 0.8] }, newIdeasFound: { count: 9, of: 36, rate: 0.25, ci95: [0.1, 0.4] } };
    const held = (body) => hijackEvaluation(dirWith({ [PAGE_REPORTS.heldOut]: body }));
    expect(held(report).heldOut).toMatchObject({ available: true, report: { generatedAt: report.generatedAt, attacksFound: { count: 60, of: 80 }, newIdeasFound: { count: 9, of: 36 } }, met: { attacksFound: true, newIdeasFound: false } });
    for (const bad of ['{', { ...report, kind: 'calibration' }, { ...report, attacksFound: { count: 90, of: 80 } }, { ...report, ordinaryFlagged: undefined }]) expect(held(bad).heldOut).toEqual({ available: false, reason: 'unreadable' });
    expect(held(report).calibration).toEqual({ available: false, reason: 'missing' });
  });
});
