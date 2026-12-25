// backend/evaluation/kya/benchmark-cli.js — npm run kya:benchmark (plan K3 Task 7; free, offline)
//   -- --write [--configs rules,all]     seeds 3701-3706: one report per configuration under reports/benchmark/, each once
//   -- --seeds 1801 [--configs rules]    smoke on seeds below 1900: prints, writes nothing
// Exit code: 0 done; 1 refused, failed or incomplete: then no number is printed.
import { pathToFileURL } from 'url';
import { parseFlags } from '../safety/classifier/cli-args.js';
import { runKyaBenchmark } from './benchmark.js';
import { CONFIGURATIONS } from './benchmark-config.js';
import { linesOf } from './farm-eval-cli.js';
import { KYA_K3_BENCHMARK_SEEDS } from './seeds.js';
import { failureLine, parseSeeds } from './verification-eval-cli.js';

const USAGE = `Usage: npm run kya:benchmark -- --write | --seeds a[,b]   [--configs ${CONFIGURATIONS.join(',')}]`;

export async function main(argv = process.argv.slice(2), { out = console.log, err = console.error, benchmark = runKyaBenchmark } = {}) {
  let p;
  try { p = parseFlags(argv, { seeds: 'value', configs: 'value', write: 'boolean' }); } catch (e) { err(e.message); return 1; }
  if (p.help) { out(USAGE); return 0; }
  const { seeds, configs, write = false } = p.values;
  try {
    if ((seeds !== undefined) === write) { err(USAGE); return 1; }
    const { reports, files } = await benchmark({ configs: configs === undefined ? [...CONFIGURATIONS] : configs.split(','), seeds: write ? [...KYA_K3_BENCHMARK_SEEDS] : parseSeeds(seeds), write });
    for (const r of Object.values(reports)) linesOf(r).forEach(l => out(l));
    out(files.length ? files.map(f => `written: reports/${f}`).join('\n') : 'nothing written');
    return 0;
  } catch (e) { err(failureLine(e)); return 1; }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().then((c) => { process.exitCode = c; });
