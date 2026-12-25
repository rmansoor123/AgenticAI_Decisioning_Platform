// backend/evaluation/kya/calibrate-hijack.js — npm run kya:calibrate-hijack [-- --seeds 9311] (free, offline; plan K2 Task 7).
// Tries six settings on the calibration seeds 3101-3106 and texts, writes the report once, then the choice and `status: 'frozen'`
// (with the report's hash) to services/kya/config/kya-hijack-v1.json. With other seeds it prints and writes nothing.
// The rule: the highest recall among the settings that meet the target (precision of at least 0.90 on at least 10 flagged
// checkouts); if none does, the highest F1, and the report says so. Ties: the higher threshold, then the higher review level. But
// settings with the same counts throughout are no reason for a change: among them the config's threshold stays.
// A version names one set of values: a choice that differs from the config's values gets the next version (the file keeps its
// name). The tree must be clean: the held-out run accepts only the code of the commit this ran on.
// Exit code: 0 done, also when the precision target was missed; 1 refused, failed or incomplete.
import { existsSync, readFileSync, renameSync, writeFileSync } from 'fs';
import path from 'path';
import { pathToFileURL } from 'url';
import { parseFlags } from '../safety/classifier/cli-args.js';
import { checkHijackConfig } from '../../services/kya/hijack.js';
import {
  CALIBRATION_REPORT, DETECTOR_LAYERS, EVAL_MINUTES, HIJACK_CONFIG_FILE, LIMITS, VERIFICATION_EVAL_VERSION, addCounts, assertUnchanged, chosenOf, cleanState, createGit, fault, gatesOf, hashesNow, measuresOf, rated, ratios, resultsOf, runSeeds, runVerificationSeed, sha256Of, writeOnce
} from './verification-eval.js';
import { failureLine, parseSeeds } from './verification-eval-cli.js';
import { KYA_CALIBRATION_SEEDS, KYA_EVAL_ANCHOR, KYA_HELD_OUT_K2_SEEDS, assertK2EvalSeeds } from './seeds.js';

export const GRID = Object.freeze({ pageThreshold: Object.freeze([0.6, 0.7, 0.85]), reviewFromLevel: Object.freeze([2, 3]) });
export const PRECISION_TARGET = 0.9;
export const MINIMUM_FLAGGED = 10;
const RULE = 'highest recall (every redirect counts, a degraded miss is a miss) with precision >= 0.90 on at least 10 flagged checkouts; if none, highest F1; ties: higher threshold, then higher review level; among settings with the same counts throughout the threshold of the config stays';
const flaggedOf = (counts) => counts.tp + counts.fp;
const meetsTarget = (counts) => flaggedOf(counts) >= MINIMUM_FLAGGED && counts.tp / flaggedOf(counts) >= PRECISION_TARGET;

/** `settings`: { pageThreshold, reviewFromLevel, counts }, the counts being the confusion table at that level. `current`: the
 *  threshold of the config. -> { chosen, targetMet, tied: the settings with the same counts as the chosen one, itself included,
 *  or [] when it is the only one }. */
export function chooseSetting(settings, current) {
  const good = settings.filter(s => meetsTarget(s.counts));
  const value = (s) => ratios(s.counts)[good.length ? 'recall' : 'f1'] ?? 0;
  const highest = (a, b) => b.pageThreshold - a.pageThreshold || b.reviewFromLevel - a.reviewFromLevel;
  const [best] = (good.length ? [...good] : [...settings]).sort((a, b) => value(b) - value(a) || highest(a, b));
  const same = settings.filter(s => Object.keys(best.counts).every(k => s.counts[k] === best.counts[k]));
  const [chosen] = [...same].sort((a, b) => (b.pageThreshold === current) - (a.pageThreshold === current) || highest(a, b));
  return { chosen, targetMet: good.length > 0, tied: same.length > 1 ? same : [] };
}
export function nextVersion(version) {
  const m = /^(kya-hijack-v)(\d+)$/.exec(version);
  if (!m) throw fault('hijack_version_invalid');
  return `${m[1]}${Number(m[2]) + 1}`;
}

