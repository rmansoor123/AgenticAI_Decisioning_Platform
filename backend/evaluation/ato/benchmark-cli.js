// backend/evaluation/ato/benchmark-cli.js — npm run ato:benchmark (plan ATO-4 ruling 17). Free by default (ONNX in process);
// --model triton / --triton-parity need TRITON_URL (controller); rules_agent / all are PAID and need --max-usd (<= 1.00,
// amendment D-S4; run each paid configuration separately). A cap refusal stops the run (usd_cap_reached, exit 1, no report).
import 'dotenv/config';
import path from 'path';
import { fileURLToPath } from 'url';
import { parseFlags } from '../safety/classifier/cli-args.js';
import { createInferenceClient } from '../../agents/core/account-security/inference-client.js';
import { loadModelMeta } from '../../services/ato/model/model-meta.js';
import { runBenchmark, DEFAULT_CONFIGS, BENCHMARK_REVIEW_DEFAULTS } from './benchmark.js';
import { BENCHMARK_SEEDS } from './seeds.js';

export const USAGE = `Usage: npm run ato:benchmark -- [--seeds 601,...,606] [--configs rules,rules_no_campaign,rules_model] [--model onnx|triton] [--triton-parity] [--max-usd 0] [--review-per-hour ${BENCHMARK_REVIEW_DEFAULTS.maxPerHour}] [--review-per-minute ${BENCHMARK_REVIEW_DEFAULTS.callsPerMinute}] [--python python3] [--write]
  configs: rules, rules_no_campaign, rules_model, rules_agent (PAID), all (PAID)
  Free unless a PAID configuration is named (ONNX is scored in a local Python onnxruntime process). Paid runs need --max-usd
  (<= 1.00; one hard cap for the run, an equal share per episode; controller only; run each paid configuration separately).
  A cap refusal stops the run after the current episode: exit 1, no report written.
  --review-per-hour / --review-per-minute: the benchmark reviewer's rate limits (paid configurations only).
  --write stores the report under backend/evaluation/ato/reports/benchmark/ (the ATO Benchmark page reads it).`;
const FLAGS = Object.freeze({ seeds: 'value', configs: 'value', model: 'value', 'triton-parity': 'boolean', 'max-usd': 'value', 'review-per-hour': 'value', 'review-per-minute': 'value', python: 'value', write: 'boolean' });
const intFlag = (v, name) => { if (v === undefined) return undefined; const n = Number(v); if (!Number.isInteger(n)) throw new Error(`--${name} must be an integer`); return n; };
const pct = (n, d) => (d ? `${n}/${d} (${((100 * n) / d).toFixed(1)}%)` : '0/0');

