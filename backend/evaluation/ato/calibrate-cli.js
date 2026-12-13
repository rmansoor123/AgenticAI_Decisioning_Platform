// backend/evaluation/ato/calibrate-cli.js
/**
 * npm run ato:calibrate -- [--train 101,...] [--held-out 201,...] [--sellers 30] [--restarts 2] [--rounds 12] [--write]
 * Free and offline: plans are replayed in-process (no database, Kafka or LLM). Tunes ato-weights-v2 on the train seeds
 * and reports on the held-out seeds (default size, >= 30 sellers). --write writes services/ato/config/ato-weights-v2.json
 * and evaluation/ato/reports/ato-weights-v2-calibration.json; it never changes which weights are active (Task 4 Step 8).
 * Exit code: 0 held-out targets met, 2 not met, 1 error. Output: counts and rates only (no seller ids).
 */
import path from 'path';
import process from 'process';
import { mkdirSync, writeFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { parseFlags } from '../safety/classifier/cli-args.js';
import { ATO_WEIGHTS_V1 } from '../../services/ato/scoring.js';
import { KILL_CHAIN_CONFIG } from '../../services/ato/kill-chain.js';
import { REPLAY_BANDS } from './replay.js';
import { buildDataset, DATASET_DEFAULTS } from './datasets.js';
import { evaluateWeights, meetsTargets, metricsSummary, objective, searchWeights, toWeightsFile, TARGETS } from './calibrate.js';

export const WEIGHTS_V2_PATH = fileURLToPath(new URL('../../services/ato/config/ato-weights-v2.json', import.meta.url));
export const REPORT_PATH = fileURLToPath(new URL('./reports/ato-weights-v2-calibration.json', import.meta.url));
export const USAGE = `Usage: npm run ato:calibrate -- [--train 101,102,103,104,105,106] [--held-out 201,202,203,204,205,206] [--sellers 30] [--restarts 2] [--rounds 12] [--write]
  Offline and free (in-process replay of seeded simulator plans; no database, Kafka or LLM).
  --train / --held-out  comma lists of integer seeds (disjoint)
  --sellers K           sellers per plan (default 30; --write requires >= 30)
  --restarts / --rounds search effort (defaults 2 / 12)
  --write               write ato-weights-v2.json and the calibration report (never switches the active weights)
Targets on the held-out seeds: benign high <= ${TARGETS.benignHighRateMax * 100}% of scored benign events; every attack label >= grey; >= ${TARGETS.accountTakeoverHighRateMin * 100}% of account-takeover labels high (score or kill chain); stuffing reported apart.`;
const FLAGS = Object.freeze({ train: 'value', 'held-out': 'value', sellers: 'value', restarts: 'value', rounds: 'value', write: 'boolean' });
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
  const train = seeds(values.train, [101, 102, 103, 104, 105, 106]);
  const heldOut = seeds(values['held-out'], [201, 202, 203, 204, 205, 206]);
  if (train.some(s => heldOut.includes(s))) throw new Error('--train and --held-out must be disjoint');
  const sellers = int(values.sellers, 'sellers', 8, 100, DATASET_DEFAULTS.sellers);
  const write = values.write === true;
  if (write && sellers < 30) throw new Error('--write needs at least 30 sellers per plan (held-out seeds are default-sized)');
  return { train, heldOut, sellers, restarts: int(values.restarts, 'restarts', 1, 10, 2), rounds: int(values.rounds, 'rounds', 1, 50, 12), write };
}

const fmt = (m) => `benign high ${(m.benignHighRate * 100).toFixed(2)}% grey ${(m.benignGreyRate * 100).toFixed(2)}% (${m.benignScored} scored); attacks >= grey ${(m.attackGreyCoverage * 100).toFixed(1)}%; takeovers high ${(m.accountTakeoverHighRate * 100).toFixed(1)}%; stuffing grey ${m.stuffing.greyRate === null ? 'n/a' : (m.stuffing.greyRate * 100).toFixed(1) + '%'} high ${m.stuffing.highRate === null ? 'n/a' : (m.stuffing.highRate * 100).toFixed(1) + '%'} (${m.stuffing.labels}); spread-chain benign high ${(m.benignSpreadChain.rate * 100).toFixed(2)}% (${m.benignSpreadChain.highEvents} events, ${m.benignSpreadChain.sellers}/${m.benignSpreadChain.cleanSellers} clean sellers)`;

