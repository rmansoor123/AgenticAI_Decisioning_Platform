// backend/services/payments/governance/fairness-cli.js
/** Composition root of `npm run payments:fairness`: registers the payments governance extension (so --scope payments exists)
 *  and runs the trust-safety fairness CLI (`npm run payments:fairness -- --scope payments [--dry-run]`). trust-safety itself
 *  never names services/payments; ATO's CLI is not modified. */
import path from 'path';
import { fileURLToPath } from 'url';
import { registerGovernanceExtension } from '../../trust-safety/governance/extensions.js';
import { runFairnessCli } from '../../trust-safety/governance/fairness-runner.js';
import { paymentsGovernanceExtension } from './extension.js';

export async function main(argv = process.argv, deps = {}) {
  registerGovernanceExtension(paymentsGovernanceExtension);
  return runFairnessCli({ argv, ...deps });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then((code) => process.exit(code)).catch((err) => { console.error(`payments:fairness: ${err.message}`); process.exit(1); });
}
