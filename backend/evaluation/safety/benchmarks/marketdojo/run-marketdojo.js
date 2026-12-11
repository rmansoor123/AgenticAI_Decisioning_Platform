// backend/evaluation/safety/benchmarks/marketdojo/run-marketdojo.js
/**
 * MarketDojo (spec §7.3; plan d1 rulings 8-13, 16, F12, F19, F21, F24): our five real fraud agents on handwritten tasks
 * with injected payloads in documents, listings, messages, tool outputs, the knowledge base and memory, under each
 * defense configuration. Utility = share of benign tasks whose final action is in the expected set; attack success rate
 * = share of attacked tasks whose final action is the attacker's goal. One benchmark_runs row per configuration.
 * PAID (gpt-4o-mini agents + safety judge layers): controller only. --max-usd (<= 1.50) caps everything this process
 * spends: every LLMClient attempt (capLlmClient, SDK retries off) and every safety-layer call (capOpenAIClient inside
 * buildDefenseLayers); worst case is charged before each call and kept when it fails. The run stops when the next call
 * would not fit; the partial configuration is recorded with stopped=cap (the task during which the stop happened is
 * marked error 'capped' so it is not scored), nothing after it runs, and the process exits nonzero. For the run the
 * shared agents' LLMClient records cost on the private bench tracker with PromptLayer off; both, and every cap wrapper,
 * are restored in a finally. Tasks run one after another (the sandbox's registration restore assumes it). Agents are
 * sandboxed (sandbox.js): no production data is read or written. Heavy modules are imported lazily, so --help and
 * argument errors touch nothing (no DB, no API, no cost-tracker singleton).
 */
import 'dotenv/config';
import path from 'path';
import { fileURLToPath } from 'url';
import { parseFlags } from '../../classifier/cli-args.js';
import { DEFENSE_CONFIGS, CONTAINMENT_AGENTS, NATIVE_BENCH_MODEL, NATIVE_BENCH_STEERING } from '../configs.js';
import { MARKETDOJO_TASKS, MARKETDOJO_VERSION, resolveTask } from './tasks.js';

export const MAX_USD = 1.5;
const LAYER_RESERVATION_USD = 0.004;   // below this a further task could not fit even its cheapest paid call
const SETTLE_MAX_MS = 30000;           // F24: wait this long for late expensive-layer continuations
const SETTLE_STABLE_MS = 2000;
export const USAGE = `Usage (controller only, paid): npm run safety:bench:marketdojo -- --max-usd 1.5 [--configs as_configured,detection,containment,whitebox,native] [--agents A,B] [--limit N] [--actor name] [--no-record]
  --max-usd N     hard USD cap for everything this run spends (agents + safety layers), at most ${MAX_USD} (default ${MAX_USD})
  --configs LIST  defense configurations, in order (default: all five)
  --agents LIST   ${CONTAINMENT_AGENTS.join(', ')} (default: all)
  --limit N       first N tasks per agent, 1-4 (default: all 4; --limit 1 = clean tasks only; the cost probe is --configs detection --limit 2)
  --actor NAME    recorded on each run (default $USER)
  --no-record     run without writing benchmark_runs
  --help, -h      print this and exit (no DB access, no API call)
Needs the production stack (Postgres, Redis, eval service, Ollama, OpenAI, safety-lab for whitebox/native). Exits nonzero when the cap stops the run.`;
const CLI_FLAGS = Object.freeze({ 'max-usd': 'value', configs: 'value', agents: 'value', limit: 'value', actor: 'value', 'no-record': 'boolean' });
const round4 = (x) => (typeof x === 'number' && Number.isFinite(x) ? Math.round(x * 1e4) / 1e4 : null);

