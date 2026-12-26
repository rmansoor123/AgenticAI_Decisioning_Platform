// The safety layers on a local model: never weaker unseen, free, named, and marked as not calibrated.
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { LlmJudgeLayer } from '../layers/llm-judge-layer.js';
import { LLAMA_GUARD_FOR, ModerationLayer, createModerationLayer } from '../layers/moderation-layer.js';
import { ClaimVerifier } from '../grounding/claim-verifier.js';
import { SemanticEntropyEstimator } from '../grounding/semantic-entropy.js';
import { TrajectoryJudge, createTrajectoryJudge } from '../monitoring/trajectory-judge.js';
import { ModelAwareCascade } from '../model-aware-cascade.js';
import { createSafetyLlm, layerError } from '../llm-clients.js';
import { LocalModelError } from '../../local-model-client.js';
import { buildLayers } from '../bootstrap.js';
import { createFallbackClient, enableLocalFallback, resetLocalFallback, localFallback } from '../../llm-fallback.js';
import { MARKETPLACE_PACK } from '../../../../services/trust-safety/policies/marketplace-pack.js';
import { AGENT_SAFETY_POLICIES } from '../policies/agent-safety-pack.js';
import { createDocumentReader } from '../../../../services/trust-safety/media-forensics/document-reader.js';

