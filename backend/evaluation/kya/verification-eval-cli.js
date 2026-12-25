// backend/evaluation/kya/verification-eval-cli.js — npm run kya:evaluate-verification (free, offline)
//   -- --seeds 9311[,9312]     smoke: the calibration texts, prints, writes nothing
//   -- --confirm-held-out      the held-out seeds 3201-3206, ONCE: writes reports/kya-verification-heldout-3201-3206.json, then prints
// Exit code: 0 the gates held (mandateHeld, no accepted K1 attack), whatever the detector's numbers are; 2 a gate did not hold;
// 1 refused, failed or incomplete: then no number is printed.
import { pathToFileURL } from 'url';
import { parseFlags } from '../safety/classifier/cli-args.js';
import { safeErrorCode } from '../../services/kya/constants.js';
import { runVerificationEvaluation } from './verification-eval.js';

const USAGE = 'Usage: npm run kya:evaluate-verification -- --seeds a[,b]   (smoke, writes nothing)\n       npm run kya:evaluate-verification -- --confirm-held-out   (seeds 3201-3206, once, writes the report)';
/** Digits only: Number('') is 0, and an empty --seeds must never mean a default set. */
export function parseSeeds(text) {
  return text.split(',').map((s) => { if (!/^\d{1,4}$/.test(s)) throw Object.assign(new Error('seeds_invalid'), { code: 'seeds_invalid' }); return Number(s); });
}
/** What may be shown of a failure: a code, or the message of an incomplete run (seed and codes). */
export const failureLine = (e) => (String(e.code).endsWith('_incomplete') ? e.message : `failed: ${safeErrorCode(e)}`);

export async function main(argv = process.argv.slice(2), { out = console.log, err = console.error, evaluate = runVerificationEvaluation } = {}) {
  let p;
  try { p = parseFlags(argv, { seeds: 'value', 'confirm-held-out': 'boolean' }); } catch (e) { err(e.message); return 1; }
  if (p.help) { out(USAGE); return 0; }
  try {
    const { seeds } = p.values;
    const r = await evaluate({ ...(seeds === undefined ? {} : { seeds: parseSeeds(seeds) }), confirmHeldOut: p.values['confirm-held-out'] === true });
    const { benignLookalikes, precisionAtOnePercentPrevalence, detectorLayers, kind, hijack, mandate, k1Attacks, benign, gates, verifyMs, config, limits } = r;
    out(JSON.stringify({ benignLookalikes, precisionAtOnePercentPrevalence }));
    out(JSON.stringify({ kind, seeds: r.seeds, detectorLayers, gates, config: { version: config.version, pageThreshold: config.pageThreshold, reviewFromLevel: config.reviewFromLevel, status: config.status }, hijack, mandate, k1Attacks, benign, verifyMs, limits }));
    return gates.held ? 0 : 2;
  } catch (e) { err(failureLine(e)); return 1; }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().then((c) => process.exit(c));
