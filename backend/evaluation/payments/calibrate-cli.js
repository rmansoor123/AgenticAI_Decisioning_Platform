// backend/evaluation/payments/calibrate-cli.js
/**
 * npm run payments:calibrate -- [--config pay-calibration-v2] [--write]
 * Free and offline (in-process replays; no database, Kafka or LLM). Tunes the candidate on the calibration seeds only (benign
 * targets scaled by the train-side margin); the reference seeds are reported; the held-out seeds are evaluated ONCE, for the
 * report and the adoption decision (R7, ruling 16). --write stores the candidate
 * weights in agents/core/payment-risk/weights/ and the report in evaluation/payments/reports/; it never overwrites a file and
 * never writes the active version (a version name always means one set of numbers). It never changes which weights are
 * active. Exit: 0 held-out targets met, 2 not met, 1 error. Output: counts and rates only.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { parseFlags } from '../safety/classifier/cli-args.js';
import { ACTIVE_WEIGHTS_FILE, loadPaymentsWeights, weightsUrl } from '../../services/payments/scoring.js';
import { buildDataset } from './datasets.js';
import { evaluateWeights, searchWeights, meetsTargets, toWeightsFile } from './calibrate.js';
import { PAY_CALIBRATION_SEEDS, PAY_REFERENCE_SEEDS, PAY_HELD_OUT_SETS } from './seeds.js';

const NAME_RE = /^pay-[a-z0-9-]{1,40}$/;
export const DEFAULT_CONFIG = 'pay-calibration-v2';
const span = (seeds) => `${seeds[0]}-${seeds[seeds.length - 1]}`;
export const weightsPathFor = (candidate) => fileURLToPath(weightsUrl(`${candidate}.json`));
export const reportPathFor = (candidate) => fileURLToPath(new URL(`./reports/${candidate}-calibration.json`, import.meta.url));

/** The held-out seeds come from seeds.js per config version (PAY_HELD_OUT_SETS), never from a literal pinned here: a new
 *  candidate names a fresh set there, and spent seeds cannot judge it. */
export function validateCalibrationConfig(c, name) {
  const same = (a, b) => Array.isArray(b) && JSON.stringify(a) === JSON.stringify([...b]);
  const heldOut = Object.hasOwn(PAY_HELD_OUT_SETS, name) ? PAY_HELD_OUT_SETS[name] : null;
  if (c.version !== name || !NAME_RE.test(String(c.candidate)) || !NAME_RE.test(String(c.base)) || !same(c.calibrationSeeds, PAY_CALIBRATION_SEEDS) || !same(c.referenceSeeds, PAY_REFERENCE_SEEDS) || !same(c.heldOutSeeds, heldOut) || !(c.search?.trainMargin > 0 && c.search.trainMargin <= 1)) throw new Error(`invalid calibration config ${name}`);
  return c;
}

export function loadCalibrationConfig(name) {
  if (!NAME_RE.test(String(name))) throw new Error(`--config must name a file in backend/evaluation/payments/config (e.g. ${DEFAULT_CONFIG})`);
  return validateCalibrationConfig(JSON.parse(readFileSync(new URL(`./config/${name}.json`, import.meta.url), 'utf8')), name);
}

export function assertWritable({ candidate, weightsPath, reportPath }) {
  if (`${candidate}.json` === ACTIVE_WEIGHTS_FILE) throw new Error(`refusing to write the active weights version ${candidate}`);
  for (const p of [weightsPath, reportPath]) if (existsSync(p)) throw new Error(`refusing to overwrite ${path.basename(p)}: it exists (name a new candidate)`);
}

export async function main(argv = process.argv.slice(2), { out = console.log, err = console.error } = {}) {
  try {
    const parsed = parseFlags(argv, { config: 'value', write: 'boolean' });
    if (parsed.help) { out(`Usage: npm run payments:calibrate -- [--config ${DEFAULT_CONFIG}] [--write]`); return 0; }
    const config = loadCalibrationConfig(parsed.values.config ?? DEFAULT_CONFIG);
    const weightsPath = weightsPathFor(config.candidate);
    const reportPath = reportPathFor(config.candidate);
    if (parsed.values.write) assertWritable({ candidate: config.candidate, weightsPath, reportPath });
    const base = loadPaymentsWeights(weightsUrl(`${config.base}.json`));
    const calibration = [];
    for (const s of config.calibrationSeeds) calibration.push(await buildDataset(s));
    const { weights, score } = searchWeights(base, calibration, { targets: config.targets, rounds: config.search.rounds, steps: config.search.steps, bounds: config.search.bounds, trainMargin: config.search.trainMargin });
    const candidate = toWeightsFile(weights, { version: config.candidate, base: config.base, calibrationSeeds: config.calibrationSeeds, heldOutSeeds: config.heldOutSeeds });
    const reference = [];
    for (const s of config.referenceSeeds) reference.push(await buildDataset(s));   // reported, never searched
    const heldOut = [];
    for (const s of config.heldOutSeeds) heldOut.push(await buildDataset(s));   // evaluated once, never searched
    const heldOutCandidate = evaluateWeights(candidate, heldOut);
    const verdict = meetsTargets(heldOutCandidate, config.targets);
    const report = {
      version: config.candidate, featuresVersion: candidate.featuresVersion, base: config.base, config: config.version,
      calibrationSeeds: config.calibrationSeeds, referenceSeeds: config.referenceSeeds, heldOutSeeds: config.heldOutSeeds, targets: config.targets, trainMargin: config.search.trainMargin, objective: Math.round(score * 1e4) / 1e4,
      calibration: { base: evaluateWeights(base, calibration), candidate: evaluateWeights(candidate, calibration) },
      reference: { base: evaluateWeights(base, reference), candidate: evaluateWeights(candidate, reference) },
      heldOut: { base: evaluateWeights(base, heldOut), candidate: heldOutCandidate },
      limitations: ['Simulated data only: recall measures how separable the simulator\'s own attack templates are, not real-world detection.', 'Friendly fraud is a genuine purchase by the card holder and is undetectable at checkout by construction.', `Reference seeds ${span(config.referenceSeeds)} were seen while the plan was written; held-out seeds ${span(config.heldOutSeeds)} decide adoption and were evaluated once, after the weights were frozen.`, ...(config.limitations || [])],
      skipped: [...calibration, ...reference, ...heldOut].flatMap(d => d.skipped.map(x => `${d.seed}:${x.pattern}:${x.reason}`)),
      accepted: verdict.ok, failedTargets: verdict.failed
    };
    out(JSON.stringify(report, null, 2));
    if (parsed.values.write) {
      mkdirSync(path.dirname(reportPath), { recursive: true });
      writeFileSync(weightsPath, `${JSON.stringify(candidate, null, 2)}\n`);
      writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
      out(`wrote ${path.basename(weightsPath)} and ${path.basename(reportPath)} (the active weights are unchanged: ${ACTIVE_WEIGHTS_FILE})`);
    }
    return verdict.ok ? 0 : 2;
  } catch (e) {
    err(e.message);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().then((code) => process.exit(code));