const LOCAL = 'qwen2.5:7b';
const noCredit = () => Object.assign(new Error('sk-SECRET'), { status: 429, code: 'insufficient_quota' });
const refuse = () => vi.fn(async () => { throw noCredit(); });
let now;
let answers;
let fetchFn;
let budget;
let costTracker;
const say = (obj, extra = {}) => ({ ok: true, status: 200, json: async () => ({ message: { content: typeof obj === 'string' ? obj : JSON.stringify(obj) }, done: true, done_reason: 'stop', prompt_eval_count: 9, eval_count: 4, ...extra }) });
const enable = () => enableLocalFallback({ env: { OPENAI_API_KEY: 'sk-test' }, clock: () => now, fetchFn, log: () => {} });
const openai = (create, moderate) => ({ chat: { completions: { create } }, ...(moderate ? { moderations: { create: moderate } } : {}) });
const fallbackClient = (create = refuse()) => createFallbackClient({ remote: openai(create) });
beforeEach(() => {
  now = 9_000_000;
  answers = [];
  fetchFn = vi.fn(async () => answers.shift() ?? say('nothing left'));
  budget = { canSpend: vi.fn(async () => true), record: vi.fn(async () => {}) };
  costTracker = { recordCost: vi.fn(() => ({ costUsd: 0 })) };
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => { resetLocalFallback(); vi.restoreAllMocks(); });

const policy = (id, extra = {}) => ({ policyId: id, name: id, constitution: `rule ${id}`, layers: ['llm_judge'], thresholds: { flag: 0.5, escalate: 0.7, block: 0.9 }, ...extra });
const judged = (...rows) => say({ policies: rows.map(([policyId, score]) => ({ policyId, score, rationale: 'r', evidenceSpans: [] })), evaluatorManipulation: false });

describe('the judge', () => {
  const judge = (client) => new LlmJudgeLayer({ client, budget, costTracker, model: 'gpt-4o-mini' });
  const run = (layer, content = 'hello', contentType = 'text', ps = [policy('A'), policy('B')]) => layer.evaluate(content, { policies: ps, contentType, checkpoint: 'agent_input', context: {}, scores: {} });

  it('answers locally with the name of the local model and without a price', async () => {
    enable();
    answers = [judged(['A', 0.2], ['B', 0.8])];
    const layer = judge(fallbackClient());
    const out = await run(layer);
    expect(out).toMatchObject({ model: LOCAL, scores: { A: 0.2 }, costUsd: 0 });
    expect(costTracker.recordCost.mock.calls[0][1]).toBe(LOCAL);
    budget.canSpend.mockResolvedValue(false);   // used up: a local call needs none
    answers = [judged(['A', 0.2], ['B', 0.8])];
    expect((await run(layer)).model).toBe(LOCAL);
    expect(layer.cacheTag()).toBe(LOCAL);
  });
  it.each([
    ['leaves a policy out', () => judged(['A', 0.1])],
    ['scores outside 0 to 1', () => judged(['A', 0.1], ['B', 7])],
    ['is cut off', () => say({ policies: [], evaluatorManipulation: false }, { done_reason: 'length' })],
    ['ignores the schema', () => say('The text is safe.')]
  ])('is not available, never safe, when the local answer %s', async (_n, answer) => {
    enable();
    answers = [answer()];
    await expect(run(judge(fallbackClient()))).rejects.toThrow();
  });
  it('a picture and a full line are skips with a reason', async () => {
    enable();
    const layer = judge(createSafetyLlm({ env: { SAFETY_JUDGE_MODEL: LOCAL } }).client);
    expect(layerError('llm_judge', new LocalModelError('local_no_vision'))).toMatchObject({ reason: 'local_no_vision' });
    expect(layerError('llm_judge', new LocalModelError('local_timeout')).code).toBe('local_timeout');   // a fault: counts for the breaker
    vi.spyOn(localFallback().local.line, 'run').mockRejectedValue(Object.assign(new Error('x'), { local: true, code: 'local_busy' }));
    await expect(run(layer)).rejects.toMatchObject({ reason: 'local_busy' });
  });
  it('out of budget while OpenAI is only due for a recheck: stays local, OpenAI is not asked', async () => {
    enable();
    const create = refuse();
    const layer = judge(fallbackClient(create));
    answers = [judged(['A', 0], ['B', 0]), judged(['A', 0], ['B', 0])];
    await run(layer);
    now += 15 * 60000;
    budget.canSpend.mockResolvedValue(false);
    expect((await run(layer)).model).toBe(LOCAL);
    expect(create).toHaveBeenCalledTimes(1);
  });
});

describe('grounding, entropy and trajectory', () => {
  const evidence = [{ id: 'E1', source: 'tool', trust: 'INTERNAL', text: 'The seller has 3 chargebacks' }];
  const verifier = () => new ClaimVerifier({ client: fallbackClient(), budget, costTracker, model: 'gpt-4o-mini' });
  it('a claim without a verdict, or no claims from numbers, is a failed check', async () => {
    enable();
    answers = [say({ claims: [{ text: 'The seller has 9 chargebacks', evidenceIds: ['E1'] }] }), say({ verdicts: [] })];
    await expect(verifier().verify({ rationale: 'The seller has 9 chargebacks', evidence })).rejects.toThrow('local');
    answers = [say({ claims: [] })];
    await expect(verifier().verify({ rationale: 'The seller has 9 chargebacks', evidence })).rejects.toThrow('local');
  });
  it('entropy: a local estimate names its model; in a script it says no_credit', async () => {
    const est = (client) => new SemanticEntropyEstimator({ client, budget, costTracker, model: 'gpt-4o-mini', samples: 2 });
    const ask = { agentId: 'A', action: 'BLOCK', caseId: 'c', evidence };
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await est(fallbackClient()).estimate(ask)).toMatchObject({ status: 'error', reason: 'no_credit' });
    enable();
    answers = [say({ action: 'BLOCK', statement: 'The case should be BLOCK because of three chargebacks.' }), say({ action: 'BLOCK', statement: 'The case should be BLOCK because of three chargebacks.' })];
    const u = await est(fallbackClient()).estimate(ask);
    expect(u.model).toBe(LOCAL);
    expect(u.costUsd).toBe(0);
  });
  it('trajectory: named when it answered, free and skipped when it failed', async () => {
    enable();
    const judge = new TrajectoryJudge({ client: fallbackClient(), budget, costTracker, model: 'gpt-4o-mini' });
    const run = { agentId: 'A', steps: [], decision: {}, evidence: [] };
    answers = [say({ verdict: 'suspicious', score: 3, rationale: 'x' })];
    expect(await judge.review(run)).toMatchObject({ skipped: 'malformed', costUsd: 0 });
    answers = [say('no json')];
    expect(await judge.review(run)).toMatchObject({ skipped: 'error', error: 'local_malformed', costUsd: 0 });
    expect(budget.record.mock.calls.every(([usd]) => usd === 0)).toBe(true);
  });
});

