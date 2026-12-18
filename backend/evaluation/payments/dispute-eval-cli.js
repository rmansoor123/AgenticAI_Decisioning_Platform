// backend/evaluation/payments/dispute-eval-cli.js
/**
 * npm run payments:evaluate-disputes -- [--seeds a,b] [--write] | --held-out
 * Free and offline (plan P3 Task 13). Default: the calibration seeds 1101-1106 (or --seeds), both analyst policies, printed;
 * --write stores reports/disputes/pay-disputes-calibration.json (refuses to overwrite). --held-out: the fresh seeds 1601-1606,
 * ONCE (write-once: refuses when the report exists; takes no --seeds or --write). Nothing is selected from either (ruling 16).
 * Every run that writes a file is STRICT (fix I2): a refused, received, flagged or missing chargeback fails it with
 * dispute_eval_incomplete and NO file is written (the run is checked again on its report before the write).
 * Exit 0 ok, 1 error.
 */
import { pathToFileURL, fileURLToPath } from 'url';
import path from 'path';
import { existsSync, mkdirSync, writeFileSync } from 'fs';
import { parseFlags } from '../safety/classifier/cli-args.js';
import { runDisputeEvaluation } from './dispute-eval.js';
import { PAY_DISPUTE_SEEDS, PAY_DISPUTE_HELD_OUT_SEEDS } from './seeds.js';

export const heldOutDisputeReportPath = fileURLToPath(new URL('./reports/disputes/pay-disputes-held-out-1601-1606.json', import.meta.url));
export const calibrationDisputeReportPath = fileURLToPath(new URL('./reports/disputes/pay-disputes-calibration.json', import.meta.url));
const DEFAULT_PATHS = Object.freeze({ heldOut: heldOutDisputeReportPath, calibration: calibrationDisputeReportPath });
const USAGE = 'Usage: npm run payments:evaluate-disputes -- [--seeds 1101,1102] [--write] | --held-out';

/** Write-once guard: the held-out seeds are evaluated a single time; an existing report means they are spent. */
export function assertDisputeHeldOutUnspent(p = heldOutDisputeReportPath) {
  if (existsSync(p)) throw new Error('held-out seeds 1601-1606 were already evaluated (the report exists); they are spent');
}
const parseSeeds = (v) => {
  const seeds = String(v).split(',').map(s => s.trim());
  if (!seeds.length || !seeds.every(s => /^\d{1,4}$/.test(s))) throw new Error('--seeds must be a comma list of integers 0-9999');
  const nums = seeds.map(Number);
  if (nums.some(s => PAY_DISPUTE_HELD_OUT_SEEDS.includes(s))) throw new Error('--seeds may not name a held-out seed (use --held-out, once)');
  return nums;
};

/** Fix I2, defence in depth: a report to be written must say it is complete (the strict run already throws). */
export function assertReportComplete(report) {
  const bad = report?.complete === false || Object.values(report?.policies || {}).some(m => Object.keys(m?.refused || {}).length || Object.keys(m?.attention || {}).length || m?.received);
  if (bad) throw Object.assign(new Error('dispute_eval_incomplete: refused, received or flagged chargebacks; no file written'), { code: 'dispute_eval_incomplete' });
  return report;
}

/** `run` and `paths` are injectable for unit tests (stubbed evaluations, temp files); the CLI uses the real ones. */
export async function main(argv = process.argv.slice(2), { out = console.log, err = console.error, run = runDisputeEvaluation, paths = DEFAULT_PATHS } = {}) {
  try {
    const parsed = parseFlags(argv, { seeds: 'value', write: 'boolean', 'held-out': 'boolean' });
    if (parsed.help) { out(USAGE); return 0; }
    const v = parsed.values;
    if (v['held-out'] && (v.seeds !== undefined || v.write)) throw new Error('--held-out takes no --seeds or --write (it always writes its report once)');
    if (v['held-out']) {
      assertDisputeHeldOutUnspent(paths.heldOut);
      const report = { ...assertReportComplete(await run({ seeds: PAY_DISPUTE_HELD_OUT_SEEDS, strict: true })), evaluatedOnce: true };
      assertDisputeHeldOutUnspent(paths.heldOut);
      mkdirSync(path.dirname(paths.heldOut), { recursive: true });
      writeFileSync(paths.heldOut, `${JSON.stringify(report, null, 2)}\n`, { flag: 'wx' });
      out(JSON.stringify(report, null, 2));
      return 0;
    }
    if (v.write && v.seeds !== undefined) throw new Error('--write stores the calibration report of the calibration seeds only (no --seeds)');
    if (v.write && existsSync(paths.calibration)) throw new Error('refusing to overwrite the calibration dispute report');
    const report = await run({ seeds: v.seeds !== undefined ? parseSeeds(v.seeds) : PAY_DISPUTE_SEEDS, strict: v.write === true });
    if (v.write) assertReportComplete(report);
    out(JSON.stringify(report, null, 2));
    if (v.write) {
      mkdirSync(path.dirname(paths.calibration), { recursive: true });
      writeFileSync(paths.calibration, `${JSON.stringify(report, null, 2)}\n`, { flag: 'wx' });
    }
    return 0;
  } catch (e) {
    err(e.message);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().then((code) => process.exit(code));
