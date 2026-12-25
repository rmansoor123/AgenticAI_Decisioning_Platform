// backend/evaluation/kya/farm-report.js — the report that the calibration, the held-out evaluation and the benchmark share (plan K3 Task 7).
import { KYA_BENCHMARK } from './benchmark-config.js';
import { farmMetrics, targetsOf } from './farm-metrics.js';
import { KYA_EVAL_ANCHOR } from './seeds.js';

export const FARM_EVAL_VERSION = 'kya-farm-eval-v1';
export const LIMITS = Object.freeze([
  'Simulated agents, shops, cards and issuer. The numbers say nothing about real farms.',
  'Whoever built the farm rule had read the simulator\'s ranges. Seeds that were never looked at do not take that away.',
  'Six seeds hold 48 farms. A 95 % interval (`ci95`) shows how much a number depends on which seeds were used: six seeds are drawn again from the six, some twice and some not at all, 2000 times, and 95 % of the results lie inside it. With six seeds it is rough. `met` compares the value itself, not the interval.',
  'A count of 0 has the interval 0 to 0, because drawing the same seeds again cannot make a case appear. It does not mean that it cannot happen: 0 of 30 still allows a true rate of about 1 in 10. `upper95` gives that limit wherever a count is 0. It treats the cases as independent; checkouts of one seed are not, so for checkouts the true limit is higher.',
  'Honest groups rarely share two addresses in the simulator. In the stress test of Task 2b, where they did more often, the precision was 0.78 to 0.89.',
  'The rule assumes that people have a device of their own. One public shared cloud browser would meet the device condition for everybody in it.',
  'The run is settled: every event is handled before the next moment begins. Live, a checkout can be scored before its evidence is there; how often is a separate live measurement (Task 8b).',
  'Nothing is raised live: TS-KYA-MODEL is in shadow. "Raised" is what would have happened if it blended.',
  'Money stopped by a step-up is an expected value from the issuer simulator\'s confirmation tables; no confirmation was played. The upper estimate lets every farm buyer fail like an impostor (80 %), which is right only for card testing with stolen cards. The lower estimate lets buyers of the other kinds, who mostly own their card, fail like an owner (5 %). A review stops nothing by itself here.',
  'The K2 rules act on invalid requests and redirected agents. A farm\'s purchases are signed and verified and pass them, so the target "no less fraud money stopped than `rules`" compares with almost nothing.',
  'Two farms that share a device can count as one mixed farm. Farms with one address mostly escape, and a farm whose halves are not linked is found in parts.',
  'Cards tested slowly, and tested cards from many countries, are rarer in the simulator than they may be outside.',
  'Checkouts in a currency that Payments does not take are verified but neither observed nor scored; they are counted in `notObserved`.'
]);
/** What was seen of a held-out seed before its run. */
export const DISCLOSED_SEED = 3301;
export const DISCLOSURE = 'Seed 3301 was replayed once in memory on 2026-12-25 by a test of the export guard. Of it only its row count was seen, no metric, and nothing was tuned on it. In a later test run the plans of this seed were also built in memory once, with a stub in place of the replay: nothing was replayed or viewed. The result without this seed is in `withoutDisclosedSeed`.';
export const CALIBRATION_LIMIT = 'The rate of lookalike checkouts raised by the model comes from the same seeds that chose the band, so it is optimistic. The held-out report has the fair one.';
export const WOULD_RAISE = 'evaluated offline as if TS-KYA-MODEL blended; the live policy is in shadow and raises nothing';
export const LIVE_COVERAGE = 'not measured here: this run is settled, so every checkout has its numbers; the live share is Task 8b\'s';

/** One configuration over the episodes. `model`: the meta, or null. */
export function reportOf({ kind, configuration, seeds, episodes, model, sealed = {}, card = null }) {
  const measuredOn = (some) => {
    const { config: _config, rulesStoppedUsd, ...metrics } = farmMetrics(some, { config: configuration });
    return { ...(configuration === 'all' ? { targets: targetsOf({ ...metrics, rulesStoppedUsd }) } : {}), rulesStoppedUsd, ...metrics };
  };
  const { model: measured, ...metrics } = measuredOn(episodes);
  const withModel = KYA_BENCHMARK.configurations[configuration].model;
  const rest = episodes.filter(e => e.seed !== DISCLOSED_SEED);
  const isDisclosed = kind === 'held_out';
  return {
    version: FARM_EVAL_VERSION, kind, configuration, seeds, anchor: KYA_EVAL_ANCHOR, generatedAt: new Date().toISOString(), ...sealed, ...metrics,
    model: withModel ? { version: model.version, sha256: model.sha256, greyFrom: model.bands.greyFrom, measured } : null,
    ...(withModel ? { leaveOneFarmKindOut: card?.leaveOneFarmKindOut ? { source: 'the trainer\'s model card, test split 3551-3560', kinds: card.leaveOneFarmKindOut } : null } : {}),
    ...(isDisclosed ? { withoutDisclosedSeed: { seed: DISCLOSED_SEED, seeds: rest.map(e => e.seed), ...measuredOn(rest) } } : {}),
    wouldRaise: WOULD_RAISE, liveCoverage: LIVE_COVERAGE, benchmarkConfig: KYA_BENCHMARK.version, limits: [...LIMITS, ...(isDisclosed ? [DISCLOSURE] : []), ...(kind === 'calibration' ? [CALIBRATION_LIMIT] : [])]
  };
}