export async function runBenchmarkCli({ argv = process.argv, env = process.env, log = console.log, run = runBenchmark } = {}) {
  const parsed = parseFlags(argv.slice(2), FLAGS);
  if (parsed.help) { log(USAGE); return 0; }
  const v = parsed.values;
  const seeds = v.seeds === undefined ? [...BENCHMARK_SEEDS] : v.seeds.split(',').map(s => Number(s.trim()));
  if (seeds.some(s => !Number.isInteger(s))) throw new Error('--seeds must be integers');
  const configs = v.configs === undefined ? [...DEFAULT_CONFIGS] : v.configs.split(',').map(s => s.trim()).filter(Boolean);
  const model = v.model ?? 'onnx';
  const maxUsd = v['max-usd'] === undefined ? 0 : Number(v['max-usd']);
  if (!Number.isFinite(maxUsd) || maxUsd < 0) throw new Error('--max-usd must be a number >= 0');
  const review = Object.fromEntries([['maxPerHour', intFlag(v['review-per-hour'], 'review-per-hour')], ['callsPerMinute', intFlag(v['review-per-minute'], 'review-per-minute')]].filter(([, x]) => x !== undefined));
  let tritonClient = null;
  if (model === 'triton' || v['triton-parity']) {
    if (!env.TRITON_URL) throw new Error('TRITON_URL is not set');
    const meta = loadModelMeta();
    tritonClient = createInferenceClient({ baseUrl: env.TRITON_URL, model: meta.modelName, output: meta.output.name, positiveIndex: meta.output.positiveIndex, timeoutMs: 5000 });
  }
  const r = await run({ seeds, configs, model, tritonParity: v['triton-parity'] === true, maxUsd, review, python: v.python ?? 'python3', write: v.write === true, tritonClient, log });
  if (r.seedsOverride) log(`note: --seeds override${r.overlap.length ? `; overlaps calibration/training/boost seeds ${r.overlap.join(',')} (flagged in the report)` : ''}`);
  log(`${r.reportId} (${r.seeds.join(',')}; frozen ${r.frozen.weightsVersion}, ${r.frozen.modelVersion} ${r.frozen.modelSha256.slice(0, 12)})${r.tritonParity ? `; Triton parity max |dp| ${r.tritonParity.maxAbsDiff} over ${r.tritonParity.n}` : ''}`);
  for (const [name, c] of Object.entries(r.configs)) {
    log(`${name}: takeovers detected ${pct(c.detection.accountTakeover.detected, c.detection.accountTakeover.labels)}; stopped before cash-out ${c.cashout.stoppedBeforeCashout}/${c.cashout.withCashout}; held $${c.payoutHeldUsd} of $${c.attackPayoutUsd}; step-ups/1k benign logins ${c.friction.stepUpsPer1000BenignLogins}; benign holds ${c.friction.benignHolds} ($${c.friction.benignHeldUsd}); false lock recommendations ${c.falseLockRecommendations}; spend $${c.spendUsd}`);
    log(`  benign bank changes: ${c.friction.bankChange.benignWithAction}/${c.friction.bankChange.benignEvents} drew an action (${c.friction.bankChange.wouldBeStepUps} step-ups)`);
    for (const [t, m] of Object.entries(c.detection.byType)) {
      const co = c.cashout.byType[t];
      log(`  ${t}: detected ${m.detected}/${m.labels} (${m.rate}); stopped before cash-out ${co ? `${co.stoppedBeforeCashout}/${co.withCashout}` : '—'}; first action stages ${JSON.stringify(m.firstActionStages)}; ttd median ${m.ttdSeconds?.median ?? '—'} s`);
    }
    if (c.campaigns) log(`  campaigns: ground truth ${c.campaigns.groundTruth}, detected ${c.campaigns.detected} (attack ${c.campaigns.attackCampaigns}, false ${c.campaigns.falseCampaigns}, mixed ${c.campaigns.mixedCampaigns}; stale ${c.campaigns.staleCampaigns}; superseded apart ${c.campaigns.supersededCampaigns}), mean Jaccard ${c.campaigns.meanJaccard}, benign members ${c.campaigns.benignMembers}, ttd median ${c.campaigns.ttdMinutesMedian} min`);
    if (c.model) log(`  model: scored ${c.model.scoredEvents}, unscored ${c.model.unscoredEvents}, vector mismatches ${c.model.vectorMismatch}`);
    if (c.paid) log(`  paid: spent $${c.paid.spentUsd} of $${c.paid.allocatedUsd} allocated (run cap $${c.paid.maxUsd}); cap refusals ${c.paid.capRefused}`);
    if (c.agent) log(`  agent: reviewed ${c.agent.reviewed}; skipped ${JSON.stringify(c.agent.skippedBy)}; cap refusals ${c.agent.capRefused}`);
  }
  log(v.write ? `stored ${r.reportId}.json` : 'not stored (pass --write)');
  return Object.values(r.configs).some(c => c.agent?.capRefused > 0) ? 1 : 0;   // a cap stop left reviews on the agent's fallback
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runBenchmarkCli().then((c) => process.exit(c)).catch((e) => { console.error(`ato:benchmark: ${e.code || e.message}`); process.exit(1); });
}
