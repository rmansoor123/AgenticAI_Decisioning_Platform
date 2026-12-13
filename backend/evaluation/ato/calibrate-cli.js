// backend/evaluation/ato/calibrate-cli.js
/**
 * npm run ato:calibrate -- [--config ato-calibration-v4] [--train ...] [--held-out ...] [--sellers 30] [--restarts 2] [--rounds 12] [--write]
 * Free and offline: plans are replayed in-process (no database, Kafka or LLM). A calibration config
 * (evaluation/ato/config/<name>.json) declares the candidate version, seeds, the training targets and the domain priors
 * that bound the search. The candidate is tuned on the train seeds only; the held-out seeds decide acceptance; the
 * reference seeds (already seen in an earlier round) and earlier candidates (`compare`) are reported, never used for
 * selection. --write writes services/ato/config/<candidate>.json and evaluation/ato/reports/<candidate>-calibration.json;
 * it never changes which weights are active (Task 4 Step 8) and never overwrites: it refuses the active version's file and
 * any existing weights file or report, so a version name always means one set of numbers (--candidate picks a new name).
 * Exit code: 0 held-out targets met, 2 not met, 1 error. Output: counts and rates only (no seller ids).
 */
import path from 'path';
import process from 'process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { fileURLToPath, pathToFileURL } from 'url';
import { parseFlags } from '../safety/classifier/cli-args.js';
import { ACTIVE_WEIGHTS_FILE, ATO_WEIGHTS, ATO_WEIGHTS_V1, loadAtoWeights } from '../../services/ato/scoring.js';
import { KILL_CHAIN_CONFIG } from '../../services/ato/kill-chain.js';
import { FEATURES_VERSION } from '../../agents/core/account-security/features.js';
import { REPLAY_BANDS } from './replay.js';
import { buildDataset, DATASET_DEFAULTS } from './datasets.js';
import { evaluateWeights, meetsTargets, metricsSummary, objective, searchWeights, toWeightsFile, violatesPriors, TARGETS } from './calibrate.js';

export const DEFAULT_CONFIG = 'ato-calibration-v4';
const NAME_RE = /^ato-[a-z0-9-]{1,40}$/;
export const weightsPathFor = (candidate) => fileURLToPath(new URL(`../../services/ato/config/${candidate}.json`, import.meta.url));
export const reportPathFor = (candidate) => fileURLToPath(new URL(`./reports/${candidate}-calibration.json`, import.meta.url));

export function loadCalibrationConfig(name) {
  if (!NAME_RE.test(String(name))) throw new Error('--config must name a file in backend/evaluation/ato/config (e.g. ato-calibration-v4)');
  const c = JSON.parse(readFileSync(new URL(`./config/${name}.json`, import.meta.url), 'utf8'));
  if (c.version !== name || !NAME_RE.test(String(c.candidate)) || !Array.isArray(c.trainSeeds) || !Array.isArray(c.heldOutSeeds) || !Array.isArray(c.referenceSeeds) || !Array.isArray(c.compare) || !c.compare.every(v => NAME_RE.test(String(v)))) {
    throw new Error(`invalid calibration config ${name}`);
  }
  return c;
}

export const USAGE = `Usage: npm run ato:calibrate -- [--config ${DEFAULT_CONFIG}] [--train 101,...] [--held-out 301,...] [--sellers 30] [--restarts 2] [--rounds 12] [--candidate ato-weights-vN] [--write]
  Offline and free (in-process replay of seeded simulator plans; no database, Kafka or LLM).
  --config NAME         calibration config in backend/evaluation/ato/config (candidate, seeds, train targets, priors)
  --train / --held-out  comma lists of integer seeds (override the config; disjoint from each other and from the reference seeds)
  --sellers K           sellers per plan (default 30; --write requires >= 30)
  --restarts / --rounds search effort (defaults 2 / 12)
  --candidate NAME      new weights version name (overrides the config's candidate)
  --write               write the candidate weights file and its calibration report (never switches the active weights;
                        refuses the active version and any existing file: choose a new version)
Acceptance on the held-out seeds: benign high <= ${TARGETS.benignHighRateMax * 100}% of scored benign events; every attack label >= grey; >= ${TARGETS.accountTakeoverHighRateMin * 100}% of account-takeover labels high (score or kill chain); stuffing reported apart.`;
const FLAGS = Object.freeze({ config: 'value', candidate: 'value', train: 'value', 'held-out': 'value', sellers: 'value', restarts: 'value', rounds: 'value', write: 'boolean' });
const seeds = (v, dflt) => {
  if (v === undefined) return dflt;
  const xs = String(v).split(',').map(s => s.trim());
  if (!xs.length || xs.some(s => !/^\d{1,9}$/.test(s))) throw new Error('seed lists must be comma-separated integers');
  return xs.map(Number);
};
const int = (v, name, lo, hi, dflt) => {
  if (v === undefined) return dflt;
  const n = Number(v);
  if (!Number.isInteger(n) || n < lo || n > hi) throw new Error(`--${name} must be an integer ${lo}-${hi}`);
  return n;
};

