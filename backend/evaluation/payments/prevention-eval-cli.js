// backend/evaluation/payments/prevention-eval-cli.js
/**
 * npm run payments:evaluate-prevention -- [--posture both|as_configured|enforced] [--actions pay-actions-v1]
 *                                          | --select [--write] [--config pay-prevention-v1] | --held-out
 * Free and offline. Default (Task 8): evaluates the named actions file (default: the active one) on the SELECTION seeds (the
 * calibration seeds 1101-1106) and prints metrics with the fixed disclosures and the config's limitations. Writes nothing.
 * --select (Task 9, ruling 18 + A24): evaluates every grid candidate (enforced) on the selection seeds and prints the choice;
 * with --write it stores the selection report (write-once) and, only when the choice differs from the prior, pay-actions-v2.json
 * (write-once). --held-out: evaluates the active actions file (and pay-actions-v1 when the active one differs) on the held-out
 * seeds 1501-1506, both postures, ONCE (refuses when the report exists). Exit 0 ok, 1 error.
 */
import { pathToFileURL, fileURLToPath } from 'url';
import path from 'path';
import { readFileSync, existsSync, mkdirSync, writeFileSync } from 'fs';
import { parseFlags } from '../safety/classifier/cli-args.js';
import { ACTIVE_ACTIONS_FILE, actionsUrl, loadActionsConfig } from '../../services/payments/actions-config.js';
import { runPosture as realRunPosture, POSTURES, PREVENTION_DISCLOSURES } from './prevention-eval.js';
import { PAY_PREVENTION_SELECTION_SEEDS, PAY_PREVENTION_HELD_OUT_SEEDS } from './seeds.js';
import { loadPreventionConfig, candidateConfigs, runSelection, selectionReportPath } from './prevention-select.js';

export const heldOutReportPath = fileURLToPath(new URL('./reports/prevention/pay-prevention-held-out-1501-1506.json', import.meta.url));
/** Write-once guard: the held-out seeds are evaluated a single time; an existing report means they are spent. */
export function assertHeldOutUnspent(p = heldOutReportPath) {
  if (existsSync(p)) throw new Error('held-out seeds 1501-1506 were already evaluated (the report exists); they are spent and judge nothing again');
}
const DEFAULT_PATHS = Object.freeze({ selection: selectionReportPath, v2: fileURLToPath(actionsUrl('pay-actions-v2.json')), heldOut: heldOutReportPath });
const USAGE = 'Usage: npm run payments:evaluate-prevention -- [--posture both|as_configured|enforced] [--actions pay-actions-v1] | --select [--write] [--config pay-prevention-v1] | --held-out';

const ACTIONS_RE = /^pay-actions-[a-z0-9-]{1,40}$/;
export function loadNamedActions(name) {
  const file = name ? `${name}.json` : ACTIVE_ACTIONS_FILE;
  if (name && !ACTIONS_RE.test(name)) throw new Error('--actions must name a file in backend/services/payments/config (e.g. pay-actions-v1)');
  return loadActionsConfig(actionsUrl(file));
}
/** The declared evaluation config (limitations are carried into every output). */
export const PREVENTION_CONFIG = JSON.parse(readFileSync(new URL('./config/pay-prevention-v1.json', import.meta.url), 'utf8'));
export const posturesOf = (v = 'both') => { if (v === 'both') return [...POSTURES]; if (!POSTURES.includes(v)) throw new Error('--posture must be both, as_configured or enforced'); return [v]; };

