// backend/evaluation/kya/farm-eval-cli.js — npm run kya:evaluate-farms (plan K3 Task 7; free, offline)
//   -- --calibrate --write [--round 2]   seeds 3101-3106, once per round: writes reports/kya-farm-calibration-3101-3106[-round-2].json
//   -- --held-out --write                seeds 3301-3306, ONCE: writes reports/kya-farm-held-out-3301-3306.json, then prints
//   -- --seeds 1801[,1802]               smoke on seeds below 1900: prints, writes nothing
// Exit code: 0 done, also when a target was missed (they are findings); 1 refused, failed or incomplete: then no number is printed.
import { pathToFileURL } from 'url';
import { parseFlags } from '../safety/classifier/cli-args.js';
import { runFarmEvaluation } from './farm-eval.js';
import { CALIBRATION_LIMIT } from './farm-report.js';
import { HELD_OUT_FILE, calibrationFile } from './farm-seal.js';
import { KYA_CALIBRATION_SEEDS, KYA_K3_HELD_OUT_SEEDS } from './seeds.js';
import { fault } from './verification-eval.js';
import { failureLine, parseSeeds } from './verification-eval-cli.js';

const USAGE = 'Usage: npm run kya:evaluate-farms -- --calibrate --write [--round 2] | --held-out --write | --seeds a[,b]';
const share = (r) => (r === null ? 'not in this configuration' : `${r.rate ?? 'nothing to measure'} (${r.count} of ${r.of}${r.ci95 ? `, 95 % ${r.ci95.join('-')}` : ''}${r.upper95 === undefined ? '' : `; the true rate could still be up to ${r.upper95}`})`);

const nameOf = (t) => `${t.id}${t.estimate ? ` (${t.estimate} estimate)` : ''}`;
const verdictOf = (t) => `${t.met ? 'met' : 'NOT met'}${t.trivial ? `; it says nothing: ${t.reason}` : ''}`;
const ranked = ({ value, ci95 }) => `${value}${ci95 ? ` (95 % ${ci95.join('-')})` : ''}`;

/** The lines that a person reads first; the report has the rest. */
export function linesOf(r) {
  const { fraud } = r.money;
  return [
    `${r.configuration} (${r.kind}, seeds ${r.seeds.join(', ')})`,
    '  95 %: where the number falls in 95 of 100 cases when the same seeds are drawn again at random; rough with few seeds',
    ...(r.farms ? [`  farm precision ${share(r.farms.precision)}, recall ${share(r.farms.recall)}`, `  wrong farms ${JSON.stringify(r.farms.wrong)}, minutes to detection ${JSON.stringify(r.farms.minutesToDetection)}`] : []),
    `  lookalike checkouts raised ${share(r.lookalikes.all.raised)}; by the farm ${share(r.lookalikes.all.raisedByFarm)}; by the model ${share(r.lookalikes.all.raisedByModel)}`,
    `  lookalike checkouts of people in a farm ${share(r.lookalikes.all.ofFlaggedPeople)}, of touched groups ${share(r.lookalikes.all.ofTouchedGroups)}`,
    ...(r.model ? [`  model AUC ${ranked(r.model.measured.auc)}, average precision ${ranked(r.model.measured.averagePrecision)}, recall at ${r.model.greyFrom}: ${share(r.model.measured.recall)}`] : []),
    ...(r.reputation ? [`  honest operators wrongly recommended for restriction ${share(r.reputation.wrongRecommendations)}`] : []),
    `  fraud USD ${fraud.approvedUsd}: refused ${fraud.refused.usd}, reviewed ${fraud.reviewed.usd}, stepped up ${fraud.steppedUp.usd}, untouched ${fraud.untouched.usd}`,
    `  of it stopped (simulated): upper estimate ${share(fraud.stoppedUpperEstimate)}, lower estimate ${share(fraud.stoppedLowerEstimate)}`,
    ...(r.targets ?? []).map(t => `  target ${nameOf(t)}: ${t.value} (${t.atLeast ? 'at least' : 'at most'} ${t.target}) ${verdictOf(t)}`),
    ...(r.withoutDisclosedSeed ? r.withoutDisclosedSeed.targets.map(t => `  without seed ${r.withoutDisclosedSeed.seed}, ${nameOf(t)}: ${t.value} ${verdictOf(t)}`) : []),
    ...(r.kind === 'calibration' ? [`  ${CALIBRATION_LIMIT}`] : [])
  ];
}

export async function main(argv = process.argv.slice(2), { out = console.log, err = console.error, evaluate = runFarmEvaluation } = {}) {
  let p;
  try { p = parseFlags(argv, { calibrate: 'boolean', 'held-out': 'boolean', seeds: 'value', write: 'boolean', round: 'value' }); } catch (e) { err(e.message); return 1; }
  if (p.help) { out(USAGE); return 0; }
  const { calibrate = false, 'held-out': heldOut = false, seeds, write = false, round = '1' } = p.values;
  try {
    if ([calibrate, heldOut, seeds !== undefined].filter(Boolean).length !== 1) { err(USAGE); return 1; }
    if (seeds !== undefined && write) throw fault('smoke_writes_nothing');
    if (!/^[12]$/.test(round) || (round !== '1' && !calibrate)) throw fault('round_invalid');
    const r = await evaluate({ seeds: heldOut ? [...KYA_K3_HELD_OUT_SEEDS] : calibrate ? [...KYA_CALIBRATION_SEEDS] : parseSeeds(seeds), heldOut, write, round: Number(round) });
    linesOf(r).forEach(l => out(l));
    if (calibrate) out(`  band ${r.band.greyFrom} confirmed; farm rule ${r.farmRule.decision}; Payments weights ${r.paymentsWeights.decision} (${JSON.stringify(r.paymentsWeights.chosen)})${r.changeProposed ? '\n  a change is proposed: see farmRule and paymentsWeights in the report' : ''}`);
    out(seeds === undefined ? `written: reports/${heldOut ? HELD_OUT_FILE : calibrationFile(Number(round))}` : 'nothing written');
    return 0;
  } catch (e) { err(failureLine(e)); return 1; }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().then((c) => { process.exitCode = c; });
