// backend/evaluation/payments/benchmark-cli.js
// npm run payments:benchmark -- [--configs a,b] [--seeds a,b] [--max-usd N] [--write] [--no-write] [--triton-parity]
// Free by default (rules, rules_no_campaign, rules_model; staging ONNX in process, memory counters + graph). rules_agent / all
// are PAID (controller only): --max-usd <= 1.00 per run, every provider attempt under the durable ledger (P4 total <= $2.00).
// The benchmark seeds 1801-1806 run only with --write (once per configuration; the report is written inside the library call
// before anything is printed). --no-write is an explicit no-op (A9). Unknown flags are rejected. Exit 0 ok, 1 error (code).
import path from 'path';
import { fileURLToPath } from 'url';
import { runBenchmark, FREE_CONFIGS, CONFIGS, PAID_CONFIGS } from './benchmark.js';
import { PAID_LEDGER_PATH, RUN_CAP_USD } from './paid-ledger.js';

export const USAGE = [
  'Usage: npm run payments:benchmark -- [--configs a,b] [--seeds a,b] [--max-usd N] [--write] [--no-write] [--triton-parity]',
  `  --configs a,b      configurations (default ${FREE_CONFIGS.join(',')}; all: ${CONFIGS.join(', ')}; PAID: ${PAID_CONFIGS.join(', ')})`,
  '  --seeds a,b        seeds (default 1801-1806, which need --write; spent, training and intelligence held-out seeds are refused;',
  '                     smoke seed 9801 runs free without --write)',
  `  --max-usd N        paid configurations only (controller): hard cap per configuration run, <= ${RUN_CAP_USD.toFixed(2)}; every provider`,
  `                     attempt is reserved in the durable ledger ${path.basename(PAID_LEDGER_PATH)} (P4 total <= $2.00)`,
  '  --write            controller only, ONCE per configuration: seeds 1801-1806, write-once reports (pay-benchmark-<config>-1801-1806.json)',
  '  --no-write         explicit no-op (the default prints only)',
  '  --triton-parity    controller only: score the first seed\'s vectors through Triton (TRITON_URL) too; fails above |dp| 1e-5',
  'Never reads or writes a live table, Redis, Neo4j or Kafka. A cap refusal stops the run (usd_cap_reached): no report.'
].join('\n');

const badFlag = (m) => Object.assign(new Error(m), { code: 'bad_flag' });
const FLAGS = Object.freeze({ '--configs': 'value', '--seeds': 'value', '--max-usd': 'value', '--write': 'bool', '--no-write': 'bool', '--triton-parity': 'bool' });

export function parseArgs(argv) {
  const out = { configs: null, seeds: null, maxUsd: 0, write: false, noWrite: false, tritonParity: false };
  for (let i = 0; i < argv.length; i++) {
    const f = argv[i];
    if (!Object.hasOwn(FLAGS, f)) throw badFlag(`unknown flag ${f}`);
    if (FLAGS[f] === 'bool') {
      if (f === '--write') out.write = true; else if (f === '--no-write') out.noWrite = true; else out.tritonParity = true;
      continue;
    }
    const v = argv[++i];
    if (v === undefined || v.startsWith('--')) throw badFlag(`${f} needs a value`);
    if (f === '--configs') {
      const list = v.split(',').map(x => x.trim()).filter(Boolean);
      if (!list.length || list.some(c => !CONFIGS.includes(c))) throw badFlag(`--configs takes a comma-separated list of ${CONFIGS.join(', ')}`);
      out.configs = list;
    } else if (f === '--seeds') {
      const list = v.split(',').map(x => x.trim());
      if (!list.length || !list.every(x => /^\d{1,4}$/.test(x))) throw badFlag('--seeds takes a comma-separated list of integers');
      out.seeds = list.map(Number);
    } else {
      const n = Number(v);
      if (!/^\d+(\.\d+)?$/.test(v) || !Number.isFinite(n)) throw badFlag('--max-usd takes a non-negative number');
      out.maxUsd = n;
    }
  }
  if (out.write && out.noWrite) throw badFlag('--write and --no-write contradict each other');
  return out;
}