export function parseCalibrateOptions(values) {
  const config = values.config ?? DEFAULT_CONFIG;
  const loaded = loadCalibrationConfig(config);
  if (values.candidate !== undefined && !/^ato-weights-[a-z0-9-]{1,30}$/.test(String(values.candidate))) throw new Error('--candidate must look like ato-weights-v5');
  const cfg = values.candidate === undefined ? loaded : { ...loaded, candidate: values.candidate };
  const train = seeds(values.train, cfg.trainSeeds);
  const heldOut = seeds(values['held-out'], cfg.heldOutSeeds);
  const reference = cfg.referenceSeeds;
  if (train.some(s => heldOut.includes(s))) throw new Error('--train and --held-out must be disjoint');
  if (heldOut.some(s => reference.includes(s))) throw new Error('--held-out must not reuse the already-seen reference seeds');
  if (train.some(s => reference.includes(s))) throw new Error('--train must not include the reference seeds');
  const sellers = int(values.sellers, 'sellers', 8, 100, DATASET_DEFAULTS.sellers);
  const write = values.write === true;
  if (write && sellers < 30) throw new Error('--write needs at least 30 sellers per plan (held-out seeds are default-sized)');
  return { config, cfg, train, heldOut, reference, sellers, restarts: int(values.restarts, 'restarts', 1, 10, 2), rounds: int(values.rounds, 'rounds', 1, 50, 12), write };
}

const pct = (x, d = 1) => (x === null ? 'n/a' : `${(x * 100).toFixed(d)}%`);
const fmt = (m) => `benign high ${pct(m.benignHighRate, 2)} grey ${pct(m.benignGreyRate, 2)} (${m.benignScored} scored); attacks >= grey ${pct(m.attackGreyCoverage)}; takeovers high ${pct(m.accountTakeoverHighRate)}; stuffing grey ${pct(m.stuffing.greyRate)} high ${pct(m.stuffing.highRate)} (${m.stuffing.labels}); spread-chain benign high ${pct(m.benignSpreadChain.rate, 2)} (${m.benignSpreadChain.highEvents} events, ${m.benignSpreadChain.sellers}/${m.benignSpreadChain.cleanSellers} clean sellers)`;
const short = (v) => v.replace(/^ato-weights-/, '');

/** --write never overwrites (review fix): the active version's file is refused outright, and so is any existing weights
 *  file or report. Checked before any replay, so a refused run costs nothing. */
export function assertWritable(candidate, { exists = existsSync } = {}) {
  if (`${candidate}.json` === ACTIVE_WEIGHTS_FILE) throw new Error(`refusing to write the active weights version ${candidate}: choose a new version (--candidate)`);
  for (const p of [weightsPathFor(candidate), reportPathFor(candidate)]) {
    if (exists(p)) throw new Error(`weights file exists: choose a new version (${path.basename(p)})`);
  }
}

