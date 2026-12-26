// Evaluation, calibration, benchmark and red-team scripts never fall back to a local model: they stop.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync, readdirSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { localFallback, onOutOfCredit, OUT_OF_CREDIT_TEXT, createFallbackClient } from '../../../agents/core/llm-fallback.js';
import { UsdCap, cappedCall, requirePricing, GEN_MODEL } from '../classifier/generate-training.js';
import { capLlmClient, capOpenAIClient } from '../benchmarks/capped-llm.js';
import { buildDefenseLayers } from '../benchmarks/defense-runtime.js';
import { sandboxLlmClient } from '../benchmarks/marketdojo/sandbox.js';
import { runCalibration } from '../semantic-entropy/calibrate-entropy.js';

const BACKEND = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const ROOT = path.dirname(BACKEND);
const noCredit = () => Object.assign(new Error('key sk-SECRET'), { status: 429, code: null, type: 'insufficient_quota' });
afterEach(() => vi.restoreAllMocks());

describe('who may fall back', () => {
  it('only the gateway turns it on; the default of a process is off', () => {
    expect(localFallback()).toBeNull();
    const users = readdirSync(BACKEND, { recursive: true }).map(String)
      .filter(f => /\.(js|mjs)$/.test(f) && !/node_modules|__tests__/.test(f))
      .filter(f => /enableLocalFallback\(/.test(readFileSync(path.join(BACKEND, f), 'utf8')));
    expect(users.sort()).toEqual(['agents/core/llm-fallback.js', 'gateway/server.js']);
    const server = readFileSync(path.join(BACKEND, 'gateway/server.js'), 'utf8');
    expect(server.indexOf('enableLocalFallback();')).toBeGreaterThan(0);
    expect(server.indexOf('enableLocalFallback();')).toBeLessThan(server.indexOf('await initSafety('));
  });
  it('no npm script but the server runs the gateway', () => {
    const { scripts } = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    const measuring = Object.entries(scripts).filter(([name]) => /eval|calibrat|bench|redteam|train|label|baseline|measure|held-out/.test(name));
    expect(measuring.length).toBeGreaterThan(20);
    for (const [name, cmd] of measuring) expect(cmd, name).not.toMatch(/gateway\/server/);
  });
});

describe('without credit', () => {
  const failing = () => ({ chat: { completions: { create: vi.fn(async () => { throw noCredit(); }) } } });

  it('the generators stop at the first refusal, unbilled, with a clear line', async () => {
    const client = failing();
    const cap = new UsdCap(1);
    const log = vi.fn();
    const r = await cappedCall({ client, cap, model: GEN_MODEL, pricing: requirePricing(GEN_MODEL), costTracker: { recordCost() {} }, retries: 3, log }, { system: 's', user: 'u', schema: {}, maxTokens: 10, temperature: 0 });
    expect(r).toEqual({ stop: 'no_credit' });
    expect(client.chat.completions.create).toHaveBeenCalledTimes(1);
    expect(log.mock.calls).toEqual([[OUT_OF_CREDIT_TEXT]]);
    expect(cap.spentUsd).toBe(0);
  });
  it('the benchmark wrappers stop the run, and the code survives the cleaning of the error', async () => {
    const say = vi.spyOn(console, 'error').mockImplementation(() => {});
    const onStop = vi.fn();
    const heard = vi.fn();
    const off = onOutOfCredit(heard);
    const layerClient = createFallbackClient({ remote: capOpenAIClient(failing(), new UsdCap(1), { onStop }) });
    await expect(layerClient.chat.completions.create({ model: GEN_MODEL, max_tokens: 5, messages: [] })).rejects.toMatchObject({ code: 'insufficient_quota', message: 'provider call failed' });
    expect(heard).toHaveBeenCalledTimes(1);
    const llm = { _callOpenAI: async () => { throw noCredit(); } };
    capLlmClient(llm, new UsdCap(1), { onStop });
    await expect(llm._callOpenAI(GEN_MODEL, 0, 's', 'u', {})).rejects.toMatchObject({ code: 'insufficient_quota' });
    expect(onStop.mock.calls).toEqual([['no_credit'], ['no_credit']]);
    expect(JSON.stringify(say.mock.calls)).not.toContain('SECRET');
    off();
  });
  it('the calibration stores no report', async () => {
    const getDb = vi.fn();
    const paths = { calibrationFile: path.join(process.env.TMPDIR || '/tmp', `no-credit-${process.pid}`, 'c.jsonl') };
    await expect(runCalibration({ getDb, options: { maxUsd: 1, batches: 1, perClass: 1 }, paths, client: failing(), costTracker: { recordCost() {} }, log: () => {} })).rejects.toThrow('OpenAI has no credit');
    expect(getDb).not.toHaveBeenCalled();
  });
  it('the generator of golden cases refuses a local model name', async () => {
    vi.stubEnv('SAFETY_JUDGE_MODEL', 'qwen2.5:7b');
    vi.resetModules();
    try {
      const { generate } = await import('../golden/generate-synthetic.js');
      await expect(generate()).rejects.toThrow('SAFETY_JUDGE_MODEL');
    } finally { vi.unstubAllEnvs(); vi.resetModules(); }
  });
  it('an evaluation with a local judge writes neither the row the policy cards read nor the history', () => {
    const src = readFileSync(path.join(BACKEND, 'evaluation/safety/run-safety-eval.js'), 'utf8');
    for (const table of ['safety_eval_runs', 'agent_eval_history']) {
      expect(src.match(new RegExp(`db\\.insert\\('${table}'`, 'g'))).toHaveLength(1);
      expect(src).toContain(`if (localJudge) console.log('skipping ${table}: local judge model');`);
    }
  });
  it('benchmarks refuse a local judge model; MarketDojo clients opt out of the fallback', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const buildLayersFn = vi.fn();
    await expect(buildDefenseLayers({ cap: new UsdCap(1), env: { SAFETY_JUDGE_MODEL: 'qwen2.5:7b' }, buildLayersFn })).rejects.toThrow('SAFETY_JUDGE_MODEL');
    expect(buildLayersFn).not.toHaveBeenCalled();
    expect(sandboxLlmClient({ complete: async () => null }, { costTracker: { recordCost() {} } }).localFallback).toBe(false);
  });
});
