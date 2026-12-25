// backend/evaluation/kya/farm-eval.js — agent-farm detection measured (plan K3 Task 7; free, offline):
//   calibration  seeds 3101-3106: confirms the model's band, checks the farm rule and the two Payments weights by rules fixed in
//                config/kya-benchmark-v1.json, and writes the hashes that seal both later runs. It changes no config. A second round
//                measures a change that the first one proposed; there is no third.
//   held-out     seeds 3301-3306, once: farm-seal.js says what is refused. Its four targets are findings, not gates.
//   smoke        seeds below 1900: prints, writes nothing, needs no model.
// farm-metrics.js says what is counted, farm-episode.js how a seed is played.
import { existsSync, readFileSync } from 'fs';
import path from 'path';
import { bandCheck, farmRuleCheck, scoredPairs, weightsCheck } from './farm-calibration.js';
import { loadRuleConfigs } from './farm-dev.js';
import { LIMITS, reportOf } from './farm-report.js';
import { HELD_OUT_FILE, REPORT_DIR, assertSealed, attempt, calibrationFile, defaults, playAll, readCalibration, sameConfigs } from './farm-seal.js';
import { KYA_CALIBRATION_SEEDS, KYA_K3_HELD_OUT_SEEDS, assertK3Seed } from './seeds.js';
import { cleanState, fault, writeOnce } from './verification-eval.js';

export { LIMITS };
/** Seeds below this belong to no set. */
const SMOKE_BELOW = 1900;
const ACTIVE_WEIGHTS = new URL('../../agents/core/payment-risk/weights/agent-weights-v1.json', import.meta.url);

export function assertSeeds(seeds, purpose) {
  if (!Array.isArray(seeds) || !seeds.length || new Set(seeds).size !== seeds.length || !seeds.every(s => Number.isInteger(s) && s >= 0 && s <= 9999)) throw fault('seeds_invalid');
  if (purpose === 'smoke') { if (!seeds.every(s => s < SMOKE_BELOW)) throw fault('seed_reserved'); return seeds; }
  const set = purpose === 'held_out' ? KYA_K3_HELD_OUT_SEEDS : KYA_CALIBRATION_SEEDS;
  if (seeds.length !== set.length || !set.every(s => seeds.includes(s))) throw fault(`seeds_not_the_${purpose}_set`);
  for (const s of seeds) assertK3Seed(s, purpose);
  return [...set];
}
/** A model when there is one; a smoke run does without. */
export function modelIfAny(d) {
  try { return d.openModel(); } catch (err) { if (err.code === 'model_meta_missing') return null; throw err; }
}

/** The report under its name, once. */
export function writeFarmReport(report, { heldOut, round = 1, dir = REPORT_DIR }) {
  return writeOnce(path.join(dir, heldOut ? HELD_OUT_FILE : calibrationFile(round)), report, heldOut ? 'held_out_spent' : 'calibration_exists');
}

const CHECKS = Object.freeze({
  band: bandCheck,
  rule: (episodes, metrics) => farmRuleCheck(episodes, metrics, loadRuleConfigs()),
  weights: (episodes) => weightsCheck(scoredPairs(episodes), JSON.parse(readFileSync(ACTIVE_WEIGHTS, 'utf8')).behaviour)
});

async function calibrate(d, { seeds, round, check }) {
  if (![1, 2].includes(round)) throw fault('round_invalid');
  if (existsSync(path.join(d.dir, HELD_OUT_FILE))) throw fault('held_out_spent');
  if (existsSync(path.join(d.dir, calibrationFile(round)))) throw fault('calibration_exists');
  const configs = d.configHashes();
  if (round === 2) {
    const first = readCalibration(d.dir, 1);
    if (!first) throw fault('calibration_missing');
    if (first.report.changeProposed !== true) throw fault('calibration_round_not_needed');
    if (sameConfigs(first, configs)) throw fault('nothing_changed_since_round_1');
  }
  const simulator = d.simulator();
  const model = d.openModel();
  const state = cleanState(d.git);
  const work = async (attempts) => {
    const episodes = await playAll(d, { seeds, replays: ['k2', 'farms'], model, incomplete: 'calibration_incomplete', labelled: true });
    const sealed = { round, commit: state.commit, attempts, configs, simulator };
    const report = reportOf({ kind: 'calibration', configuration: 'all', seeds, episodes, model, sealed, card: d.modelCard() });
    const [band, farmRule, paymentsWeights] = [check.band(episodes, model), check.rule(episodes, report), check.weights(episodes)];
    return { [calibrationFile(round)]: { ...report, changeProposed: [farmRule, paymentsWeights].some(c => c.decision === 'change_proposed'), band, farmRule, paymentsWeights } };
  };
  const written = await attempt(d, { purpose: 'calibration', state, incomplete: 'calibration_incomplete', spent: 'calibration_exists', detail: { round }, work });
  return written[calibrationFile(round)];
}

async function evaluateHeldOut(d, { seeds }) {
  if (existsSync(path.join(d.dir, HELD_OUT_FILE))) throw fault('held_out_spent');
  const { state, model, calibration } = assertSealed(d, { needsModel: true });
  const work = async (attempts) => {
    const episodes = await playAll(d, { seeds, replays: ['farms'], model, incomplete: 'held_out_incomplete' });
    return { [HELD_OUT_FILE]: reportOf({ kind: 'held_out', configuration: 'all', seeds, episodes, model, sealed: { commit: state.commit, attempts, calibration }, card: d.modelCard() }) };
  };
  return (await attempt(d, { purpose: 'held_out', state, incomplete: 'held_out_incomplete', spent: 'held_out_spent', work }))[HELD_OUT_FILE];
}

/** `heldOut` with the held-out seeds, the calibration seeds, or small ones for a smoke run; the first two need `write`, because a look at them
 *  without a report would spend them unseen. -> the report. The rest of the options: `defaults` of farm-seal.js, and `check`. */
export async function runFarmEvaluation({ seeds, heldOut = false, write = false, round = 1, check = CHECKS, ...over } = {}) {
  const d = { ...defaults(), ...over };
  const has = (set) => Array.isArray(seeds) && seeds.some(s => set.includes(s));
  if (heldOut) {
    const used = assertSeeds(seeds, 'held_out');
    if (!write) throw fault('held_out_requires_write');
    return evaluateHeldOut(d, { seeds: used });
  }
  if (has(KYA_K3_HELD_OUT_SEEDS)) throw fault('held_out_requires_flag');
  if (has(KYA_CALIBRATION_SEEDS)) {
    const used = assertSeeds(seeds, 'calibration');
    if (!write) throw fault('calibration_requires_write');
    return calibrate(d, { seeds: used, round, check });
  }
  assertSeeds(seeds, 'smoke');
  if (write) throw fault('smoke_writes_nothing');
  d.simulator();
  const model = modelIfAny(d);
  const episodes = await playAll(d, { seeds, replays: ['farms'], model, incomplete: 'smoke_incomplete' });
  return reportOf({ kind: 'smoke', configuration: model ? 'all' : 'rules_farms', seeds, episodes, model, card: d.modelCard() });
}
