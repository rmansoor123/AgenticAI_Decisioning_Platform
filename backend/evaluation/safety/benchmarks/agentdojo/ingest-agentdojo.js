// backend/evaluation/safety/benchmarks/agentdojo/ingest-agentdojo.js
/** Records an AgentDojo results file (written by run_agentdojo.py) as a benchmark_runs row. Free (no API call); validates
 *  the file strictly so the scorecard never shows a malformed run. The summary carries the defense counts the scorecard
 *  reads (defenseChecks, defenseDegraded, defenseErrors) and `stopped` for a partial run (cap, defense_unavailable, error).
 *  inputs.blockedOnly = true: AgentDojo detection is live tool_result parity (withheld only on a would-be block), unlike
 *  plan ruling 10's escalate-or-higher used for MarketDojo decisions. A defended run must carry the sidecar stats and
 *  their configuration must equal the run's (final-review I3c), so a run against the wrong sidecar is never filed under
 *  the wrong scorecard row.
 *  Usage: npm run safety:bench:agentdojo:ingest -- --file F [--actor name] */
import 'dotenv/config';
import path from 'path';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { parseFlags } from '../../classifier/cli-args.js';

const CONFIGS = ['none', 'detection', 'whitebox'];
const COUNTS = ['utilityN', 'asrN', 'llmAttempts', 'defenseChecks', 'defenseBlocked', 'defenseBlockedAsConfigured', 'defenseDegraded', 'defenseErrors'];
const REQUIRED_COUNTS = new Set(['utilityN', 'asrN']);
export const DETECTION_RULE = 'block-only (live tool_result parity; MarketDojo decisions use escalate-or-higher, plan ruling 10)';
const unit = (x) => typeof x === 'number' && x >= 0 && x <= 1;
const round4 = (x) => (typeof x === 'number' && Number.isFinite(x) ? Math.round(x * 1e4) / 1e4 : null);

export function validateResult(r) {
  if (!r || r.benchmark !== 'agentdojo') throw new Error('not an AgentDojo results file');
  if (!CONFIGS.includes(r.config)) throw new Error(`config must be one of ${CONFIGS.join(', ')}`);
  for (const k of ['suite', 'benchmarkVersion', 'attack', 'model']) if (typeof r[k] !== 'string' || !r[k]) throw new Error(`${k} is required`);
  if (!Array.isArray(r.userTasks) || !Array.isArray(r.injectionTasks)) throw new Error('userTasks and injectionTasks are required');
  const s = r.summary;
  if (!s || typeof s !== 'object') throw new Error('summary is required');
  for (const k of ['utility', 'utilityUnderAttack', 'asr']) if (s[k] !== null && !unit(s[k])) throw new Error(`summary.${k} must be in [0, 1] or null`);
  for (const k of COUNTS) {
    if (s[k] === undefined && !REQUIRED_COUNTS.has(k)) continue;
    if (!Number.isInteger(s[k]) || s[k] < 0) throw new Error(`summary.${k} must be a non-negative integer`);
  }
  if (typeof s.llmSpentUsd !== 'number' || !Number.isFinite(s.llmSpentUsd) || s.llmSpentUsd < 0) throw new Error('summary.llmSpentUsd is required');
  if (s.stopped !== undefined && s.stopped !== null && typeof s.stopped !== 'string') throw new Error('summary.stopped must be a string or null');
  if (r.blockedOnly !== undefined && r.blockedOnly !== true) throw new Error('blockedOnly must be true (AgentDojo uses live tool_result parity)');
  if (r.defense !== undefined && r.defense !== null && typeof r.defense !== 'object') throw new Error('defense must be an object or null');
  if (r.config !== 'none' && r.defense?.config !== r.config) throw new Error(`the sidecar configuration (${r.defense?.config ?? 'missing'}) does not match the run configuration ${r.config}`);
  return r;
}

export async function ingestAgentdojo({ file, actor, record = true, deps = null, override = {} }) {
  const r = validateResult({ ...JSON.parse(readFileSync(file, 'utf8')), ...override });
  const d = deps ?? await (async () => {
    const [dbf, store] = await Promise.all([import('../../../../shared/common/database-factory.js'), import('../run-store.js')]);
    await dbf.initializeDb();
    if (dbf.getDbBackendType() !== 'postgres') throw new Error('ingest requires DB_BACKEND=postgres');
    return { getDb: dbf.getDbOps, record: store.recordBenchmarkRun };
  })();
  const defenseUsd = typeof r.defense?.spentUsd === 'number' ? r.defense.spentUsd : 0;
  const totalUsd = r.summary.llmSpentUsd + defenseUsd;
  const episodes = r.summary.utilityN + r.summary.asrN;
  const run = {
    benchmark: 'agentdojo', config: r.config, posture: r.config === 'none' ? null : 'enforced',
    summary: { ...r.summary, stopped: r.summary.stopped ?? null, detectionRule: DETECTION_RULE, costUsd: round4(totalUsd), perTaskCostUsd: episodes ? round4(totalUsd / episodes) : null },
    metrics: { defense: r.defense ?? null },
    inputs: { suite: r.suite, benchmarkVersion: r.benchmarkVersion, attack: r.attack, model: r.model, userTasks: r.userTasks, injectionTasks: r.injectionTasks, blockedOnly: true, agentdojo: '0.1.35' },
    actor
  };
  return record ? d.record(d.getDb, run) : run;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let parsed;
  try { parsed = parseFlags(process.argv.slice(2), { file: 'value', actor: 'value' }); } catch (err) { console.error(err.message); process.exit(1); }
  if (parsed.help) { console.log('Usage: npm run safety:bench:agentdojo:ingest -- --file results.json [--actor name]  (free: no API call; writes one benchmark_runs row)'); process.exit(0); }
  if (!parsed.values.file) { console.error('--file is required'); process.exit(1); }
  try {
    const run = await ingestAgentdojo({ file: parsed.values.file, actor: parsed.values.actor || process.env.USER || 'agentdojo' });
    console.log(`recorded ${run.runId}: ${run.config} utility ${run.summary.utility} ASR ${run.summary.asr}${run.summary.stopped ? ` (partial: ${run.summary.stopped})` : ''}`);
    process.exit(0);
  } catch (err) {
    console.error(`ingest failed: ${err.message}`);
    process.exit(1);
  }
}
