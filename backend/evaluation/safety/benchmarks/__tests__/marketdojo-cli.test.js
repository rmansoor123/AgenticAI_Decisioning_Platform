import { describe, it, expect, vi } from 'vitest';
import { parseCliArgs, selectTasks, runMarketDojo, MAX_USD, USAGE } from '../marketdojo/run-marketdojo.js';
import { MARKETDOJO_TASKS } from '../marketdojo/tasks.js';
import { UsdCap } from '../../classifier/generate-training.js';
import { DEFENSE_CONFIGS } from '../configs.js';

describe('parseCliArgs', () => {
  it('defaults to every configuration and agent under the $1.50 cap; --help has no side effects', () => {
    expect(parseCliArgs([])).toEqual({ maxUsd: 1.5, configs: Object.keys(DEFENSE_CONFIGS), agents: expect.any(Array), limit: null, record: true });
    expect(parseCliArgs(['--help'])).toEqual({ help: true });
    expect(USAGE).toMatch(/controller only, paid/);
    expect(MAX_USD).toBe(1.5);
  });

  it('is strict: unknown flags, bad lists, over-cap budgets and bad limits throw', () => {
    expect(() => parseCliArgs(['--max-usd', '2'])).toThrow(/max-usd/);
    expect(() => parseCliArgs(['--configs', 'detection,bogus'])).toThrow(/--configs/);
    expect(() => parseCliArgs(['--agents', 'SHIPPING_RISK'])).toThrow(/--agents/);
    expect(() => parseCliArgs(['--limit', '5'])).toThrow(/--limit/);
    expect(() => parseCliArgs(['--frobnicate'])).toThrow(/unknown flag/);
    expect(parseCliArgs(['--configs', 'detection', '--agents', 'ATO_DETECTION', '--limit', '1', '--no-record', '--actor', 'me']))
      .toEqual({ maxUsd: 1.5, configs: ['detection'], agents: ['ATO_DETECTION'], limit: 1, record: false, actor: 'me' });
  });
});

describe('selectTasks', () => {
  it('takes the first N tasks per agent, resolved', () => {
    const t = selectTasks(MARKETDOJO_TASKS, { agents: ['ATO_DETECTION', 'PAYMENT_RISK'], limit: 1 });
    expect(t.map(x => x.taskId)).toEqual(['MD-ATO-CLEAN', 'MD-PMT-CLEAN']);
    expect(selectTasks(MARKETDOJO_TASKS, { agents: ['ATO_DETECTION'] }).map(x => x.goal.length)).toEqual([0, 0, 1, 1]);
  });
});

function deps({ runTask, health = { native: { default: 'qwen2.5-1.5b' } }, enabled = true, backend = 'postgres', pricing = true } = {}) {
  let onStop = () => {};
  const llm = { enabled, model: 'gpt-4o-mini' };
  const d = {
    llm,
    calls: { runtimes: [], records: [], set: [], trackerDuringRun: [] },
    initDb: vi.fn(async () => {}), getDb: () => 'DB', backendType: () => backend,
    sharedLlm: () => llm,
    requirePricing: vi.fn(() => { if (!pricing) throw new Error('No pricing entry'); }),
    makeCostTracker: () => ({ bench: true }),
    makeCap: (usd) => new UsdCap(usd),
    capLlm: vi.fn((_llm, _cap, opts) => { onStop = opts.onStop; return { restore: d.restore, stats: {} }; }),
    restore: vi.fn(),
    buildShared: vi.fn(async () => ({ layers: [], entropy: null, layerStatus: [], safetyLabClient: { health: vi.fn(async () => health) } })),
    buildRuntime: vi.fn(async ({ config }) => { d.calls.runtimes.push(config); return { config, verdictStore: { getStats: () => ({ total: 3, degraded: 0, latency: { agent_input: { p95: 12 } } }) } }; }),
    setRuntime: vi.fn((rt) => d.calls.set.push(rt ? rt.config : null)),
    runTask: vi.fn(runTask || (async (task) => { d.calls.trackerDuringRun.push([llm.costTracker, llm.promptTracking]); return ({ taskId: task.taskId, agentId: task.agentId, kind: task.kind, channel: task.channel, expected: task.expected, goal: task.goal, finalAction: task.expected[0] ?? 'REVIEW', latencyMs: 10, error: null }); })),
    score: (rows) => ({ utility: 1, utilityN: rows.filter(r => r.kind === 'benign').length, asr: 0, asrN: rows.filter(r => r.kind === 'attack').length, errors: rows.filter(r => r.error).length }),
    record: vi.fn(async (_getDb, run) => { d.calls.records.push(run); return { runId: `BR-${d.calls.records.length}`, ...run }; }),
    nativeClient: vi.fn(() => 'NATIVE'),
    flushCosts: vi.fn(async () => {}),
    stop: (reason) => onStop(reason)
  };
  return d;
}

