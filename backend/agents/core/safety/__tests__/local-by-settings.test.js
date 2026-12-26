// The planned settings of the platform: a key of OpenAI is there, but LLM_PROVIDER=ollama and SAFETY_JUDGE_MODEL=qwen2.5:7b.
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { LLMClient } from '../../llm-client.js';
import { isFreeModel } from '../../cost-tracker.js';
import { enableLocalFallback, resetLocalFallback, llmHealth, localFallback, platformAnswersLocally } from '../../llm-fallback.js';
import { buildLayers } from '../bootstrap.js';
import { createModerationLayer } from '../layers/moderation-layer.js';
import { createTrajectoryJudge } from '../monitoring/trajectory-judge.js';
import { localLayers } from '../../../../../src/components/trust-safety/localModel.js';

const LOCAL = 'qwen2.5:7b';
const ENV = { OPENAI_API_KEY: 'sk-test', LLM_PROVIDER: 'ollama', LLM_MODEL: LOCAL, SAFETY_JUDGE_MODEL: LOCAL };
const policy = (id, over = {}) => ({ policyId: id, name: id, constitution: `rule ${id}`, layers: ['llm_judge'], thresholds: { flag: 0.5, escalate: 0.7, block: 0.9 }, ...over });
let text;
let asked;
let network;
let moderate;
let makeOpenAI;
let budget;
let costTracker;
let built;
beforeEach(async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  asked = [];
  text = 'local answer';
  network = vi.fn(async () => { throw new Error('no call past the line of the local model'); });
  vi.stubGlobal('fetch', network);
  enableLocalFallback({ env: ENV, log: () => {}, fetchFn: async (url, init) => {
    if (String(url).endsWith('/api/ps')) return { ok: true, status: 200, json: async () => ({ models: [{ name: LOCAL, context_length: 32768 }] }) };
    asked.push([String(url), JSON.parse(init.body).model]);
    return { ok: true, status: 200, json: async () => ({ message: { content: text }, done: true, done_reason: 'stop', prompt_eval_count: 5000, eval_count: 9 }) };
  } });
  moderate = vi.fn(async () => ({ results: [{ category_scores: { hate: 0.2 } }] }));
  const chat = vi.fn(async () => { throw new Error('OpenAI chat was asked'); });
  makeOpenAI = vi.fn(() => ({ chat: { completions: { create: chat } }, moderations: { create: moderate } }));
  makeOpenAI.chat = chat;
  budget = { canSpend: vi.fn(async () => true), record: vi.fn(async () => {}) };
  costTracker = { recordCost: vi.fn(() => ({ costUsd: 0 })) };
  built = await buildLayers({ env: ENV, vectorClient: { health: async () => ({ status: 'ok' }) }, budget, costTracker, makeOpenAI, makeOllamaChat: () => ({}), probeOllama: async () => true,
    moderationFactory: (o) => createModerationLayer({ ...o, makeOpenAI }) });
});
afterEach(() => { resetLocalFallback(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
const layer = (name) => built.layers.find(l => l.name === name);
const status = (name) => built.layerStatus.find(l => l.name === name);

describe('a key of OpenAI, provider ollama, local judge', () => {
  it.each([LOCAL, 'gpt-4o-mini'])('agents are answered locally and free, with LLM_MODEL=%s', async (model) => {
    const client = Object.assign(new LLMClient({ provider: 'ollama', model, agentId: 'A', useLlm: true }), { costTracker, promptTracking: false });
    expect(await client.complete('s', `u-${Math.random()}`)).toMatchObject({ content: 'local answer', model: LOCAL });
    expect(costTracker.recordCost.mock.calls[0][1]).toBe(LOCAL);
    expect(isFreeModel(LOCAL)).toBe(true);
    expect(client.expectedPricing()).toEqual({ input: 0, output: 0 });
    expect(platformAnswersLocally({ ...ENV, LLM_MODEL: model })).toBe(true);
    expect(asked).toEqual([[expect.stringContaining('/api/chat'), LOCAL]]);
    expect(network).not.toHaveBeenCalled();
  });
  it('the safety judge is local, free and marked; OpenAI is not asked and no budget is taken', async () => {
    text = JSON.stringify({ policies: [{ policyId: 'P', score: 0.8, rationale: 'r', evidenceSpans: [] }], evaluatorManipulation: false });
    const out = await layer('llm_judge').evaluate('hello', { policies: [policy('P')], contentType: 'text', checkpoint: 'message', context: {}, scores: {} });
    expect(out).toMatchObject({ model: LOCAL, uncalibrated: true, scores: { P: 0.8 }, costUsd: 0 });
    expect(asked).toEqual([[expect.stringContaining('/api/chat'), LOCAL]]);
    expect(costTracker.recordCost.mock.calls[0][1]).toBe(LOCAL);
    expect(budget.canSpend).not.toHaveBeenCalled();
    expect(budget.record.mock.calls.every(([usd]) => !usd)).toBe(true);
    expect(makeOpenAI.chat).not.toHaveBeenCalled();
    expect(createTrajectoryJudge({ env: ENV, budget, costTracker, makeOpenAI }).client.plan(LOCAL)).toMatchObject({ local: true, model: LOCAL });
  });
  it('moderation follows its own rule: OpenAI answers it as long as it does', async () => {
    const run = () => layer('moderation').evaluate('hello', { policies: [policy('H', { layers: ['moderation'], moderationCategories: ['hate'] })] });
    expect(await run()).toMatchObject({ scores: { H: 0.2 }, costUsd: 0 });
    expect(moderate).toHaveBeenCalledTimes(1);
    expect(status('moderation').reason).toBeNull();
  });
  it('status and health say what answers and why', () => {
    for (const name of ['llm_judge', 'grounding']) expect(status(name).reason).toBe(`local model, not calibrated (${LOCAL}, chosen in the settings)`);
    expect(localLayers(built.layerStatus)).toEqual({ answered: ['llm_judge', 'grounding'].map(name => ({ name, note: `${LOCAL}, chosen in the settings` })), missing: [] });
    const h = llmHealth(ENV);
    expect(h).toMatchObject({ provider: 'ollama', answering: { model: LOCAL, local: true }, safetyJudge: { model: LOCAL, local: true, calibrated: false } });
    expect(h.fallback).toMatchObject({ state: 'openai', reason: null, moderation: { state: 'openai' } });   // no claim that the credit is gone
  });
  it('a later refusal of the credit does not change the reason for the judge', () => {
    localFallback().state.outOfCredit(localFallback().state.begin());
    expect(status('llm_judge').reason).toContain('chosen in the settings');
    localFallback().moderation.outOfCredit(localFallback().moderation.begin());
    expect(status('moderation').reason).toMatch(/^local model, not calibrated \(llama-guard3:8b, OpenAI has no credit; .*harassment and violence are not available\)$/);
  });
});