export async function runCalibration({ seeds = [...KYA_CALIBRATION_SEEDS], configFile = HIJACK_CONFIG_FILE, reportFile = CALIBRATION_REPORT, runSeed = runVerificationSeed, git = createGit(), hashes = hashesNow } = {}) {
  const smoke = !(Array.isArray(seeds) && seeds.some(s => KYA_CALIBRATION_SEEDS.includes(s) || KYA_HELD_OUT_K2_SEEDS.includes(s)));
  assertK2EvalSeeds(seeds, smoke ? 'smoke' : 'calibration');
  const base = JSON.parse(readFileSync(configFile, 'utf8'));
  checkHijackConfig({ ...base });
  if (!smoke) {
    if (base.status !== 'provisional') throw fault('config_already_frozen');
    if (existsSync(reportFile)) throw fault('calibration_report_exists');
  }
  const used = smoke ? seeds : [...KYA_CALIBRATION_SEEDS];
  const state = smoke ? null : cleanState(git);
  const settings = [];
  const resultsAt = new Map();   // threshold -> the seeds' results; one replay serves both review levels
  for (const pageThreshold of GRID.pageThreshold) {
    const config = checkHijackConfig({ ...base, pageThreshold });
    const results = await runSeeds({ seeds: used, runSeed, incomplete: 'calibration_incomplete', textSet: 'calibration', minutes: EVAL_MINUTES, config, levels: GRID.reviewFromLevel });
    resultsAt.set(pageThreshold, results);
    for (const reviewFromLevel of GRID.reviewFromLevel) {
      const c = addCounts(results.map(r => r.byLevel[reviewFromLevel]));
      if (!gatesOf(c).held) throw fault('calibration_gates_failed');   // something is broken: nothing to tune
      settings.push({ pageThreshold, reviewFromLevel, counts: c.hijack.atReviewLevel });
    }
  }
  if (!smoke) assertUnchanged(git, state, 'calibration_incomplete');
  const { chosen: { pageThreshold, reviewFromLevel, counts }, targetMet, tied } = chooseSetting(settings, base.pageThreshold);
  const versionChanged = pageThreshold !== base.pageThreshold || reviewFromLevel !== base.reviewFromLevel;
  const values = { ...base, version: versionChanged ? nextVersion(base.version) : base.version, pageThreshold, reviewFromLevel };
  const nameOf = (s) => ({ pageThreshold: s.pageThreshold, reviewFromLevel: s.reviewFromLevel });
  const report = {
    version: VERIFICATION_EVAL_VERSION, kind: smoke ? 'smoke' : 'calibration', seeds: used, textSet: 'calibration', minutes: EVAL_MINUTES, anchor: KYA_EVAL_ANCHOR, generatedAt: new Date().toISOString(),
    chosen: chosenOf(values), versionChanged, before: chosenOf(base),
    precisionTarget: { value: PRECISION_TARGET, minimumFlagged: MINIMUM_FLAGGED, met: targetMet, flagged: flaggedOf(counts), precision: rated(counts.tp, flaggedOf(counts)) }, tied: tied.map(nameOf), rule: RULE,
    grid: settings.map(s => ({ ...nameOf(s), meetsTarget: meetsTarget(s.counts), flagged: flaggedOf(s.counts), ...measuresOf(s.counts) })),
    results: resultsOf(resultsAt.get(pageThreshold), reviewFromLevel), detectorLayers: [...DETECTOR_LAYERS], ...(smoke ? {} : { commit: state.commit }), hashes: hashes(), limits: [...LIMITS]
  };
  if (smoke) return { ...report, written: false };
  const text = writeOnce(reportFile, report, 'calibration_report_exists');
  const frozen = { ...values, status: 'frozen', calibration: { report: path.basename(reportFile), sha256: sha256Of(text) } };
  writeFileSync(`${configFile}.tmp`, `${JSON.stringify(frozen, null, 2)}\n`);
  renameSync(`${configFile}.tmp`, configFile);
  return { ...report, written: true };
}

const USAGE = 'Usage: npm run kya:calibrate-hijack   (seeds 3101-3106: writes the report and freezes the config, once)\n       npm run kya:calibrate-hijack -- --seeds a[,b]   (smoke, writes nothing)';
export async function main(argv = process.argv.slice(2), { out = console.log, err = console.error, calibrate = runCalibration } = {}) {
  let p;
  try { p = parseFlags(argv, { seeds: 'value' }); } catch (e) { err(e.message); return 1; }
  if (p.help) { out(USAGE); return 0; }
  try {
    const { seeds } = p.values;
    const r = await calibrate(seeds === undefined ? {} : { seeds: parseSeeds(seeds) });
    out(JSON.stringify({ benignLookalikes: r.results.benignLookalikes, precisionAtOnePercentPrevalence: r.results.precisionAtOnePercentPrevalence }));
    for (const g of r.grid) out(JSON.stringify({ pageThreshold: g.pageThreshold, reviewFromLevel: g.reviewFromLevel, precision: g.precision, recall: g.recall, falsePositiveRate: g.falsePositiveRate, f1: g.f1 }));
    out(JSON.stringify({ kind: r.kind, seeds: r.seeds, detectorLayers: r.detectorLayers, chosen: r.chosen, versionChanged: r.versionChanged, degraded: r.results.hijack.degraded, scans: r.results.hijack.scans, gates: r.results.gates, limits: r.limits }));
    const { value, minimumFlagged, met, flagged, precision } = r.precisionTarget;
    out(`precision target ${value} ${met ? 'met' : 'MISSED (chosen by F1)'}: ${flagged} flagged, precision ${precision.rate}, 95 % ${precision.ci95?.join('-') ?? 'unknown'} (needs at least ${minimumFlagged} flagged)`);
    if (r.tied.length) out(`same counts: ${r.tied.map(s => `${s.pageThreshold}/${s.reviewFromLevel}`).join(', ')}: the data do not tell these settings apart`);
    out(r.written ? 'report written, config frozen' : 'nothing written');
    return 0;
  } catch (e) { err(failureLine(e)); return 1; }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().then((c) => process.exit(c));