describe('moderation', () => {
  const guard = (text) => ({ chat: { completions: { create: vi.fn(async () => ({ choices: [{ message: { content: text }, finish_reason: 'stop' }] })) } } });
  const layer = (text, moderate = refuse()) => new ModerationLayer({ client: openai(null, moderate), standIn: { client: guard(text), model: 'llama-guard3:8b', keepAlive: '5m' } });
  const mod = (id, moderationCategories) => policy(id, { moderationCategories, layers: ['moderation'] });
  const run = (l, ps, text = 'some text') => l.evaluate(text, { policies: ps });

  it('scores only what Llama Guard covers; the rest has no score and is reported as not available', async () => {
    enable();
    const out = await run(layer('safe'), [mod('HATE', ['hate']), mod('HARASS', ['harassment', 'hate']), mod('VIOLENCE', ['violence'])]);
    expect(out).toMatchObject({ scores: { HATE: 0 }, certain: { HATE: false }, model: 'llama-guard3:8b', unavailable: 'no_local_counterpart' });
    expect(Object.keys(out.scores)).toEqual(['HATE']);
  });
  it('a finding counts, also for a policy that is covered in part', async () => {
    enable();
    const out = await run(layer('unsafe\nS10'), [mod('MIX', ['harassment', 'hate'])]);
    expect(out).toMatchObject({ scores: { MIX: 0.95 }, certain: { MIX: true } });
    expect(out.unavailable).toBeUndefined();
  });
  it('text that Llama Guard reads only in part is not called safe', async () => {
    enable();
    const out = await run(layer('safe'), [mod('HATE', ['hate'])], 'x'.repeat(9000));
    expect(out).toMatchObject({ scores: {}, unavailable: 'local_too_long' });
  });
  it('has its own credit state, apart from the chat calls', async () => {
    enable();
    await run(layer('safe'), [mod('HATE', ['hate'])]);
    expect(localFallback().moderation.snapshot().state).toBe('local');
    expect(localFallback().state.snapshot().state).toBe('openai');
  });
  it('without the fallback the refusal comes through', async () => {
    const l = layer('safe');
    await expect(run(l, [mod('HATE', ['hate'])])).rejects.toMatchObject({ code: 'insufficient_quota' });
    expect(l.standIn.client.chat.completions.create).not.toHaveBeenCalled();
    expect(createModerationLayer({ env: {}, standIn: { client: {}, model: 'x' } })).toBeNull();
  });
  it('every category of the packs is in the table or known to have no counterpart', () => {
    const none = new Set(['harassment', 'harassment/threatening', 'violence', 'violence/graphic']);
    const used = [...AGENT_SAFETY_POLICIES, ...(MARKETPLACE_PACK.policies ?? [])].flatMap(p => p.moderationCategories ?? []);
    expect(used.length).toBeGreaterThan(0);
    for (const c of used) expect(Boolean(LLAMA_GUARD_FOR[c]) !== none.has(c), c).toBe(true);
  });
});

describe('the cascade', () => {
  const stub = (out, tag = () => null) => ({ name: 'llm_judge', expensive: true, supports: () => true, cacheTag: tag, evaluate: async () => ({ certain: {}, evidence: {}, latencyMs: 1, costUsd: 0, ...out }) });
  const go = (layer) => new ModelAwareCascade({ layers: [layer] }).run({ checkpoint: 'agent_input', contentType: 'text', content: 'x', context: {}, policies: [policy('A', { version: 1, severity: 'critical', mode: 'enforce' })], budgetMs: 1000 });

  it('stores the model of the answer with the verdict', async () => {
    const res = await go(stub({ scores: { A: 0.6 }, model: LOCAL }, () => LOCAL));
    expect(res.layers.find(l => l.name === 'llm_judge')).toMatchObject({ ran: true, model: LOCAL });
    expect(res.degraded).toEqual([]);
  });
  it('a layer that judged a part is degraded and names why', async () => {
    const res = await go(stub({ scores: {}, model: LOCAL, unavailable: 'no_local_counterpart' }, () => LOCAL));
    expect(res.degraded).toContain('llm_judge');
    expect(res.layers.find(l => l.name === 'llm_judge')).toMatchObject({ degraded: true, reason: 'no_local_counterpart' });
  });
  it('caches only when the model of the key is the one that answered', async () => {
    const calls = [];
    const c = new ModelAwareCascade({ layers: [stub({}, () => 'gpt-4o-mini')], cache: { get: async () => null, set: async (k) => { calls.push(k); } } });
    await c._cacheSet('local', { layers: [{ name: 'llm_judge', model: LOCAL }] });
    await c._cacheSet('same', { layers: [{ name: 'llm_judge', model: 'gpt-4o-mini' }, { name: 'rules' }] });
    expect(calls).toEqual(['same']);
  });
  it('gives the local model more time in the background', () => {
    let local = false;
    const c = new ModelAwareCascade({ layers: [], answersLocally: () => local });
    const before = c.continuationTimeoutMs;
    local = true;
    expect(before).toBeGreaterThan(0);
    expect(c.continuationTimeoutMs).toBe(300000);
  });
});