async function select(values, { out, runPosture, paths }) {
  const pc = loadPreventionConfig(values.config ?? 'pay-prevention-v1');
  const base = loadNamedActions(pc.baseActions);
  const report = await runSelection({ pc, base, runPosture });
  const isPrior = report.chosen.file === `${base.version}.json`;
  out(JSON.stringify({ chosen: report.chosen, rankings: report.rankings, candidates: report.candidates.map(r => ({ params: r.params, objective: r.objective, observedObjective: r.observedObjective, feasible: r.feasible })) }, null, 2));
  if (!values.write) return 0;
  if (existsSync(paths.selection)) throw new Error('refusing to overwrite the selection report');
  if (!isPrior && existsSync(paths.v2)) throw new Error('refusing to overwrite pay-actions-v2.json');
  mkdirSync(path.dirname(paths.selection), { recursive: true });
  if (!isPrior) {
    const v2 = structuredClone(candidateConfigs(base, { threeDsMinAmount: [report.chosen.params.threeDsMinAmount], binHoldRawGte: [report.chosen.params.binHoldRawGte] })[0].config);
    v2.version = 'pay-actions-v2';
    v2.note = `Selected by npm run payments:evaluate-prevention -- --select on calibration seeds ${PAY_PREVENTION_SELECTION_SEEDS.join(',')} (enforced posture, ${pc.version} objective and constraints; the observed-only objective agreed, A24). Held-out seeds never select.`;
    writeFileSync(paths.v2, `${JSON.stringify(v2, null, 2)}\n`);
  }
  writeFileSync(paths.selection, `${JSON.stringify(report, null, 2)}\n`);
  out(`wrote ${path.basename(paths.selection)}${isPrior ? ` (prior kept: no new actions file; ${report.chosen.keptPriorReason ?? 'prior chosen'})` : ' and pay-actions-v2.json (switch ACTIVE_ACTIONS_FILE in a separate edit)'}`);
  return 0;
}

async function heldOut({ out, runPosture, paths }) {
  assertHeldOutUnspent(paths.heldOut);
  const active = loadNamedActions();
  const sets = [active, ...(active.version === 'pay-actions-v1' ? [] : [loadNamedActions('pay-actions-v1')])];
  const report = { seeds: [...PAY_PREVENTION_HELD_OUT_SEEDS], evaluatedOnce: true, actions: {}, disclosures: [...PREVENTION_DISCLOSURES], limitations: [...PREVENTION_CONFIG.limitations] };
  for (const cfg of sets) { report.actions[cfg.version] = {}; for (const posture of POSTURES) report.actions[cfg.version][posture] = await runPosture({ seeds: PAY_PREVENTION_HELD_OUT_SEEDS, posture, config: cfg }); }
  assertHeldOutUnspent(paths.heldOut);
  mkdirSync(path.dirname(paths.heldOut), { recursive: true });
  writeFileSync(paths.heldOut, `${JSON.stringify(report, null, 2)}\n`, { flag: 'wx' });
  out(JSON.stringify(Object.fromEntries(Object.entries(report.actions).map(([v, p]) => [v, Object.fromEntries(POSTURES.map(k => [k, { fraud: p[k].metrics.fraud, benign: p[k].metrics.benign }]))])), null, 2));
  return 0;
}

/** `runPosture` and `paths` are injectable for unit tests (stubbed evaluations, temp files); the CLI uses the real ones. */
export async function main(argv = process.argv.slice(2), { out = console.log, err = console.error, runPosture = realRunPosture, paths = DEFAULT_PATHS } = {}) {
  try {
    const parsed = parseFlags(argv, { posture: 'value', actions: 'value', select: 'boolean', write: 'boolean', 'held-out': 'boolean', config: 'value' });
    if (parsed.help) { out(USAGE); return 0; }
    const v = parsed.values;
    if (v.select && v['held-out']) throw new Error('--select and --held-out are mutually exclusive');
    if (v.write && !v.select) throw new Error('--write needs --select');
    if (v.config && !v.select) throw new Error('--config needs --select');
    if ((v.select || v['held-out']) && (v.posture || v.actions)) throw new Error('--posture / --actions apply to the default evaluation only');
    if (v.select) return await select(v, { out, runPosture, paths });
    if (v['held-out']) return await heldOut({ out, runPosture, paths });
    const config = loadNamedActions(v.actions);
    const result = { actions: config.version, seeds: [...PAY_PREVENTION_SELECTION_SEEDS], disclosures: [...PREVENTION_DISCLOSURES], limitations: [...PREVENTION_CONFIG.limitations], postures: {} };
    for (const posture of posturesOf(v.posture)) result.postures[posture] = await runPosture({ seeds: PAY_PREVENTION_SELECTION_SEEDS, posture, config });
    out(JSON.stringify(result, null, 2));
    return 0;
  } catch (e) {
    err(e.message);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().then((code) => process.exit(code));
