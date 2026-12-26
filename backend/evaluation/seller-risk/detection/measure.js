// backend/evaluation/seller-risk/detection/measure.js — the points of the review priority and how well they order a queue (plan S3 Task 2).
// Development estimates points and limits and freezes them, as often as needed. The held-out sellers are measured ONCE, with frozen points.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { VERSION, assertPoints, priorityOf } from '../../../services/seller-risk/detection/priority.js';
import { HELD_OUT_SEEDS } from '../../../services/seller-risk/simulator/plan.js';
import { cleanState, createGit, fault, sha256Of, writeOnce } from '../../kya/verification-eval.js';
import { MAX_FRAUD_LOW, MAX_HONEST_HIGH, MIN_SEEN, estimate, limitsOf } from './estimate.js';
import { HAND_POINTS } from './hand-points.js';
import { SETTINGS, linkSellersOf, sellersOf } from './population.js';
import { MIN_HONEST, scoreOf } from './score.js';

export const DEVELOPMENT_SEEDS = Object.freeze([5401, 5402, 5403, 5404, 5405, 5406]);
/** Sellers for each seed; the most the simulator makes. */
export const COUNT = 400;
const BACKEND = fileURLToPath(new URL('../../../', import.meta.url));
export const POINTS_FILE = path.join(BACKEND, 'services/seller-risk/detection/points-v1.json');
const REPORTS = path.join(BACKEND, 'evaluation/seller-risk/detection/reports');
export const DEVELOPMENT_REPORT = path.join(REPORTS, 'seller-priority-development-5401-5406.json');
export const HELD_OUT_REPORT = path.join(REPORTS, 'seller-priority-heldout-5201-5206.json');

/** What the figures depend on. The present path is not among them: it is only a comparison, and the commit is in the report. */
export const CODE_FILES = Object.freeze([
  ...['findings', 'priority'].map(f => `services/seller-risk/detection/${f}.js`),
  ...['catalog', 'plan', 'links-plan', 'provider'].map(f => `services/seller-risk/simulator/${f}.js`),
  'services/seller-risk/checks/result.js', 'services/seller-risk/assess.js',
  ...['assess', 'fingerprint', 'groups', 'kinds', 'rules'].map(f => `services/seller-risk/links/${f}.js`),
  ...['estimate', 'hand-points', 'measure', 'population', 'score'].map(f => `evaluation/seller-risk/detection/${f}.js`),
  ...['links/memory-store', 'links/intervals', 'score'].map(f => `evaluation/seller-risk/${f}.js`),
]);
export const codeHashes = () => Object.fromEntries(CODE_FILES.map(f => [f, sha256Of(readFileSync(path.join(BACKEND, f)))]));

const TARGETS = Object.freeze({ fraudstersInFirstQuarter: 0.6, honestHigh: MAX_HONEST_HIGH, honestHighByCountry: 0.1 });
export const LIMITS = Object.freeze([
  'Sellers, their fraud and the answers of the provider are simulated; the rates are assumptions. This shows that the method works, not how well it finds real fraud.',
  'The points have to be estimated again from decided real cases (S4).',
  'Points for links come from the simulator of S2, where honest sellers are linked to blocked ones too; the sellers scored here are those of S1, where only returning sellers are.',
  'A finding marked isOneClassOnly was never seen among honest sellers, or never among fraudsters: that shows how the simulator is built, so it has its hand-set value.',
  'The margin of high, hand-set points for such findings and the rule for sanctions matches were added after the first development figures were seen; the targets were not changed.',
  'Six seeds make few draws: the intervals are rough, and they hold for this simulator only.',
]);

const verdict = (ok) => (ok ? 'met' : 'missed');
/** The exact share against the target; the interval stands beside it. */
export function targetsOf({ firstQuarter: { found }, honestHigh: { all }, countries }) {
  const list = Object.entries(countries);
  const measured = list.filter(([, c]) => c.isMeasured).sort((a, b) => b[1].aboveAverage - a[1].aboveAverage);
  const [top] = measured;
  return {
    fraudstersInFirstQuarter: { atLeast: TARGETS.fraudstersInFirstQuarter, measured: found, verdict: verdict(found.count >= TARGETS.fraudstersInFirstQuarter * found.of - 1e-9) },
    honestHigh: { atMost: TARGETS.honestHigh, measured: all, verdict: verdict(all.count <= TARGETS.honestHigh * all.of + 1e-9) },
    honestHighByCountry: {
      atMostAboveAverage: TARGETS.honestHighByCountry, minHonest: MIN_HONEST, highest: top ? { country: top[0], aboveAverage: top[1].aboveAverage, high: top[1].high } : null,
      notMeasured: list.filter(([, c]) => !c.isMeasured).map(([c]) => c), verdict: top ? verdict(top[1].aboveAverage <= TARGETS.honestHighByCountry + 1e-9) : 'not_measured',
    },
  };
}

const looked = (sellers, lookOf) => sellers.map(s => ({ seed: s.seed, truth: s.truth, look: lookOf(s) }));
function resultsOf(sellers, frozen) {
  const hand = { points: HAND_POINTS, limits: frozen.handSetLimits };
  return Object.fromEntries(SETTINGS.map(setting => [setting, {
    measured: scoreOf(looked(sellers, s => priorityOf(s.findings[setting], frozen))),
    handSet: scoreOf(looked(sellers, s => priorityOf(s.findings[setting], hand))),
    presentScore: scoreOf(looked(sellers, s => ({ sum: s.present }))),
    arrival: scoreOf(looked(sellers, () => ({ sum: 0 }))),
  }]));
}
/** Each seed scored with points and limits made by the whole rule from the others: how much of the figures is learned by heart. The limit
    of the frozen file is not used here, because all seeds took part in choosing it. */