export async function runCalibrateCli({ argv = process.argv, log = console.log, write = (p, text) => { mkdirSync(path.dirname(p), { recursive: true }); writeFileSync(p, text); }, build = buildDataset } = {}) {
  const parsed = parseFlags(argv.slice(2), FLAGS);
  if (parsed.help) { log(USAGE); return 0; }
  const opts = parseCalibrateOptions(parsed.values);
  const load = async (list, role) => {
    const out = [];
    for (const seed of list) {
      const ds = await build(seed, { sellers: opts.sellers });
      log(`  ${role} seed ${seed}: ${ds.events} events, ${ds.rows.length} scored, ${ds.labels.length} labels${ds.skipped.length ? `, skipped ${ds.skipped.join(',')}` : ''}`);
      out.push(ds);
    }
    return out;
  };
  log(`ato:calibrate: replaying ${opts.train.length} train + ${opts.heldOut.length} held-out seeds (${opts.sellers} sellers each)`);
  const train = await load(opts.train, 'train');
  const heldOut = await load(opts.heldOut, 'held-out');
  const evalOpts = { bands: REPLAY_BANDS, chainConfig: KILL_CHAIN_CONFIG };
  const v1 = { train: evaluateWeights(ATO_WEIGHTS_V1, train, evalOpts), heldOut: evaluateWeights(ATO_WEIGHTS_V1, heldOut, evalOpts) };
  log(`v1 train:    ${fmt(v1.train)}`);
  log(`v1 held-out: ${fmt(v1.heldOut)}`);
  const best = searchWeights({ datasets: train, start: ATO_WEIGHTS_V1, ...evalOpts, seed: 1, restarts: opts.restarts, maxRounds: opts.rounds });
  const v2Held = evaluateWeights(best.weights, heldOut, evalOpts);
  log(`v2 train:    ${fmt(best.m)} (objective ${objective(best.m, best.weights, ATO_WEIGHTS_V1).toFixed(4)} vs v1 ${objective(v1.train, ATO_WEIGHTS_V1, ATO_WEIGHTS_V1).toFixed(4)})`);
  log(`v2 held-out: ${fmt(v2Held)}`);
  log(`v2 critical: travel ${best.critical.travel ?? 'none'}, in-session device switch ${best.critical.mismatch ? 'on' : 'off'}`);
  const accepted = meetsTargets(v2Held);
  if (opts.write) {
    const file = toWeightsFile(best, { start: ATO_WEIGHTS_V1, trainSeeds: opts.train, heldOutSeeds: opts.heldOut, train: best.m, heldOut: v2Held, bands: REPLAY_BANDS, killChainVersion: KILL_CHAIN_CONFIG.version });
    write(WEIGHTS_V2_PATH, `${JSON.stringify(file, null, 2)}\n`);
    write(REPORT_PATH, `${JSON.stringify({
      tool: 'backend/evaluation/ato/calibrate-cli.js', bands: REPLAY_BANDS, killChainVersion: KILL_CHAIN_CONFIG.version, sellers: opts.sellers,
      trainSeeds: opts.train, heldOutSeeds: opts.heldOut, targets: TARGETS,
      datasets: [...train, ...heldOut].map(d => ({ seed: d.seed, events: d.events, scored: d.rows.length, labels: d.labels.length, skipped: d.skipped })),
      v1: { train: metricsSummary(v1.train), heldOut: metricsSummary(v1.heldOut) },
      v2: { train: metricsSummary(best.m), heldOut: metricsSummary(v2Held), critical: best.critical, weights: best.weights.weights },
      meetsTargets: accepted
    }, null, 2)}\n`);
    log(`wrote ${path.relative(process.cwd(), WEIGHTS_V2_PATH)} and ${path.relative(process.cwd(), REPORT_PATH)}`);
  }
  log(accepted ? 'held-out targets MET' : 'held-out targets NOT met (v1 stays active; the controller decides)');
  return accepted ? 0 : 2;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCalibrateCli().then((code) => process.exit(code)).catch((err) => { console.error(`ato:calibrate: ${err.message}`); process.exit(1); });
}
