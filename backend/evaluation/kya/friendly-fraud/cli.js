// backend/evaluation/kya/friendly-fraud/cli.js — npm run kya:evaluate-friendly-fraud (free, offline)
//   -- --seeds 7[,8]         smoke on development seeds (1-99, 9341): prints, writes nothing
//   -- --calibrate           seeds 3101-3106: checks that every cause occurs and every dispute completes, prints no result, freezes the config
//   -- --confirm-held-out    seeds 3401-3406, ONCE: writes reports/kya-friendly-fraud-heldout-3401-3406.json, then prints
// Exit code: 0 done, whatever the numbers are; 1 refused, failed or incomplete: then no number is printed.
import { pathToFileURL } from 'url';
import { parseFlags } from '../../safety/classifier/cli-args.js';
import { failureLine, parseSeeds } from '../verification-eval-cli.js';
import { calibrate, runFriendlyFraudEvaluation } from './evaluation.js';

const USAGE = `Usage: npm run kya:evaluate-friendly-fraud -- --seeds a[,b]        (smoke, writes nothing)
       npm run kya:evaluate-friendly-fraud -- --calibrate          (seeds 3101-3106, no result, freezes the config)
       npm run kya:evaluate-friendly-fraud -- --confirm-held-out   (seeds 3401-3406, once, writes the report)`;

export async function main(argv = process.argv.slice(2), { out = console.log, err = console.error, evaluate = runFriendlyFraudEvaluation, calibrateRun = calibrate } = {}) {
  let p;
  try {
    p = parseFlags(argv, { seeds: 'value', 'confirm-held-out': 'boolean', calibrate: 'boolean' });
    if (p.values.calibrate && Object.keys(p.values).length > 1) throw new Error('--calibrate takes no other flags');
  } catch (e) { err(e.message); return 1; }
  if (p.help) { out(USAGE); return 0; }
  try {
    if (p.values.calibrate) { out(JSON.stringify(await calibrateRun())); return 0; }
    const { seeds } = p.values;
    const { causes: _causes, config: _config, inputs: _inputs, ...shown } = await evaluate({ ...(seeds === undefined ? {} : { seeds: parseSeeds(seeds) }), confirmHeldOut: p.values['confirm-held-out'] === true });
    out(JSON.stringify(shown));
    return 0;
  } catch (e) { err(failureLine(e)); return 1; }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().then((c) => process.exit(c));