const pct = (r) => (r === null || r === undefined ? '-' : `${(r * 100).toFixed(1)}%`);

/** One summary line per configuration (the six metrics), then the per-pattern detection. */
export function summaryLines(report) {
  const m = report.metrics;
  const labels = Object.values(m.detectionByPattern).reduce((n, x) => n + x.labels, 0);
  const detected = Object.values(m.detectionByPattern).reduce((n, x) => n + x.detected, 0);
  const lines = [
    `${report.config}: labels detected ${detected}/${labels}; fraud blocked $${m.fraudBlockedUsd.total} (observed $${m.fraudBlockedUsd.observed}, simulated $${m.fraudBlockedUsd.simulated}); 3DS/1k legit ${m.threeDsPer1000Legit.all ?? '-'} (net-new ${m.threeDsPer1000Legit.netNew ?? '-'}); false declines ${m.falseDeclines.count} (${m.falseDeclines.per1000 ?? '-'}/1k, $${m.falseDeclines.usd}); chargeback rate ${pct(m.chargebackRate.rate)} (${m.chargebackRate.chargebacks}/${m.chargebackRate.authorizedApproved}; natural ${pct(m.chargebackRate.rateNatural)}); dispute win rate ${pct(m.disputeWinRate.rate)} (${m.disputeWinRate.won}/${m.disputeWinRate.decided}, simulated issuer)`,
    `  detection: ${Object.entries(m.detectionByPattern).map(([p, x]) => `${p} ${x.detected}/${x.labels}`).join(', ')}`,
    `  model (${m.model.mode}): raised ${m.model.raisedCheckouts}, would raise ${m.model.wouldRaiseCheckouts}, vector mismatches ${m.model.vectorMismatches}; campaigns: ${m.campaigns.enabled ? `detected ${m.campaigns.detected} (attack ${m.campaigns.attack}, false ${m.campaigns.falseCampaigns}, mixed ${m.campaigns.mixed}), boosted ${m.campaigns.boostedCheckouts}` : 'off'}`
  ];
  if (m.reviewer) lines.push(`  reviewer: done ${m.reviewer.done}, raised ${m.reviewer.raised}, skipped ${JSON.stringify(m.reviewer.skippedBy)}, cap refusals ${m.reviewer.capRefused}`);
  if (report.paid) lines.push(`  paid: spent $${report.paid.spentUsd} of $${report.paid.maxUsd} (ledger P4 total $${report.paid.ledgerTotalUsd})`);
  return lines;
}

export async function main(argv = process.argv.slice(2), { log = console.log, run = runBenchmark } = {}) {
  if (argv.includes('--help') || argv.includes('-h')) { log(USAGE); return 0; }
  const a = parseArgs(argv);
  // Every held-out guard runs inside runBenchmark before any work; a writing run's reports are on disk when it returns.
  const r = await run({ ...(a.seeds ? { seeds: a.seeds } : {}), ...(a.configs ? { configs: a.configs } : {}), maxUsd: a.maxUsd, write: a.write, tritonParity: a.tritonParity, log });
  for (const report of Object.values(r.reports)) for (const line of summaryLines(report)) log(line);
  for (const [config, file] of Object.entries(r.written || {})) log(`[benchmark] ${config}: wrote ${path.relative(process.cwd(), file)}`);
  if (!a.write) log('[benchmark] not stored (the benchmark seeds run only with --write)');
  return 0;
}

/** An unfinished run must never look like a success: 'beforeExit' fires only when the event loop drains, which a finished
 *  command never reaches (it calls process.exit). */
export function failOnEarlyExit() {
  process.once('beforeExit', () => { console.error('payments:benchmark: exited_early: the process ran out of work before the run finished; nothing is complete'); process.exit(1); });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  failOnEarlyExit();
  // The paid path needs the provider configuration from .env; loaded only when run as a command (never by tests).
  import('dotenv/config')
    .then(() => main())
    .then((c) => process.exit(c))
    .catch((e) => { console.error(`payments:benchmark: ${e.code || 'error'}: ${e.message}`); process.exit(1); });
}
