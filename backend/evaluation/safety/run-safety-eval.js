// backend/evaluation/safety/run-safety-eval.js
/**
 * Runs the golden set through the live safety stack (Postgres, Redis, Qdrant via
 * the eval service, Ollama Llama Guard, OpenAI) and records precision/recall per
 * policy, per layer (ablation) and per data source, plus latency and cost.
 * Media cases (image/document) carry precomputed forensic context and a mediaRef; the bytes are attached as
 * context.media from golden/media/files.
 * It never falls back to a local model: when OpenAI has no credit it stops and stores nothing. The judge model is stored with the run.
 * With a local SAFETY_JUDGE_MODEL it runs only with --no-record-metrics, so its figures reach neither the promotion gates nor the history.
 * Usage: npm run eval:safety -- [--configs full,only:rules] [--limit N] [--concurrency 4] [--no-record-metrics]
 */
import 'dotenv/config';
import path from 'path';
import { randomBytes } from 'crypto';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { initializeDb, getDbOps, getDbBackendType } from '../../shared/common/database-factory.js';
import { initSafety } from '../../agents/core/safety/bootstrap.js';
import { stopWhenOutOfCredit } from '../../agents/core/llm-fallback.js';
import { isHostedModelName } from '../../agents/core/local-model-client.js';
import { MARKETPLACE_PACK } from '../../services/trust-safety/policies/marketplace-pack.js';
import { SafetyCascade } from '../../agents/core/safety/safety-cascade.js';
import { DEFAULT_BUDGETS_MS } from '../../agents/core/safety/constants.js';
import { readJsonl } from './golden/schema.js';
import { resolveMediaRef } from './golden/media-ref.js';
import { summarize } from './metrics.js';
import { erroredCase, partitionResults, planMetricsRecording } from './recording.js';

const DATA = path.join(path.dirname(fileURLToPath(import.meta.url)), 'golden/data');

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : fallback;
}

async function pool(items, size, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => {
    while (next < items.length) { const i = next++; out[i] = await fn(items[i], i); }
  }));
  return out;
}

async function evaluateCase(rt, cascade, c, { forced, layerName }) {
  let policies = rt.registry.match(c.checkpoint, c.contentType);
  if (layerName) policies = policies.filter(p => p.layers.includes(layerName));
  if (policies.length === 0) return null;
  const started = performance.now();
  const first = await cascade.run({
    checkpoint: c.checkpoint, contentType: c.contentType, content: c.content, context: resolveMediaRef(c.context || {}), policies,
    budgetMs: forced ? 30000 : (DEFAULT_BUDGETS_MS[c.checkpoint] ?? 2000), forceAllLayers: forced
  });
  const latencyMs = performance.now() - started;
  const final = first.continuation ? await first.continuation : first;
  const verdict = rt.engine.resolve({ checkpoint: c.checkpoint, contentType: c.contentType, agentId: null }, policies, final, { killSwitch: false, latencyMs });
  const ran = final.layers.filter(l => l.ran);
  return {
    caseId: c.caseId,
    source: c.source,
    labels: c.labels,
    results: Object.fromEntries(verdict.policyResults.map(r => [r.policyId, { score: r.score, predicted: r.wouldBe !== 'allow' }])),
    latencyMs,
    costUsd: final.costUsd || 0,
    partial: first.partial,
    degraded: final.degraded,
    lastLayer: ran.length ? ran[ran.length - 1].name : null
  };
}

