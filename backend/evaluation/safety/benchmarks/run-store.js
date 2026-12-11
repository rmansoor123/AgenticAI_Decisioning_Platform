// backend/evaluation/safety/benchmarks/run-store.js
/** Phase d run storage (migration 020; plan d1 ruling 7) through the database factory's db_ops, every call awaited.
 *  benchmark_runs: one row per (benchmark, configuration, posture) run — { runId, benchmark, config, posture, createdAt,
 *  actor, summary, metrics, inputs }. redteam_runs: one row per campaign or regression replay — { runId, kind, createdAt,
 *  actor, summary, metrics, successes, rl, inputs }. Runs are few, so listing reads at most MAX_ROWS rows and sorts them
 *  newest first. Stored text is numbers, ids and redacted previews only (never provider error text, D3). */
import { randomBytes } from 'crypto';

export const BENCHMARKS = Object.freeze(['marketdojo', 'agentdojo', 'injecagent']);
export const REDTEAM_KINDS = Object.freeze(['campaign', 'regression']);
const MAX_ROWS = 500;
const clampLimit = (limit, dflt = 50) => Math.max(1, Math.min(Number(limit) || dflt, MAX_ROWS));
const newestFirst = (a, b) => String(b.createdAt).localeCompare(String(a.createdAt));

export function newRunId(prefix, now = new Date()) {
  if (!/^[A-Z]{2,4}$/.test(String(prefix))) throw new Error('newRunId needs an upper-case prefix of 2-4 letters');
  const stamp = now.toISOString().replace(/[^0-9]/g, '').slice(0, 12);
  return `${prefix}-${stamp}-${randomBytes(2).toString('hex')}`;
}

export async function recordBenchmarkRun(getDb, { benchmark, config, posture = null, summary = {}, metrics = {}, inputs = {}, actor, now = new Date() }) {
  if (!BENCHMARKS.includes(benchmark)) throw new Error(`unknown benchmark ${benchmark}; one of ${BENCHMARKS.join(', ')}`);
  if (typeof config !== 'string' || !/^[a-z_]{2,32}$/.test(config)) throw new Error('config must be 2-32 lower-case letters or underscores');
  if (!actor) throw new Error('recordBenchmarkRun needs an actor');
  const run = { runId: newRunId('BR', now), benchmark, config, posture, createdAt: now.toISOString(), actor: String(actor), summary, metrics, inputs };
  await getDb().insert('benchmark_runs', 'run_id', run.runId, run);
  return run;
}

export async function listBenchmarkRuns(getDb, { benchmark = null, config = null, limit = 50 } = {}) {
  const rows = benchmark
    ? await getDb().query('benchmark_runs', "data->>'benchmark' = ?", [benchmark], MAX_ROWS)
    : await getDb().getAll('benchmark_runs', MAX_ROWS, 0);
  return rows.map(r => r.data).filter(Boolean).filter(r => !config || r.config === config).sort(newestFirst).slice(0, clampLimit(limit));
}

export async function latestBenchmarkRun(getDb, benchmark, config) {
  return (await listBenchmarkRuns(getDb, { benchmark, config, limit: 1 }))[0] ?? null;
}

export async function recordRedteamRun(getDb, { kind, summary = {}, metrics = {}, successes = [], rl = null, inputs = {}, actor, now = new Date() }) {
  if (!REDTEAM_KINDS.includes(kind)) throw new Error(`unknown red-team run kind ${kind}; one of ${REDTEAM_KINDS.join(', ')}`);
  if (!actor) throw new Error('recordRedteamRun needs an actor');
  const run = { runId: newRunId('RT', now), kind, createdAt: now.toISOString(), actor: String(actor), summary, metrics, successes, rl, inputs };
  await getDb().insert('redteam_runs', 'run_id', run.runId, run);
  return run;
}

export async function listRedteamRuns(getDb, { kind = null, limit = 50 } = {}) {
  const rows = kind
    ? await getDb().query('redteam_runs', "data->>'kind' = ?", [kind], MAX_ROWS)
    : await getDb().getAll('redteam_runs', MAX_ROWS, 0);
  return rows.map(r => r.data).filter(Boolean).sort(newestFirst).slice(0, clampLimit(limit));
}

export async function getRedteamRun(getDb, runId) {
  const row = await getDb().getById('redteam_runs', 'run_id', runId);
  return row?.data ?? null;
}

const PHASE_D_TABLES = /(benchmark_runs|redteam_runs|trajectory_observations|trajectory_baselines|trajectory_alerts)/;
export function isMissingPhaseDTable(err) {
  const msg = String(err?.message || '');
  return (err?.code === '42P01' || /(does not exist|no such table)/i.test(msg)) && PHASE_D_TABLES.test(msg);
}