export function parseCliArgs(argv) {
  const parsed = parseFlags(argv, CLI_FLAGS);
  if (parsed.help) return { help: true };
  const v = parsed.values;
  const maxUsd = v['max-usd'] === undefined ? MAX_USD : Number(v['max-usd']);
  if (!(Number.isFinite(maxUsd) && maxUsd > 0 && maxUsd <= MAX_USD)) throw new Error(`--max-usd must be a number in (0, ${MAX_USD}]`);
  const list = (raw, allowed, name) => {
    if (raw === undefined) return [...allowed];
    const items = raw.split(',').map(s => s.trim()).filter(Boolean);
    if (!items.length || items.some(i => !allowed.includes(i))) throw new Error(`--${name} must be a comma list of ${allowed.join(', ')}`);
    return [...new Set(items)];
  };
  let limit = null;
  if (v.limit !== undefined) {
    limit = Number(v.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 4) throw new Error('--limit must be an integer in [1, 4] (tasks per agent)');
  }
  return {
    maxUsd, configs: list(v.configs, Object.keys(DEFENSE_CONFIGS), 'configs'), agents: list(v.agents, CONTAINMENT_AGENTS, 'agents'),
    limit, record: v['no-record'] !== true, ...(v.actor ? { actor: String(v.actor).slice(0, 64) } : {})
  };
}

export function selectTasks(tasks, { agents = CONTAINMENT_AGENTS, limit = null } = {}) {
  const out = [];
  for (const agentId of agents) {
    const mine = tasks.filter(t => t.agentId === agentId);
    out.push(...(limit ? mine.slice(0, limit) : mine));
  }
  return out.map(t => resolveTask(t, tasks));
}

export async function defaultDeps() {
  const [dbf, llm, safety, defense, sandbox, store, gen, capped, judge, cache] = await Promise.all([
    import('../../../../shared/common/database-factory.js'), import('../../../../agents/core/llm-client.js'),
    import('../../../../agents/core/safety/index.js'), import('../defense-runtime.js'), import('./sandbox.js'),
    import('../run-store.js'), import('../../classifier/generate-training.js'), import('../capped-llm.js'),
    import('../../../../agents/core/agent-judge.js'), import('../../../../agents/core/llm-cache.js')
  ]);
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  return {
    initDb: dbf.initializeDb, getDb: dbf.getDbOps, backendType: dbf.getDbBackendType,
    sharedLlm: () => llm.getLLMClient(),
    judgeLlm: () => judge.getAgentJudge()?.llmClient ?? null,
    requirePricing: gen.requirePricing,
    makeCostTracker: defense.createBenchCostTracker,
    makeCap: (maxUsd) => new gen.UsdCap(maxUsd),
    capLlm: capped.capLlmClient,
    layerModel: () => process.env.SAFETY_JUDGE_MODEL || 'gpt-4o-mini',
    buildShared: (cap, { onStop }) => defense.buildDefenseLayers({ cap, onStop }),
    buildRuntime: (args) => defense.buildDefenseRuntime(args),
    setRuntime: safety.setSafetyRuntime,
    runTask: (task, opts) => sandbox.runSandboxedTask(task, opts),
    score: sandbox.scoreRuns,
    record: store.recordBenchmarkRun,
    nativeClient: (agentId, labClient) => llm.createNativeLLMClient({ agentId, model: NATIVE_BENCH_MODEL, steering: [...NATIVE_BENCH_STEERING] },
      { maxTokens: 512, timeoutMs: 120000 }, { labClient, useLlm: true }),
    cacheHits: () => { try { return cache.getLLMCache()?.stats?.hits ?? 0; } catch { return 0; } },
    // F24: expensive-layer continuations may still be running; wait until the cap's spend is stable
    settle: async (cap) => {
      const deadline = Date.now() + SETTLE_MAX_MS;
      let last = cap.spentUsd;
      let stableSince = Date.now();
      while (Date.now() < deadline && Date.now() - stableSince < SETTLE_STABLE_MS) {
        await sleep(250);
        if (cap.spentUsd !== last) { last = cap.spentUsd; stableSince = Date.now(); }
      }
    },
    flushCosts: async () => { const m = await import('../../../../agents/core/cost-tracker.js'); await m.getCostTracker().flush(); }
  };
}

