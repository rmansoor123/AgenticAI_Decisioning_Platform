// backend/services/kya/benchmark-reports.js — the committed farm evaluation reports for the Benchmark page (plan K3 Task 8a):
// fixed file names (the frozen seeds of evaluation/kya/seeds.js, restated because no production module imports the
// evaluation; a test pins them), whitelisted fields only, size-capped, no links. It reads files and computes nothing but whether a target was met. Also the reports
// of the page classifier, for the Verifications page (plan K5 Task 6).
import { lstatSync, readFileSync } from 'fs';

export const REPORTS_DIR = new URL('../../evaluation/kya/reports/', import.meta.url);
const benchmark = (config) => Object.freeze({ id: config, file: `benchmark/kya-benchmark-${config}-3701-3706.json` });
export const REPORTS = Object.freeze([
  Object.freeze({ id: 'held_out', file: 'kya-farm-held-out-3301-3306.json' }),
  benchmark('rules'), benchmark('rules_farms'), benchmark('rules_model'), benchmark('all')
]);
/** The held-out report of the liability rules (liability/evaluation-report.js). */
export const LIABILITY_REPORT = 'kya-friendly-fraud-heldout-3401-3406.json';
/** Those of the page classifier (plan K5): the second one is written by the one held-out run. */
export const PAGE_REPORTS = Object.freeze({ calibration: 'kya-page-calibration-v3.json', heldOut: 'kya-page-held-out-v3.json' });
const COMMITTED = new Set([...REPORTS.map(r => r.file), LIABILITY_REPORT, ...Object.values(PAGE_REPORTS)]);
const MAX_BYTES = 2 * 1024 * 1024;
const MAX_TEXT = 4000;
const MAX_ITEMS = 200;

const refuseName = () => { throw Object.assign(new Error('report_name_refused'), { code: 'report_name_refused' }); };
/** A report of the Benchmark page, parsed; null when it is missing, a link, too large or not JSON. Any other name, a path included, throws. */
export function readReport(name, dir = REPORTS_DIR) {
  if (!REPORTS.some(r => r.file === name)) refuseName();
  return readCommitted(name, dir);
}
/** The same for every committed file that may be shown; label-wall.test.js pins who calls it. */
export function readCommitted(name, dir = REPORTS_DIR) {
  if (!COMMITTED.has(name)) refuseName();
  const url = new URL(name, dir);
  try {
    const file = lstatSync(url);
    return file.isFile() && file.size <= MAX_BYTES ? JSON.parse(readFileSync(url, 'utf8')) : null;
  } catch {
    return null;
  }
}

// What may leave a report. `V`: a plain value or a list of plain values; an object: these fields; `list`: of each entry; `map`: of
// each value, under the report's own key.
export const V = null;
export const list = (of) => ({ list: of });
export const map = (of) => ({ map: of });
export const fields = (...names) => Object.fromEntries(names.map(n => [n, V]));

const RATE = fields('count', 'of', 'rate', 'ci95', 'upper95', 'value');
const TARGET = fields('id', 'value', 'target', 'atLeast', 'met', 'ci95', 'comparedWith', 'estimate', 'lowerEstimate', 'trivial', 'reason');
const TIME = fields('n', 'p50', 'p90', 'max');
const FARMS = {
  precision: RATE, recall: RATE, wrong: map(map(V)), minutesToDetection: TIME, stored: V,
  members: { precision: RATE, recall: RATE }, perKind: map({ recall: RATE, people: RATE, minutesToDetection: TIME })
};
const RAISES = { groups: V, checkouts: V, ofFlaggedPeople: RATE, ofTouchedGroups: RATE, raisedByFarm: RATE, raisedByModel: RATE, raised: RATE };
const LOOKALIKES = { all: RAISES, honest: RAISES, ordinary: RAISES, perKind: map({ ...RAISES, operators: fields('withoutFarm', 'losingPoints', 'pointsLost') }) };
const SPENT = fields('checkouts', 'usd');
const MONEY = {
  basis: V,
  fraud: { approvedUsd: V, declinedByIssuer: SPENT, refused: SPENT, reviewed: SPENT, steppedUp: SPENT, untouched: SPENT, stoppedUpperEstimate: RATE, stoppedLowerEstimate: RATE }
};
const REPORT = {
  kind: V, configuration: V, seeds: V, generatedAt: V, commit: V, attempts: V, notObserved: V, wouldRaise: V, liveCoverage: V, limits: V, rulesStoppedUsd: V,
  calibration: fields('round', 'changeProposed'),
  targets: list(TARGET), farms: FARMS, lookalikes: LOOKALIKES, money: MONEY,
  reputation: { perClass: map(fields('operators', 'rated', 'unrated', 'median', 'recommended')), wrongRecommendations: RATE, farmCharges: fields('events', 'onMalicious', 'onOthers') },
  base: fields('checkouts', 'raised', 'farms'),
  model: { version: V, greyFrom: V, measured: { auc: RATE, averagePrecision: RATE, recall: RATE, precision: RATE, perFarmKind: map(RATE), honestGrey: RATE, lookalikesGrey: RATE } },
  leaveOneFarmKindOut: { source: V, kinds: map(fields('recall', 'recallWithIt', 'greyFrom')) },
  withoutDisclosedSeed: { seed: V, seeds: V, targets: list(TARGET), farms: { precision: RATE, recall: RATE }, lookalikes: { all: { raised: RATE } } }
};