export async function runCalibrateCli({ argv = process.argv, log = console.log, write = (p, text) => { mkdirSync(path.dirname(p), { recursive: true }); writeFileSync(p, text); }, build = buildDataset, exists = existsSync } = {}) {
  const parsed = parseFlags(argv.slice(2), FLAGS);
  if (parsed.help) { log(USAGE); return 0; }
  const opts = parseCalibrateOptions(parsed.values);
  const { cfg } = opts;
  if (opts.write) assertWritable(cfg.candidate, { exists });
  const load = async (list, role) => {
    const out = [];
    for (const seed of list) {
      const ds = await build(seed, { sellers: opts.sellers });
      log(`  ${role} seed ${seed}: ${ds.events} events, ${ds.rows.length} scored, ${ds.labels.length} labels${ds.skipped.length ? `, skipped ${ds.skipped.join(',')}` : ''}`);
      out.push(ds);
    }
    return out;
  };
  log(`ato:calibrate (${opts.config} -> ${cfg.candidate}): replaying ${opts.train.length} train + ${opts.heldOut.length} held-out + ${opts.reference.length} reference seeds (${opts.sellers} sellers each)`);
  const sets = { train: await load(opts.train, 'train'), heldOut: await load(opts.heldOut, 'held-out'), reference: await load(opts.reference, 'reference') };
  const evalOpts = { bands: REPLAY_BANDS, chainConfig: KILL_CHAIN_CONFIG };
  const evalAll = (w) => Object.fromEntries(Object.entries(sets).filter(([, ds]) => ds.length).map(([k, ds]) => [k, evaluateWeights(w, ds, evalOpts)]));
  const versions = { [ATO_WEIGHTS_V1.version]: evalAll(ATO_WEIGHTS_V1) };
  for (const v of cfg.compare) versions[v] = evalAll(loadAtoWeights(pathToFileURL(weightsPathFor(v))));
  if (!versions[ATO_WEIGHTS.version]) versions[ATO_WEIGHTS.version] = evalAll(ATO_WEIGHTS);   // the active version, for comparison

  // selection: train seeds only
  const best = searchWeights({ datasets: sets.train, start: ATO_WEIGHTS_V1, ...evalOpts, seed: 1, restarts: opts.restarts, maxRounds: opts.rounds, priors: cfg.priors, trainTargets: cfg.trainTargets });
  versions[cfg.candidate] = { ...evalAll(best.weights), train: best.m };
  const candidate = versions[cfg.candidate];
  for (const [v, r] of Object.entries(versions)) {
    for (const k of ['train', 'heldOut', 'reference']) if (r[k]) log(`${short(v)} ${k === 'heldOut' ? 'held-out' : k}:${' '.repeat(Math.max(1, 10 - k.length))}${fmt(r[k])}`);
  }
  log(`${short(cfg.candidate)} objective (train): ${best.j.toFixed(4)} vs v1 ${objective(versions[ATO_WEIGHTS_V1.version].train, ATO_WEIGHTS_V1, ATO_WEIGHTS_V1, cfg.trainTargets).toFixed(4)}`);
  log(`${short(cfg.candidate)} critical: travel ${best.critical.travel ?? 'none'}, in-session device switch ${best.critical.mismatch ? 'on' : 'off'}`);
  const violations = violatesPriors(best.weights, cfg.priors);
  if (violations.length) throw new Error(`candidate violates the priors: ${violations.join('; ')}`);
  const moves = Object.keys(best.weights.weights)
    .map(f => ({ feature: f, from: ATO_WEIGHTS_V1.weights[f], to: best.weights.weights[f], delta: best.weights.weights[f] - ATO_WEIGHTS_V1.weights[f] }))
    .filter(x => x.delta !== 0)
    .sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta) || a.feature.localeCompare(b.feature));
  log(`${short(cfg.candidate)} moves vs v1: ${moves.map(x => `${x.feature} ${x.from}->${x.to}`).join(', ') || 'none'}`);
  const accepted = meetsTargets(candidate.heldOut);
  if (opts.write) {
    const file = toWeightsFile(best, { version: cfg.candidate, start: ATO_WEIGHTS_V1, trainSeeds: opts.train, heldOutSeeds: opts.heldOut, train: best.m, heldOut: candidate.heldOut, bands: REPLAY_BANDS, killChainVersion: KILL_CHAIN_CONFIG.version, config: opts.config, priors: cfg.priors, trainTargets: cfg.trainTargets });
    const weightsPath = weightsPathFor(cfg.candidate);
    const reportPath = reportPathFor(cfg.candidate);
    write(weightsPath, `${JSON.stringify(file, null, 2)}\n`);
    write(reportPath, `${JSON.stringify({
      tool: 'backend/evaluation/ato/calibrate-cli.js', config: opts.config, candidate: cfg.candidate, featuresVersion: FEATURES_VERSION, bands: REPLAY_BANDS, killChainVersion: KILL_CHAIN_CONFIG.version, sellers: opts.sellers,
      trainSeeds: opts.train, heldOutSeeds: opts.heldOut, referenceSeeds: opts.reference, targets: TARGETS, trainTargets: cfg.trainTargets, priors: cfg.priors,
      datasets: [...sets.train, ...sets.heldOut, ...sets.reference].map(d => ({ seed: d.seed, events: d.events, scored: d.rows.length, labels: d.labels.length, skipped: d.skipped })),
      versions: Object.fromEntries(Object.entries(versions).map(([v, r]) => [v, Object.fromEntries(Object.entries(r).map(([k, m]) => [k, metricsSummary(m)]))])),
      candidateWeights: { critical: best.critical, weights: best.weights.weights, objective: best.j },
      moves,
      meetsTargets: accepted
    }, null, 2)}\n`);
    log(`wrote ${path.relative(process.cwd(), weightsPath)} and ${path.relative(process.cwd(), reportPath)}`);
  }
  log(accepted ? 'held-out targets MET' : 'held-out targets NOT met (v1 stays active; the controller decides)');
  return accepted ? 0 : 2;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCalibrateCli().then((code) => process.exit(code)).catch((err) => { console.error(`ato:calibrate: ${err.message}`); process.exit(1); });
}