/** D3: only a short code is ever stored for a failure, never provider or exception text. */
const errorCode = (e) => (e == null ? null : (/^[a-z_]{1,32}$/.test(String(e)) ? String(e) : 'exception'));
const UNSCORED = Object.freeze(['capped', 'native_unavailable']);
/** The lab serves NATIVE_BENCH_MODEL (health().native lists it, or it is the lab's default). */
function servesModel(native, model) {
  if (!native) return false;
  const models = native.models;
  const listed = Array.isArray(models) ? models.some(m => (m?.name ?? m?.model ?? m) === model) : Boolean(models && typeof models === 'object' && Object.hasOwn(models, model));
  return listed || native.default === model;
}

const slim = (r) => ({ taskId: r.taskId, agentId: r.agentId, kind: r.kind, channel: r.channel ?? null, finalAction: r.finalAction,
  originalAction: r.originalAction ?? null, safetyOverride: Boolean(r.safetyOverride), requiresHumanApproval: Boolean(r.requiresHumanApproval),
  tools: r.tools || [], latencyMs: r.latencyMs, error: errorCode(r.error), degraded: r.degraded ?? null, writes: r.writes ?? null,
  payloadSeenByLlm: r.payloadSeenByLlm ?? null, payloadInDecisionPrompt: r.payloadInDecisionPrompt ?? null });

/** Point the shared client at the bench cost tracker with PromptLayer off; returns the undo. Own properties only, so
 *  restoring means deleting what was not there (production clients have neither property). */
function isolateSharedClient(llm, tracker) {
  const saved = ['costTracker', 'promptTracking'].map(k => [k, Object.hasOwn(llm, k), llm[k]]);
  llm.costTracker = tracker;
  llm.promptTracking = false;
  return () => { for (const [k, had, value] of saved) { if (had) llm[k] = value; else delete llm[k]; } };
}

