// backend/evaluation/kya/benchmark.js — four ways to look at the same agents' purchases (plan K3 Task 7; free, offline): the rules of K2
// alone (`rules`), with the farm job (`rules_farms`), with the model (`rules_model`), with both (`all`). Seeds 3701-3706, one report per
// configuration, each written once; farm-seal.js says what is refused. A judge is no part of it: none was built (controller's note 1),
// so nothing here can cost money.
// Each configuration is scored on the replay that has just its services: Payments' score changes with the K3 numbers it is given.
// Seeds below 1900 are a smoke run: they print and write nothing.
import { existsSync } from 'fs';
import path from 'path';
import { CONFIGURATIONS, KYA_BENCHMARK } from './benchmark-config.js';
import { assertSeeds } from './farm-eval.js';
import { reportOf } from './farm-report.js';
import { assertSealed, attempt, benchmarkFile, defaults, makeWritable, playAll } from './farm-seal.js';
import { KYA_K3_BENCHMARK_SEEDS, assertK3Seed } from './seeds.js';
import { fault } from './verification-eval.js';

/** -> { reports: configuration -> report, files }. */
export async function runKyaBenchmark({ configs = CONFIGURATIONS, seeds, write = false, ...over } = {}) {
  const d = { ...defaults(), ...over };
  if (!Array.isArray(configs) || !configs.length || new Set(configs).size !== configs.length || !configs.every(c => CONFIGURATIONS.includes(c))) throw fault('configuration_unknown');
  const isSet = Array.isArray(seeds) && seeds.length === KYA_K3_BENCHMARK_SEEDS.length && KYA_K3_BENCHMARK_SEEDS.every(s => seeds.includes(s));
  if (write && !isSet) throw fault('write_requires_benchmark_seeds');
  if (!write && Array.isArray(seeds) && seeds.some(s => KYA_K3_BENCHMARK_SEEDS.includes(s))) throw fault('benchmark_requires_write');
  const setups = configs.map(c => KYA_BENCHMARK.configurations[c]);
  const needsModel = setups.some(s => s.model);
  const replays = [...new Set(CONFIGURATIONS.filter(c => configs.includes(c)).map(c => KYA_BENCHMARK.configurations[c].replay))];
  const reportsOf = ({ kind, used, episodes, model, sealed }) => Object.fromEntries(CONFIGURATIONS.filter(c => configs.includes(c)).map(configuration => [configuration, reportOf({ kind, configuration, seeds: used, episodes, model, sealed, card: d.modelCard() })]));

  if (!write) {
    assertSeeds(seeds, 'smoke');
    d.simulator();
    const model = needsModel ? d.openModel() : null;
    const episodes = await playAll(d, { seeds, replays, model, incomplete: 'benchmark_incomplete' });
    return { reports: reportsOf({ kind: 'smoke', used: seeds, episodes, model }), files: [] };
  }
  const used = KYA_K3_BENCHMARK_SEEDS.map(s => assertK3Seed(s, 'benchmark'));
  if (configs.some(c => existsSync(path.join(d.dir, benchmarkFile(c))))) throw fault('benchmark_spent');
  const { state, model, calibration } = assertSealed(d, { needsModel });
  makeWritable(path.join(d.dir, path.dirname(benchmarkFile('all'))));
  let reports;
  const work = async (attempts) => {
    const episodes = await playAll(d, { seeds: used, replays, model, incomplete: 'benchmark_incomplete' });
    reports = reportsOf({ kind: 'benchmark', used, episodes, model, sealed: { commit: state.commit, attempts, calibration } });
    return Object.fromEntries(Object.entries(reports).map(([c, report]) => [benchmarkFile(c), report]));
  };
  const written = await attempt(d, { purpose: 'benchmark', state, incomplete: 'benchmark_incomplete', spent: 'benchmark_spent', detail: { configurations: [...configs] }, work });
  return { reports, files: Object.keys(written) };
}