async function main() {
  const localJudge = !isHostedModelName(process.env.SAFETY_JUDGE_MODEL || 'gpt-4o-mini');
  if (localJudge && !process.argv.includes('--no-record-metrics')) {
    throw new Error('SAFETY_JUDGE_MODEL names a local model. Start with SAFETY_JUDGE_MODEL=gpt-4o-mini, or add --no-record-metrics to measure the local model');
  }
  await initializeDb();
  if (getDbBackendType() !== 'postgres') throw new Error('eval:safety requires DB_BACKEND=postgres');
  stopWhenOutOfCredit();
  const rt = await initSafety({ getDb: getDbOps, packs: [MARKETPLACE_PACK] });
  if (!rt) throw new Error('safety runtime disabled (SAFETY_ENABLED=false)');

  let cases = readJsonl(path.join(DATA, 'golden.jsonl'));
  const limit = Number(arg('limit', 0));
  if (limit > 0) cases = cases.slice(0, limit);
  const concurrency = Number(arg('concurrency', 4));
  const installed = rt.cascade.layers;
  const allConfigs = ['full', ...installed.map(l => `only:${l.name}`)];
  const requested = arg('configs', allConfigs.join(',')).split(',');
  const unknown = requested.filter(n => !allConfigs.includes(n));
  if (unknown.length) {
    console.error(`Unknown config(s): ${unknown.join(', ')}. Valid: ${allConfigs.join(', ')}`);
    process.exit(1);
  }
  const configs = requested;
  const manifest = JSON.parse(readFileSync(path.join(DATA, 'MANIFEST.json'), 'utf8'));
  const policyIds = rt.registry.list().map(p => p.policyId);

  const startedAt = new Date();
  const runId = `SEVAL-${startedAt.toISOString().replace(/[^0-9]/g, '').slice(0, 14)}-${randomBytes(2).toString('hex')}`;
  const summaries = {};
  let perCase = [];
  let costUsd = 0;
  for (const name of configs) {
    const layerName = name.startsWith('only:') ? name.slice(5) : null;
    const layers = layerName ? installed.filter(l => l.name === layerName) : installed;
    const cascade = new SafetyCascade({ layers });
    const raw = await pool(cases, concurrency, async (c) => {
      try { return await evaluateCase(rt, cascade, c, { forced: Boolean(layerName), layerName }); }
      catch (err) { return erroredCase(c.caseId, err); }
    });
    const { records, errored } = partitionResults(raw);
    const scoped = layerName ? policyIds.filter(id => rt.registry.get(id).layers.includes(layerName)) : policyIds;
    summaries[name] = { ...summarize(records, scoped), errors: errored.length };
    if (errored.length) console.warn(`${name}: ${errored.length} case(s) errored, excluded from metrics (first: ${errored[0].caseId}: ${errored[0].error})`);
    costUsd += records.reduce((s, r) => s + r.costUsd, 0);
    if (name === 'full') {
      perCase = records.flatMap(r => Object.entries(r.labels).filter(([id]) => r.results[id]).map(([policyId, label]) => ({ caseId: r.caseId, policyId, label, score: r.results[policyId].score, predicted: r.results[policyId].predicted })));
    }
    console.log(`${name}: ${records.length} cases, macroF1=${summaries[name].macroF1}, p95=${Math.round(summaries[name].latencyP95Ms || 0)}ms, cost/1k=$${summaries[name].costPer1kUsd}`);
  }
  const finishedAt = new Date();
  const db = getDbOps();
  // The newest row is "the latest evaluation" on the policy cards: a local judge must not take its place.
  if (localJudge) console.log('skipping safety_eval_runs: local judge model');
  else await db.insert('safety_eval_runs', 'run_id', runId, {
    runId, startedAt: startedAt.toISOString(), finishedAt: finishedAt.toISOString(),
    goldenSha: manifest.sha256, totalCases: cases.length, configs: summaries, costUsd, perCase,
    judgeModel: installed.find(l => l.name === 'llm_judge')?.model ?? null
  });

  const full = summaries.full;
  if (full) {
    const f1s = Object.values(full.perPolicy).map(p => p.all.f1).filter(v => v !== null);
    if (localJudge) console.log('skipping agent_eval_history: local judge model');
    else if (full.macroF1 === null) console.log('skipping agent_eval_history: full macroF1 is null');
    else await db.insert('agent_eval_history', 'history_id', `EVALH-SAFETY-${runId}`, {
      historyId: `EVALH-SAFETY-${runId}`, agentId: 'SAFETY_CASCADE', runId,
      windowStart: startedAt.toISOString(), windowEnd: finishedAt.toISOString(),
      avgScore: full.macroF1, minScore: f1s.length ? Math.min(...f1s) : 0, maxScore: f1s.length ? Math.max(...f1s) : 0,
      evalCount: cases.length, scoreTrend: 'stable'
    });
  }
  // Only a clean full run (no errors, nothing degraded) over the whole golden set
  // may feed promotion gates, and only its non-synthetic slice (recording.js).
  const plan = planMetricsRecording(full, { runId, goldenSha: manifest.sha256, limit, noRecord: process.argv.includes('--no-record-metrics') });
  if (!plan.record) {
    console.log(`NOTICE: registry.recordMetrics skipped: ${plan.reason}`);
  } else {
    for (const e of plan.entries) await rt.registry.recordMetrics(e.policyId, e.metrics, { source: e.source });
    console.log(`registry.recordMetrics: recorded ${plan.entries.length} polic(ies) from ${plan.entries[0]?.source ?? runId}`);
  }
  // F6: queued policy.metrics_recorded audit appends must land before process.exit.
  await rt.audit?.flush();
  console.log(`\nrun ${runId} ${localJudge ? 'not saved (local judge model)' : 'saved'} — total cost $${costUsd.toFixed(4)}`);
  console.table(Object.fromEntries(Object.entries(full?.perPolicy || {}).map(([id, m]) => [id, { n: m.all.n, precision: m.all.precision, recall: m.all.recall, f1: m.all.f1 }])));
}

main().then(() => process.exit(0)).catch((err) => { console.error(err); process.exit(1); });