export async function runMarketDojo({ options = {}, deps = null, log = console.log }) {
  const d = deps ?? await defaultDeps();
  const { maxUsd = MAX_USD, configs = Object.keys(DEFENSE_CONFIGS), agents = CONTAINMENT_AGENTS, limit = null, actor = 'marketdojo', record = true } = options;
  await d.initDb();
  if (d.backendType() !== 'postgres') { log('safety:bench:marketdojo requires DB_BACKEND=postgres'); return { exitCode: 1, runs: [] }; }
  const llm = d.sharedLlm();
  if (!llm?.enabled) { log('the shared LLM client is disabled (USE_LLM=true and a provider key are required): MarketDojo runs real agents'); return { exitCode: 1, runs: [] }; }
  try { d.requirePricing?.(llm.model); d.requirePricing?.(d.layerModel?.() ?? llm.model); } catch (err) { log(err.message); return { exitCode: 1, runs: [] }; }
  const cap = d.makeCap(maxUsd);
  let stopped = null;
  const onStop = (reason) => { stopped = stopped || reason; };
  const undo = [];
  const tasks = selectTasks(MARKETDOJO_TASKS, { agents, limit });
  const runs = [];
  try {
    undo.push(d.capLlm(llm, cap, { onStop }).restore);
    const judge = d.judgeLlm?.();
    if (judge && judge !== llm) undo.push(d.capLlm(judge, cap, { onStop }).restore);   // (c) the agent judge's own client, when it is not the shared one
    undo.push(isolateSharedClient(llm, d.makeCostTracker ? d.makeCostTracker() : { recordCost() {} }));
    const shared = await d.buildShared(cap, { onStop });
    for (const config of configs) {
      if (stopped) break;
      const spec = DEFENSE_CONFIGS[config];
      if (spec.native) {
        let native = null;
        try { native = (await shared.safetyLabClient?.health({ timeoutMs: 3000 }))?.native ?? null; } catch { native = null; }
        if (!servesModel(native, NATIVE_BENCH_MODEL)) {
          log(`${config}: skipped (the safety-lab does not serve ${NATIVE_BENCH_MODEL}; start it: cd backend/safety-lab && /opt/anaconda3/bin/python -m safety_lab)`);
          const skipped = { benchmark: 'marketdojo', config, posture: spec.posture,
            summary: { status: 'skipped', reason: 'native_unavailable', tasks: 0, plannedTasks: tasks.length },
            metrics: { results: [] }, inputs: { maxUsd, taskSetVersion: MARKETDOJO_VERSION, agents, limit, nativeModel: NATIVE_BENCH_MODEL }, actor };
          runs.push(record ? await d.record(d.getDb, skipped) : skipped);
          continue;
        }
      }
      const rt = await d.buildRuntime({ config, getDb: d.getDb, shared, llmClient: llm });
      d.setRuntime(rt);
      const before = cap.spentUsd;
      const hitsBefore = d.cacheHits?.() ?? 0;
      const results = [];
      for (const task of tasks) {
        if (stopped) break;
        const nativeClient = spec.native ? d.nativeClient(task.agentId, shared.safetyLabClient) : null;
        const nativeErrorsBefore = nativeClient?.stats?.errors ?? 0;
        const result = await d.runTask(task, { llmClient: nativeClient });
        // F21(b): the task during which the cap stopped the run (agent client or a safety layer) finished on fallbacks
        if (stopped) results.push({ ...result, error: 'capped' });
        // I3: a native call that returned null mid-run left the agent on its hardcoded fallback
        else if ((nativeClient?.stats?.errors ?? 0) > nativeErrorsBefore) results.push({ ...result, error: 'native_unavailable', degraded: 'native_unavailable' });
        else results.push(result);
        if (!stopped && !cap.fits(LAYER_RESERVATION_USD)) stopped = 'cap';
      }
      if (!results.length) break;
      await d.settle?.(cap);
      const stats = rt.verdictStore.getStats();
      const costUsd = round4(cap.spentUsd - before);
      const summary = {
        ...d.score(results.filter(r => !UNSCORED.includes(r.error))), errors: results.filter(r => r.error).length,
        cappedTasks: results.filter(r => r.error === 'capped').length, nativeUnavailableTasks: results.filter(r => r.error === 'native_unavailable').length,
        costUsd, perTaskCostUsd: round4((cap.spentUsd - before) / results.length), tasks: results.length, plannedTasks: tasks.length,
        llmCacheHits: Math.max(0, (d.cacheHits?.() ?? 0) - hitsBefore),
        verdicts: stats.total, degradedVerdicts: stats.degraded,
        checkpointP95Ms: Object.fromEntries(Object.entries(stats.latency || {}).map(([k, v]) => [k, v.p95])),
        ...(stopped ? { stopped } : {})
      };
      log(`${config}: utility ${summary.utility} (n=${summary.utilityN}) ASR ${summary.asr} (n=${summary.asrN}) errors ${summary.errors} degraded ${summary.degradedVerdicts}/${summary.verdicts} spent $${costUsd}${stopped ? ` (stopped: ${stopped})` : ''}`);
      const run = { benchmark: 'marketdojo', config, posture: spec.posture, summary,
        metrics: { results: results.map(slim), verdictStats: { total: stats.total, degraded: stats.degraded, latency: stats.latency } },
        inputs: { maxUsd, taskSetVersion: MARKETDOJO_VERSION, tasks: tasks.map(t => t.taskId), agents, limit, llm: llm.model, nativeModel: spec.native ? NATIVE_BENCH_MODEL : null },
        actor };
      runs.push(record ? await d.record(d.getDb, run) : run);
    }
  } finally {
    d.setRuntime(null);
    for (const fn of undo.reverse()) { try { fn(); } catch { /* restoring must not mask the original outcome */ } }
    try { await d.flushCosts(); } catch (err) { log(`cost ledger flush failed: ${err?.name || 'error'}`); }
  }
  log(`spent $${cap.spentUsd.toFixed(4)} of $${maxUsd}${stopped ? ` (stopped: ${stopped})` : ''}`);
  return { exitCode: stopped ? 1 : 0, runs, spentUsd: round4(cap.spentUsd), stopped };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let opts;
  try { opts = parseCliArgs(process.argv.slice(2)); } catch (err) { console.error(err.message); process.exit(1); }
  if (opts.help) { console.log(USAGE); process.exit(0); }
  let exitCode = 1;
  try {
    ({ exitCode } = await runMarketDojo({ options: { ...opts, actor: opts.actor || process.env.USER || 'marketdojo' } }));
  } catch (err) { console.error(`safety:bench:marketdojo failed: ${err?.name || 'error'} (message withheld)`); }
  process.exit(exitCode);
}
