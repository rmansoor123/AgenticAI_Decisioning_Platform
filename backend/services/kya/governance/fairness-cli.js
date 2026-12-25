// backend/services/kya/governance/fairness-cli.js
/** Composition root of `npm run kya:fairness`: registers the KYA governance extension and runs the trust-safety fairness CLI. It audits
 *  KYA only: without --scope it is kya, and any other scope is refused, so it can never store another scope's audit by accident. */
import path from 'path';
import { fileURLToPath } from 'url';
import { registerGovernanceExtension } from '../../trust-safety/governance/extensions.js';
import { runFairnessCli, usageOf } from '../../trust-safety/governance/fairness-runner.js';
import { kyaGovernanceExtension } from './extension.js';

export async function main(argv = process.argv, deps = {}) {
  registerGovernanceExtension(kyaGovernanceExtension);
  const i = argv.indexOf('--scope');
  if (i === -1) argv = [...argv, '--scope', 'kya'];
  else if (argv[i + 1] !== 'kya' && !argv.includes('--help') && !argv.includes('-h')) throw new Error('kya:fairness only audits --scope kya');
  return runFairnessCli({ argv, usage: usageOf('kya:fairness', ['kya']), ...deps });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then((code) => process.exit(code)).catch((err) => { console.error(`kya:fairness: ${err.message}`); process.exit(1); });
}