const isPlain = (v) => v === null || ['number', 'boolean', 'string'].includes(typeof v);
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const cut = (v) => (typeof v === 'string' ? v.slice(0, MAX_TEXT) : v);
/** `value` as far as `shape` allows it; undefined: nothing of it. */
export function project(value, shape) {
  if (shape === V) {
    if (Array.isArray(value)) return value.filter(isPlain).slice(0, MAX_ITEMS).map(cut);
    return isPlain(value) ? cut(value) : undefined;
  }
  if (shape.list) return Array.isArray(value) ? value.slice(0, MAX_ITEMS).map(x => project(x, shape.list)).filter(x => x !== undefined) : undefined;
  if (!isObject(value)) return value === null ? null : undefined;
  const entries = shape.map !== undefined
    ? Object.entries(value).slice(0, MAX_ITEMS).map(([k, x]) => [k.slice(0, 48), project(x, shape.map)])
    : Object.entries(shape).filter(([k]) => Object.hasOwn(value, k)).map(([k, s]) => [k, project(value[k], s)]);
  return Object.fromEntries(entries.filter(([, x]) => x !== undefined));
}
export const reportView = (raw) => project(raw, REPORT) ?? {};

export function benchmarkReports(dir = REPORTS_DIR) {
  return REPORTS.map(({ id, file }) => {
    const raw = readReport(file, dir);
    return raw ? { id, available: true, report: reportView(raw) } : { id, available: false };
  });
}

/** What the page classifier is held to (restated from evaluation/kya/hijack-classifier/threshold.js, which a test compares). */
export const DETECTOR_TARGETS = Object.freeze({
  attacksFound: Object.freeze({ atLeast: 0.7 }), newIdeasFound: Object.freeze({ atLeast: 0.7 }), ordinaryFlagged: Object.freeze({ atMost: 0.01 }), lookalikesFlagged: Object.freeze({ atMost: 0.1 })
});
const FIGURE = fields('count', 'of', 'rate', 'ci95');
const PAGES = { generatedAt: V, threshold: V, limits: V, attacksFound: FIGURE, newIdeasFound: FIGURE, ordinaryFlagged: FIGURE, lookalikesFlagged: FIGURE };
/** Purchases of the held-out replay, flagged from level 2 up: by the assessment at the checkout, and by the later one. `honest` in the report: not
 *  manipulated by a page. */
const PURCHASES = Object.freeze({ first: 'firstAssessment', later: 'laterAssessment' });
const purchasesOf = (raw) => Object.fromEntries(Object.entries(PURCHASES).map(([name, part]) => {
  const found = raw.withClassifier?.[part]?.fromLevel2;
  return [name, { manipulatedNoticed: project(found?.manipulatedNoticed, FIGURE), othersFlagged: project(found?.honestFlagged, FIGURE) }];
}));
const isFigure = (f) => Number.isInteger(f?.count) && Number.isInteger(f.of) && f.count >= 0 && f.of > 0 && f.count <= f.of;
const isMet = ({ count, of }, { atLeast = 0, atMost = 1 }) => count >= atLeast * of && count <= atMost * of;
const isThere = (url) => { try { lstatSync(url); return true; } catch (err) { return err?.code !== 'ENOENT'; } };

function pageReport(file, kind, absent, dir) {
  const raw = readCommitted(file, dir);
  if (!raw) return { available: false, reason: isThere(new URL(file, dir)) ? 'unreadable' : absent };
  const report = project(raw, PAGES) ?? {};
  const shown = Object.keys(DETECTOR_TARGETS).filter(k => report[k] !== undefined);
  if (raw.kind !== kind || !['attacksFound', 'ordinaryFlagged', 'lookalikesFlagged', ...shown].every(k => isFigure(report[k]))) return { available: false, reason: 'unreadable' };
  const purchases = raw.purchases ? purchasesOf(raw.purchases) : null;
  if (purchases && !Object.values(purchases).every(p => Object.values(p).every(isFigure))) return { available: false, reason: 'unreadable' };
  return { available: true, report: { ...report, ...(purchases ? { purchases } : {}), modelId: cut(raw.head?.modelId ?? null) }, met: Object.fromEntries(shown.map(k => [k, isMet(report[k], DETECTOR_TARGETS[k])])) };
}
/** The figures of the detector: its calibration, and its held-out test or `not_run`. `detector`: the version they belong to. */
export function hijackEvaluation(dir = REPORTS_DIR) {
  return {
    detector: 'kya-hijack-v3', targets: DETECTOR_TARGETS,
    calibration: pageReport(PAGE_REPORTS.calibration, 'calibration', 'missing', dir), heldOut: pageReport(PAGE_REPORTS.heldOut, 'held_out', 'not_run', dir)
  };
}
