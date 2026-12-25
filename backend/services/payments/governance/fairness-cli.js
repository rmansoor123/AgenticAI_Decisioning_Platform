// backend/services/payments/governance/fairness-cli.js
/** Composition root of `npm run payments:fairness`: registers the payments governance extension (so --scope payments exists)
 *  and runs the trust-safety fairness CLI (`npm run payments:fairness -- --scope payments [--dry-run]`). trust-safety itself
 *  never names services/payments; ATO's CLI is not modified. */
import path from 'path';
import { fileURLToPath } from 'url';
import { registerGovernanceExtension } from '../../trust-safety/governance/extensions.js';
import { runFairnessCli, usageOf } from '../../trust-safety/governance/fairness-runner.js';
import { paymentsGovernanceExtension } from './extension.js';

export async function main(argv = process.argv, deps = {}) {
  registerGovernanceExtension(paymentsGovernanceExtension);
  // M2: this root only audits payments; with no --scope it defaults to payments, and another scope is refused, so it can never
  // store a marketplace (or ATO) audit by accident.
  const i = argv.indexOf('--scope');
  if (i === -1) argv = [...argv, '--scope', 'payments'];
  else if (argv[i + 1] !== 'payments' && !argv.includes('--help') && !argv.includes('-h')) throw new Error('payments:fairness only audits --scope payments');
  return runFairnessCli({ argv, usage: usageOf('payments:fairness', ['payments']), ...deps });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then((code) => process.exit(code)).catch((err) => { console.error(`payments:fairness: ${err.message}`); process.exit(1); });
}
