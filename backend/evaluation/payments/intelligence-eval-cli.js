// backend/evaluation/payments/intelligence-eval-cli.js
// npm run payments:evaluate-intelligence -- [--seeds a,b] [--write] | --held-out   (free, offline, $0; plan P4 ruling 16)
// Default: the calibration seeds 1101-1106, printed (with --write: stored as the calibration report). --held-out (controller
// only, ONCE): the held-out seeds 1701-1706, written (inside the library call) to the write-once held-out report before
// anything is printed; refused when that report exists. An
// incomplete run prints only its checks and writes nothing. Unknown flags are rejected. Exit 0 ok, 1 error (with a code).
import path from 'path';
import { existsSync } from 'fs';
import { fileURLToPath } from 'url';
import { runIntelligenceEvaluation, writeIntelligenceReport, resolveSeeds, HELD_OUT_REPORT, CALIBRATION_REPORT } from './intelligence-eval.js';

export const USAGE = [
  'Usage: npm run payments:evaluate-intelligence -- [--seeds a,b] [--write] | --held-out',
  'Free and offline: replays seeded plans in memory with the staging pay-risk-v1 ONNX scored in process, memory counters and a',
  'memory graph; never reads or writes a live table, Redis, Neo4j, Triton or an LLM.',
  '  --seeds a,b   seeds to evaluate (default: the calibration seeds 1101-1106; spent, benchmark, training and held-out seeds are refused)',
  `  --write       store the calibration report (${path.basename(CALIBRATION_REPORT)})`,
  `  --held-out    controller only, ONCE: seeds 1701-1706, written to ${path.basename(HELD_OUT_REPORT)} (write-once; implies the write)`
].join('\n');

const badFlag = (m) => Object.assign(new Error(m), { code: 'bad_flag' });
const FLAGS = Object.freeze({ '--seeds': 'value', '--write': 'bool', '--held-out': 'bool' });

export function parseArgs(argv) {
  const out = { seeds: null, write: false, heldOut: false };
  for (let i = 0; i < argv.length; i++) {
    const f = argv[i];
    if (!Object.hasOwn(FLAGS, f)) throw badFlag(`unknown flag ${f}`);
    if (FLAGS[f] === 'bool') { if (f === '--write') out.write = true; else out.heldOut = true; continue; }
    const v = argv[++i];
    if (v === undefined || v.startsWith('--')) throw badFlag(`${f} needs a value`);
    const list = v.split(',').map(x => x.trim());
    if (!list.length || !list.every(x => /^\d{1,4}$/.test(x))) throw badFlag('--seeds takes a comma-separated list of integers');
    out.seeds = list.map(Number);
  }
  if (out.heldOut && (out.seeds !== null || out.write)) throw badFlag('--held-out stands alone (it runs exactly 1701-1706 and implies the write)');
  return out;
}

export async function main(argv = process.argv.slice(2), { log = console.log, run = runIntelligenceEvaluation, write = writeIntelligenceReport } = {}) {
  if (argv.includes('--help') || argv.includes('-h')) { log(USAGE); return 0; }
  const a = parseArgs(argv);
  const seeds = resolveSeeds({ seeds: a.seeds, heldOut: a.heldOut });   // refuses before anything runs
  if (a.heldOut && existsSync(HELD_OUT_REPORT)) throw Object.assign(new Error('held-out seeds 1701-1706 were already evaluated (the report exists)'), { code: 'held_out_spent' });
  const report = await run({ seeds: a.heldOut ? null : seeds, heldOut: a.heldOut, log });
  if (!report.complete) {
    log(JSON.stringify({ complete: false, checks: report.checks }, null, 2));
    throw Object.assign(new Error('the run was incomplete; nothing was written'), { code: 'intelligence_eval_incomplete' });
  }
  // Review M1: write first, print only after a successful write (the held-out run is written inside runIntelligenceEvaluation).
  let wrote = null;
  if (a.heldOut) { if (!report.writtenTo) throw Object.assign(new Error('the held-out report was not written'), { code: 'intelligence_eval_incomplete' }); wrote = HELD_OUT_REPORT; }
  else if (a.write) wrote = write(report, { heldOut: false });
  log(JSON.stringify(report, null, 2));
  if (wrote) log(`[intelligence] wrote ${wrote}`);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then((c) => process.exit(c)).catch((e) => { console.error(`payments:evaluate-intelligence: ${e.code || 'error'}: ${e.message}`); process.exit(1); });
}