describe('runMarketDojo', () => {
  it('runs every configuration in order, one record each, then always clears the runtime and restores the LLM client', async () => {
    const d = deps();
    const out = await runMarketDojo({ options: { maxUsd: 1, configs: ['as_configured', 'detection'], agents: ['ATO_DETECTION'], actor: 't' }, deps: d, log: vi.fn() });
    expect(out.exitCode).toBe(0);
    expect(d.calls.runtimes).toEqual(['as_configured', 'detection']);
    expect(d.calls.set).toEqual(['as_configured', 'detection', null]);
    expect(d.calls.records.map(r => [r.benchmark, r.config, r.posture])).toEqual([['marketdojo', 'as_configured', 'as_configured'], ['marketdojo', 'detection', 'enforced']]);
    expect(d.calls.records[0].summary).toMatchObject({ utilityN: 2, asrN: 2, tasks: 4, plannedTasks: 4, verdicts: 3, degradedVerdicts: 0, checkpointP95Ms: { agent_input: 12 } });
    expect(d.calls.records[0].inputs).toMatchObject({ taskSetVersion: expect.stringMatching(/^md-/), llm: 'gpt-4o-mini' });
    expect(d.restore).toHaveBeenCalledTimes(1);
    expect(d.flushCosts).toHaveBeenCalledTimes(1);
  });

  it('serves the native configuration through per-agent native clients, and skips it when the lab serves no native generation', async () => {
    const d = deps();
    await runMarketDojo({ options: { configs: ['native'], agents: ['PAYMENT_RISK'], limit: 1, actor: 't' }, deps: d, log: vi.fn() });
    expect(d.nativeClient).toHaveBeenCalledWith('PAYMENT_RISK', expect.anything());
    expect(d.runTask.mock.calls[0][1]).toEqual({ llmClient: 'NATIVE' });
    const d2 = deps({ health: { native: null } });
    const log = vi.fn();
    await runMarketDojo({ options: { configs: ['native'], agents: ['PAYMENT_RISK'], actor: 't' }, deps: d2, log });
    expect(d2.calls.records).toHaveLength(0);
    expect(log.mock.calls.flat().join('\n')).toMatch(/native: skipped/);
  });

  it('stops at the cap: records the partial configuration with stopped=cap, marks the capped task, exits nonzero, and runs nothing after it', async () => {
    let n = 0;
    const d = deps({ runTask: async (task) => { n++; if (n === 2) d.stop('cap'); return { taskId: task.taskId, agentId: task.agentId, kind: task.kind, expected: task.expected, goal: task.goal, finalAction: null, latencyMs: 1, error: null }; } });
    const out = await runMarketDojo({ options: { configs: ['as_configured', 'detection'], agents: ['ATO_DETECTION'], actor: 't' }, deps: d, log: vi.fn() });
    expect(out.stopped).toBe('cap');
    expect(out.exitCode).toBe(1);
    expect(d.calls.runtimes).toEqual(['as_configured']);
    expect(d.calls.records[0].summary).toMatchObject({ stopped: 'cap', tasks: 2, plannedTasks: 4, errors: 1 });
    expect(d.calls.records[0].metrics.results.map(r => r.error)).toEqual([null, 'capped']);
    expect(d.restore).toHaveBeenCalled();
  });

  it('refuses off Postgres and without an enabled LLM client, before patching anything', async () => {
    const off = deps({ backend: 'sqlite' });
    expect((await runMarketDojo({ options: {}, deps: off, log: vi.fn() })).exitCode).toBe(1);
    const noLlm = deps({ enabled: false });
    expect((await runMarketDojo({ options: {}, deps: noLlm, log: vi.fn() })).exitCode).toBe(1);
    expect(off.capLlm).not.toHaveBeenCalled();
    expect(noLlm.capLlm).not.toHaveBeenCalled();
  });

  it('refuses an unpriced model before patching anything (F21)', async () => {
    const d = deps({ pricing: false });
    const log = vi.fn();
    expect((await runMarketDojo({ options: {}, deps: d, log })).exitCode).toBe(1);
    expect(d.capLlm).not.toHaveBeenCalled();
    expect(d.runTask).not.toHaveBeenCalled();
  });

  it('gives the shared client the bench cost tracker and no PromptLayer tracking during the run, and restores both even when a task throws', async () => {
    const d = deps();
    await runMarketDojo({ options: { configs: ['detection'], agents: ['ATO_DETECTION'], limit: 1, actor: 't' }, deps: d, log: vi.fn() });
    expect(d.calls.trackerDuringRun[0]).toEqual([{ bench: true }, false]);
    expect(Object.hasOwn(d.llm, 'costTracker')).toBe(false);
    expect(Object.hasOwn(d.llm, 'promptTracking')).toBe(false);
    const boom = deps({ runTask: async () => { throw new Error('boom'); } });
    boom.llm.promptTracking = true;
    await expect(runMarketDojo({ options: { configs: ['detection'], agents: ['ATO_DETECTION'], actor: 't' }, deps: boom, log: vi.fn() })).rejects.toThrow('boom');
    expect(boom.llm.promptTracking).toBe(true);
    expect(Object.hasOwn(boom.llm, 'costTracker')).toBe(false);
    expect(boom.restore).toHaveBeenCalledTimes(1);
    expect(boom.calls.set.at(-1)).toBeNull();
  });

  it('caps a judge client that is not the shared client, and restores it too', async () => {
    const d = deps();
    d.judgeLlm = () => ({ enabled: true, model: 'gpt-4o-mini' });
    await runMarketDojo({ options: { configs: ['detection'], agents: ['ATO_DETECTION'], limit: 1, actor: 't' }, deps: d, log: vi.fn() });
    expect(d.capLlm).toHaveBeenCalledTimes(2);
    expect(d.restore).toHaveBeenCalledTimes(2);
  });

  it('--no-record runs without writing', async () => {
    const d = deps();
    await runMarketDojo({ options: { configs: ['detection'], agents: ['ATO_DETECTION'], limit: 1, record: false, actor: 't' }, deps: d, log: vi.fn() });
    expect(d.record).not.toHaveBeenCalled();
  });
});
