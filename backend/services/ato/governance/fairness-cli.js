// backend/services/ato/governance/fairness-cli.js
/** Composition root of `npm run safety:fairness`: registers the ATO governance extension (so --scope ato exists) and runs the
 *  trust-safety fairness CLI. trust-safety itself never names services/ato. */
import path from 'path';
import { fileURLToPath } from 'url';
import { registerGovernanceExtension } from '../../trust-safety/governance/extensions.js';
import { runFairnessCli } from '../../trust-safety/governance/fairness-runner.js';
import { atoGovernanceExtension } from './extension.js';

export async function main(argv = process.argv, deps = {}) {
  registerGovernanceExtension(atoGovernanceExtension);
  return runFairnessCli({ argv, ...deps });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then((code) => process.exit(code)).catch((err) => { console.error(`safety:fairness: ${err.message}`); process.exit(1); });
}
