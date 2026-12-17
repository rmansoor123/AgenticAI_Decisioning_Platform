// backend/evaluation/payments/prevention-eval-cli.js
/**
 * npm run payments:evaluate-prevention -- [--posture both|as_configured|enforced] [--actions pay-actions-v1]
 * Free and offline. Task 8: evaluates the named actions file (default: the active one) on the SELECTION seeds (the calibration
 * seeds 1101-1106) and prints metrics (counts, USD, rates) with the fixed disclosures (the 3-D Secure counterfactual is
 * label-derived; blocked figures are split observed / simulated) and the config's limitations. Writes nothing. Exit 0 ok, 1 error (including a replay whose
 * prevention skipped, failed or timed out on any checkout: prevention_incomplete).
 */
import { pathToFileURL } from 'url';
import { parseFlags } from '../safety/classifier/cli-args.js';
import { ACTIVE_ACTIONS_FILE, actionsUrl, loadActionsConfig } from '../../services/payments/actions-config.js';
import { readFileSync } from 'fs';
import { runPosture, POSTURES, PREVENTION_DISCLOSURES } from './prevention-eval.js';
import { PAY_PREVENTION_SELECTION_SEEDS } from './seeds.js';

const ACTIONS_RE = /^pay-actions-[a-z0-9-]{1,40}$/;
export function loadNamedActions(name) {
  const file = name ? `${name}.json` : ACTIVE_ACTIONS_FILE;
  if (name && !ACTIONS_RE.test(name)) throw new Error('--actions must name a file in backend/services/payments/config (e.g. pay-actions-v1)');
  return loadActionsConfig(actionsUrl(file));
}
/** The declared evaluation config (limitations are carried into every output). */
export const PREVENTION_CONFIG = JSON.parse(readFileSync(new URL('./config/pay-prevention-v1.json', import.meta.url), 'utf8'));
export const posturesOf = (v = 'both') => { if (v === 'both') return [...POSTURES]; if (!POSTURES.includes(v)) throw new Error('--posture must be both, as_configured or enforced'); return [v]; };

export async function main(argv = process.argv.slice(2), { out = console.log, err = console.error } = {}) {
  try {
    const parsed = parseFlags(argv, { posture: 'value', actions: 'value' });
    if (parsed.help) { out('Usage: npm run payments:evaluate-prevention -- [--posture both|as_configured|enforced] [--actions pay-actions-v1]'); return 0; }
    const config = loadNamedActions(parsed.values.actions);
    const result = { actions: config.version, seeds: [...PAY_PREVENTION_SELECTION_SEEDS], disclosures: [...PREVENTION_DISCLOSURES], limitations: [...PREVENTION_CONFIG.limitations], postures: {} };
    for (const posture of posturesOf(parsed.values.posture)) result.postures[posture] = await runPosture({ seeds: PAY_PREVENTION_SELECTION_SEEDS, posture, config });
    out(JSON.stringify(result, null, 2));
    return 0;
  } catch (e) {
    err(e.message);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().then((code) => process.exit(code));
