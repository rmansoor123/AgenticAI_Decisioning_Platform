// backend/evaluation/seller-risk/detection/measure.js — the points of the review priority and how well they order a queue (plan S3 Task 2).
// Development estimates points and limits and freezes them, as often as needed. The held-out sellers are measured ONCE, with frozen points.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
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

/** Failed held-out runs: time, commit and code, never a figure. */
export const ATTEMPTS_FILE = path.join(REPORTS, 'seller-priority-heldout-attempts.jsonl');

/**
 * What the figures of the points depend on: every file that this one imports (a test follows the imports), but for three edges. The agent
 * behind the present path is a comparison only; of the kya helpers one import is used (`rateOf`); the database is never asked. The commit
 * in the report holds those.
 */
export const CODE_FILES = Object.freeze([
  ...['findings', 'priority'].map(f => `services/seller-risk/detection/${f}.js`),
  ...['catalog', 'plan', 'links-plan', 'provider'].map(f => `services/seller-risk/simulator/${f}.js`),
  ...['checks/result', 'checks/from-tool-result', 'assess', 'decision'].map(f => `services/seller-risk/${f}.js`),
  ...['assess', 'fingerprint', 'groups', 'kinds', 'rules'].map(f => `services/seller-risk/links/${f}.js`),
  ...['estimate', 'hand-points', 'measure', 'population', 'score'].map(f => `evaluation/seller-risk/detection/${f}.js`),
  ...['links/memory-store', 'links/intervals', 'score', 'present', 'sealed'].map(f => `evaluation/seller-risk/${f}.js`),
  'evaluation/kya/verification-eval.js', 'services/kya/simulator/score.js',
  'services/ato/simulator/rng.js', 'evaluation/safety/classifier/augment.js',
  'agents/core/account-security/fields.js', 'agents/core/payment-risk/hashing.js', 'agents/tools/person-name.js', 'services/business/seller-onboarding/simulated-scan.js',
]);
export const codeHashes = () => Object.fromEntries(CODE_FILES.map(f => [f, sha256Of(readFileSync(path.join(BACKEND, f)))]));

const TARGETS = Object.freeze({ fraudstersInFirstQuarter: 0.6, honestHigh: MAX_HONEST_HIGH, honestHighByCountry: 0.1 });
/** Findings at 0, points and limits as frozen; set before the held-out run, without a target. */
const REGISTER = ['business_register_inactive', 'business_not_verified'], BLOCKED_LINKS = ['linked_to_blocked', 'near_blocked', 'strong_links_several'];
export const COMPARISONS = Object.freeze({ withoutRegister: REGISTER, withoutBlockedLinks: BLOCKED_LINKS, withoutBoth: [...REGISTER, ...BLOCKED_LINKS] });

const countsOf = ({ count, of }) => `${count} of ${of}`;
/** What the figures cannot show; the counts are those of the report it stands in. */
const limitsTexts = ({ simulatedProvider: { measured: { honestHigh } } }) => [
  'Sellers, their fraud and the answers of the provider are simulated; the rates are assumptions. This shows that the method works, not how well it finds real fraud.',
  'The points have to be estimated again from decided real cases (S4).',
  'Points for links come from the simulator of S2, where honest sellers are linked to blocked ones too; the sellers scored here are those of S1, where only returning sellers are.',
  'A finding marked isOneClassOnly was never seen among honest sellers, or never among fraudsters: that shows how the simulator is built, so it has its hand-set value.',
  'The margin of high, hand-set points for such findings and the rule for sanctions matches were added after the first development figures were seen; the targets were not changed.',
  'No rate of the simulator depends on the country. The target by country shows only that the points add no difference of their own; it says nothing about real providers, whose data are better in some countries than in others.',
  'The present score does not see the answers of the simulated provider, the measured points do. On equal terms they stand only in the setting without a provider.',
  'Without a provider most sellers are tied, so the main figure there is the average over the ties (rateOnAverage); the figure by order of arrival is partly luck.',
  `Two groups of honest people are expected to be hit harder, by the way the provider answers and not by a point of their own. High are ${countsOf(honestHigh.byKind.name_changed ?? { count: 0, of: 0 })} who changed their name and ${countsOf(honestHigh.foreignDocument.with)} with a document of another country, against ${countsOf(honestHigh.foreignDocument.without)} with one of their own country and ${countsOf(honestHigh.all)} of all honest sellers. The simulator has the provider contradict both more often; how often real ones do is not known.`,
  'The comparisons without the findings about the register or about blocked sellers have frozen points and limits and no target. They were set after the development figures were seen, before the held-out run.',
  'Six seeds make few draws: intervals named 95 % hold only about 86 to 88 %, so they are too narrow, also the one that sets the margin of high. They hold for this simulator only.',
  'The code of the agent behind the present path is not among the frozen files; the commit tells it.',
];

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
const without = ({ points, limits }, codes) => ({ points: { ...points, ...Object.fromEntries(codes.map(c => [c, 0])) }, limits });
function resultsOf(sellers, frozen) {
  const hand = { points: HAND_POINTS, limits: frozen.handSetLimits };
  return Object.fromEntries(SETTINGS.map(setting => [setting, {
    measured: scoreOf(looked(sellers, s => priorityOf(s.findings[setting], frozen))),
    handSet: scoreOf(looked(sellers, s => priorityOf(s.findings[setting], hand))),
    presentScore: scoreOf(looked(sellers, s => ({ sum: s.present }))),
    arrival: scoreOf(looked(sellers, () => ({ sum: 0 }))),
    ...Object.fromEntries(Object.entries(COMPARISONS).map(([name, codes]) => [name, scoreOf(looked(sellers, s => priorityOf(s.findings[setting], without(frozen, codes))))])),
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
  return { frozen, report: { kind, version: VERSION, seeds, limits: limitsTexts(results), targets: targetsOf(results.simulatedProvider.measured), leftOut: leftOutOf(seeds, sellers, linkSellers), points: { limits, handSetLimits: frozen.handSetLimits, honestHighLeftOut, estimates }, results } };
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

/** The one measurement. Every refusal comes before the first held-out seller is made; a run that fails tells no figure and leaves a line in the
    attempts file, which has to be committed before the next one, because the tree must be clean. */
export async function runHeldOut({
  pointsFile = POINTS_FILE, developmentReport = DEVELOPMENT_REPORT, reportFile = HELD_OUT_REPORT, attemptsFile = ATTEMPTS_FILE, seeds = [...HELD_OUT_SEEDS], git = createGit(), code = codeHashes(),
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

  try {
    const results = resultsOf(await gather(seeds, from), frozen);
    const report = { kind: 'held_out', version: VERSION, seeds, commit, pointsHash: sha256Of(text), limits: limitsTexts(results), targets: targetsOf(results.simulatedProvider.measured), points: { limits: frozen.limits, handSetLimits: frozen.handSetLimits }, results };
    const after = git.state();
    if (after.commit !== commit || after.changed.length > 0) throw fault('tree_changed_during_run');
    mkdirSync(path.dirname(reportFile), { recursive: true });
    writeOnce(reportFile, report, 'held_out_already_measured');
    return report;
  } catch (err) {
    const known = /^\w{1,60}$/.test(err?.code) ? err.code : 'failed';
    try {
      mkdirSync(path.dirname(attemptsFile), { recursive: true });
      appendFileSync(attemptsFile, `${JSON.stringify({ at: new Date().toISOString(), commit, code: known })}\n`);
    } catch { /* the reason of the failure matters more */ }
    throw err;
  }
}