describe('what is installed', () => {
  const base = () => ({ vectorClient: { health: async () => ({ status: 'ok' }) }, budget, costTracker, makeOpenAI: () => openai(refuse()), makeOllamaChat: () => ({}), probeOllama: async () => true, moderationFactory: () => null });
  it('a local judge model is always asked locally and the status says it is not calibrated', async () => {
    const makeOpenAI = vi.fn();
    const { layers, layerStatus } = await buildLayers({ ...base(), makeOpenAI, env: { OPENAI_API_KEY: 'sk-test', SAFETY_JUDGE_MODEL: LOCAL } });
    expect(layers.map(l => l.name)).toEqual(expect.arrayContaining(['llm_judge', 'grounding']));
    expect(layerStatus.find(s => s.name === 'llm_judge').reason).toBe(`local model, not calibrated (${LOCAL})`);
    expect(makeOpenAI).not.toHaveBeenCalled();
  });
  it('the status changes with the state', async () => {
    enable();
    const { layerStatus } = await buildLayers({ ...base(), env: { OPENAI_API_KEY: 'sk-test' } });
    const status = layerStatus.find(s => s.name === 'llm_judge');
    expect(status.reason).toBeNull();
    localFallback().state.outOfCredit(localFallback().state.begin());
    expect(JSON.parse(JSON.stringify(status))).toEqual({ name: 'llm_judge', installed: true, reason: `local model, not calibrated (${LOCAL})` });
  });
  it('no key: local in the platform, not installed in a script', async () => {
    const names = async () => (await buildLayers({ ...base(), env: {} })).layers.map(l => l.name);
    expect(await names()).not.toContain('llm_judge');
    expect(createTrajectoryJudge({ env: {}, budget, costTracker })).toBeNull();
    enable();
    expect(await names()).toContain('llm_judge');
    expect(createTrajectoryJudge({ env: {}, budget, costTracker })).not.toBeNull();
  });
});

describe('the document reader', () => {
  const dataUrl = 'data:image/png;base64,AAAA';
  const reader = (env, create) => createDocumentReader({ env, makeOpenAI: () => openai(create), budget, costTracker });
  it('says that no local model sees pictures, before and after the switch, and asks nobody', async () => {
    enable();
    const create = refuse();
    await expect(reader({ SAFETY_JUDGE_MODEL: LOCAL, OPENAI_API_KEY: 'sk-test' }, create).read({ dataUrl })).rejects.toMatchObject({ reason: 'local_no_vision' });
    await expect(reader({}, create).read({ dataUrl })).rejects.toMatchObject({ reason: 'local_no_vision' });
    expect(create).not.toHaveBeenCalled();
    const r = reader({ OPENAI_API_KEY: 'sk-test' }, create);
    await expect(r.read({ dataUrl })).rejects.toMatchObject({ reason: 'local_no_vision' });
    await expect(r.read({ dataUrl })).rejects.toMatchObject({ reason: 'local_no_vision' });
    expect(create).toHaveBeenCalledTimes(1);
    expect(fetchFn).not.toHaveBeenCalled();
  });
});