function leftOutOf(seeds, sellers, linkSellers) {
  const parts = seeds.map(seed => {
    const others = (list) => list.filter(s => s.seed !== seed);
    const { points, limits } = estimate({ sellers: others(sellers), linkSellers: others(linkSellers) });
    return { seed, points, limits, rows: looked(sellers.filter(s => s.seed === seed), s => priorityOf(s.findings.simulatedProvider, { points, limits })) };
  });
  const results = scoreOf(parts.flatMap(p => p.rows));
  const codes = Object.keys(HAND_POINTS);
  return {
    results, targets: targetsOf(results),
    seeds: parts.map(({ seed, limits, rows }) => { const { firstQuarter, honestHigh } = scoreOf(rows); return { seed, limits, found: firstQuarter.found.rate, honestHigh: honestHigh.all.rate }; }),
    pointsBetween: Object.fromEntries(codes.map(c => { const all = parts.map(p => p.points[c]); return [c, [Math.min(...all), Math.max(...all)]]; })),
  };
}

const LOAD = { sellers: ({ seed }) => sellersOf({ seed, count: COUNT }), links: linkSellersOf };
async function gather(seeds, from) {
  const all = [];
  for (const seed of seeds) all.push(...(await from({ seed })).map(s => ({ ...s, seed })));
  return all;
}
async function develop(kind, seeds, load) {
  const sellers = await gather(seeds, load.sellers), linkSellers = await gather(seeds, load.links);
  // to leave one seed out and choose a limit from the others, which are left out in turn themselves
  if (seeds.length < 3) throw fault('too_few_seeds');
  const { points, limits, estimates, honestHighLeftOut } = estimate({ sellers, linkSellers });
  const frozen = {
    version: VERSION, note: 'Made by npm run seller:priority-measure -- --development. Never change it by hand. 10 points = ten times as likely among fraudsters.',
    points, limits, handSetLimits: limitsOf({ sellers, points: HAND_POINTS, leftOut: [{ sellers, points: HAND_POINTS }] }), rules: { minSeen: MIN_SEEN, maxHonestHigh: MAX_HONEST_HIGH, maxFraudLow: MAX_FRAUD_LOW }, seeds, estimates, code: codeHashes(),
  };
  const results = resultsOf(sellers, frozen);
  return { frozen, report: { kind, version: VERSION, seeds, limits: LIMITS, targets: targetsOf(results.simulatedProvider.measured), leftOut: leftOutOf(seeds, sellers, linkSellers), points: { limits, handSetLimits: frozen.handSetLimits, honestHighLeftOut, estimates }, results } };
}

export function assertTrialSeeds(seeds) {
  if (!Array.isArray(seeds) || seeds.length === 0 || new Set(seeds).size !== seeds.length || !seeds.every(s => Number.isInteger(s) && s > 0 && s < 100)) throw fault('seed_refused');
}
/** Seeds under 100; writes nothing. */
export async function runTrial({ seeds, load = LOAD }) {
  assertTrialSeeds(seeds);
  return (await develop('trial', seeds, load)).report;
}

const jsonOf = (x) => `${JSON.stringify(x, null, 2)}\n`;
/** Estimates and freezes; again as often as needed, until the held-out sellers were measured. */
export async function runDevelopment({ pointsFile = POINTS_FILE, developmentReport = DEVELOPMENT_REPORT, reportFile = HELD_OUT_REPORT, seeds = [...DEVELOPMENT_SEEDS], load = LOAD } = {}) {
  if (existsSync(reportFile)) throw fault('held_out_already_measured');
  const { frozen, report } = await develop('development', seeds, load);
  const text = jsonOf(frozen);
  const full = { ...report, pointsHash: sha256Of(text) };
  mkdirSync(path.dirname(developmentReport), { recursive: true });
  writeFileSync(pointsFile, text);
  writeFileSync(developmentReport, jsonOf(full));
  return full;
}

/** The one measurement. Every refusal comes before the first held-out seller is made; a run that fails writes and tells no figure. */
export async function runHeldOut({
  pointsFile = POINTS_FILE, developmentReport = DEVELOPMENT_REPORT, reportFile = HELD_OUT_REPORT, seeds = [...HELD_OUT_SEEDS], git = createGit(), code = codeHashes(),
  sellers: from = ({ seed }) => sellersOf({ seed, count: COUNT, allowHeldOut: true }),
} = {}) {
  if (existsSync(reportFile)) throw fault('held_out_already_measured');
  const { commit } = cleanState(git);
  if (!existsSync(pointsFile) || !existsSync(developmentReport)) throw fault('points_not_frozen');
  const text = readFileSync(pointsFile, 'utf8');
  if (sha256Of(text) !== JSON.parse(readFileSync(developmentReport, 'utf8')).pointsHash) throw fault('frozen_points_changed');
  const frozen = JSON.parse(text);
  assertPoints(frozen);
  const files = new Set([...Object.keys(frozen.code), ...Object.keys(code)]);
  if ([...files].some(f => frozen.code[f] !== code[f])) throw fault('frozen_code_changed');

  const results = resultsOf(await gather(seeds, from), frozen);
  const report = { kind: 'held_out', version: VERSION, seeds, commit, pointsHash: sha256Of(text), limits: LIMITS, targets: targetsOf(results.simulatedProvider.measured), points: { limits: frozen.limits, handSetLimits: frozen.handSetLimits }, results };
  const after = git.state();
  if (after.commit !== commit || after.changed.length > 0) throw fault('tree_changed_during_run');
  mkdirSync(path.dirname(reportFile), { recursive: true });
  writeOnce(reportFile, report, 'held_out_already_measured');
  return report;
}
