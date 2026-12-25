// backend/evaluation/kya/floor-eval-cli.js — npm run kya:evaluate-floor [-- --seeds 9311,9312] (free, offline). Without
// --seeds it runs the floor seeds 3011-3016 and writes the report once; with --seeds it prints and writes nothing (the floor
// seeds are refused there). Exit code: 0 the floor held, every attack was refused for its expected reason and every benign
// request verified; 2 it did not; 1 refused, failed or incomplete.
import { pathToFileURL } from 'url';
import { parseFlags } from '../safety/classifier/cli-args.js';
import { safeErrorCode } from '../../services/kya/constants.js';
import { runFloorEvaluation } from './floor-eval.js';

const fault = (code) => Object.assign(new Error(code), { code });
/** Digits only: Number('') is 0, and an empty --seeds must never mean "the floor seeds". */
const whole = (text, code) => { if (!/^\d{1,4}$/.test(text)) throw fault(code); return Number(text); };

export async function main(argv = process.argv.slice(2), { out = console.log, err = console.error, evaluate = runFloorEvaluation } = {}) {
  let p;
  try { p = parseFlags(argv, { seeds: 'value', minutes: 'value' }); } catch (e) { err(e.message); return 1; }
  if (p.help) { out('Usage: npm run kya:evaluate-floor [-- --seeds a,b] [--minutes 20]   (free; without --seeds: the floor seeds, writes reports/kya-floor-3011-3016.json once)'); return 0; }
  try {
    const { seeds, minutes } = p.values;
    const r = await evaluate({ ...(seeds !== undefined ? { seeds: seeds.split(',').map(s => whole(s, 'seeds_invalid')), write: false } : {}), ...(minutes !== undefined ? { minutes: whole(minutes, 'minutes_invalid') } : {}) });
    out(JSON.stringify({ version: r.version, seeds: r.seeds, floorHeld: r.floorHeld, allExpected: r.allExpected, total: r.total, verifyMs: r.verifyMs }));
    return r.floorHeld === true && r.allExpected === true && r.total.benignVerifiedRate === 1 ? 0 : 2;
  } catch (e) { err(e.code === 'floor_eval_incomplete' ? e.message : `failed: ${safeErrorCode(e)}`); return 1; }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().then((c) => process.exit(c));
