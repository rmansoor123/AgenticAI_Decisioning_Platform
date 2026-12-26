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
import { SafetyEngine } from '../safety-engine.js';
import { AgentSafetyHooks } from '../agent-hooks.js';
import { GroundingLayer } from '../layers/grounding-layer.js';
import { VerdictStore, slimVerdict } from '../verdict-store.js';
import { LabelStore } from '../label-store.js';
import { rollingMetrics } from '../label-metrics.js';
import { isUncalibrated } from '../verdict-facts.js';
import { getAgentJudge } from '../../agent-judge.js';
import { createFallbackClient, enableLocalFallback, resetLocalFallback, localFallback } from '../../llm-fallback.js';
import { MARKETPLACE_PACK } from '../../../../services/trust-safety/policies/marketplace-pack.js';
import { AGENT_SAFETY_POLICIES } from '../policies/agent-safety-pack.js';
import { createDocumentReader } from '../../../../services/trust-safety/media-forensics/document-reader.js';

const LOCAL = 'qwen2.5:7b';
const noCredit = () => Object.assign(new Error('sk-SECRET'), { status: 429, code: 'insufficient_quota' });
const refuse = () => vi.fn(async () => { throw noCredit(); });
const psOk = { ok: true, status: 200, json: async () => ({ models: [{ name: LOCAL, context_length: 32768 }] }) };
let now;
let answers;
let fetchFn;
let budget;
let costTracker;
const say = (obj, extra = {}) => ({ ok: true, status: 200, json: async () => ({ message: { content: typeof obj === 'string' ? obj : JSON.stringify(obj) }, done: true, done_reason: 'stop', prompt_eval_count: 5000, eval_count: 4, ...extra }) });
const enable = () => enableLocalFallback({ env: { OPENAI_API_KEY: 'sk-test' }, clock: () => now, fetchFn: (url, init) => (String(url).endsWith('/api/ps') ? psOk : fetchFn(url, init)), log: () => {} });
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
    ['scores a policy twice', () => judged(['A', 0], ['B', 0.1], ['A', 0.95])],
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
    answers = [say({ claims: [] })];
    await expect(verifier().verify({ rationale: 'The seller was convicted of fraud in Spain last year', evidence })).rejects.toThrow('local');
    for (const rationale of ['该卖家的身份验证失败，并且存在多起未解决的退款纠纷，建议封禁', '本人確認に失敗し複数のチャージバックがあるため停止を推奨', 'ผู้ขายรายนี้ยืนยันตัวตนไม่ผ่านและมีข้อพิพาทหลายรายการ', 'អ្នកលក់នេះមិនបានឆ្លងកាត់ការផ្ទៀងផ្ទាត់អត្តសញ្ញាណទេ', 'Identitätsprüfungsergebnis unzureichend']) {
      answers = [say({ claims: [] })];
      await expect(verifier().verify({ rationale, evidence }), rationale).rejects.toThrow('local');
    }
    for (const rationale of ['未发现问题', '問題ありません']) {
      answers = [say({ claims: [] })];
      expect(await verifier().verify({ rationale, evidence }), rationale).toMatchObject({ total: 0 });
    }
    answers = [say({ claims: [] })];
    expect(await verifier().verify({ rationale: 'No issues found.', evidence })).toMatchObject({ contradictionScore: 0 });
  });
  it('entropy: some samples failed, so agreement of the rest proves nothing', async () => {
    enable();
    const est = new SemanticEntropyEstimator({ client: fallbackClient(), budget, costTracker, model: 'gpt-4o-mini', samples: 5 });
    const good = () => say({ action: 'BLOCK', statement: 'The case should be BLOCK because of three chargebacks.' });
    answers = [good(), say('x'), good(), say('x'), say('x')];
    const u = await est.estimate({ agentId: 'A', action: 'BLOCK', evidence });
    expect(u).toMatchObject({ status: 'insufficient_samples', samples: 2, normalizedEntropy: null });
  });
  it('trajectory: OpenAI timed out at the recheck and the local model failed: OpenAI is charged its worst case', async () => {
    enable();
    let mode = noCredit;
    const judge = new TrajectoryJudge({ client: fallbackClient(async () => { throw mode(); }), budget, costTracker, model: 'gpt-4o-mini' });
    answers = [say('x'), say('x')];
    const run = { agentId: 'A', evidence: [] };
    expect((await judge.review(run)).costUsd).toBe(0);
    now += 15 * 60000;
    mode = () => Object.assign(new Error('x'), { name: 'APIConnectionTimeoutError' });
    const out = await judge.review(run);
    expect(out).toMatchObject({ skipped: 'error', error: 'local_malformed' });
    expect(out.costUsd).toBeGreaterThan(0);
    expect(budget.record).toHaveBeenLastCalledWith(out.costUsd);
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
  it('the status names the reason: no credit, no key, or nobody to answer', async () => {
    enable();
    const l = layer('safe');
    const alone = new ModerationLayer({ client: openai(null, refuse()) });
    expect([l.note(), alone.note()]).toEqual([null, null]);
    await run(l, [mod('HATE', ['hate'])]);
    expect(l.note()).toMatch(/^local model, not calibrated \(llama-guard3:8b, OpenAI has no credit; it stands in for hate, self-harm, sexual and illicit; harassment and violence are not available\)$/);
    expect(alone.note()).toBe('not available: OpenAI has no credit and Llama Guard is not installed');
    expect(new ModerationLayer({ client: null, standIn: l.standIn }).note()).toContain('(llama-guard3:8b, no key for OpenAI;');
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

describe('a decision that the judge is late for', () => {
  const POLICY = policy('P', { version: 1, category: 'x', severity: 'critical', mode: 'escalate', failMode: 'closed' });
  const setup = ({ judgeMs, policies = [POLICY], score = 0.1, extraLayers = [], layersBefore = [], local = false, killSwitch = false }) => {
    const late = [];
    const layer = { name: 'llm_judge', expensive: true, supports: () => true, evaluate: vi.fn(async (_c, { policies: ps }) => { await new Promise(r => setTimeout(r, judgeMs)); return { scores: Object.fromEntries(ps.map(p => [p.policyId, score])), certain: {}, evidence: {}, costUsd: 0, model: LOCAL, uncalibrated: true }; }) };
    const engine = new SafetyEngine({
      registry: { match: () => policies }, controls: { refreshIfStale: async () => {}, isKillSwitchOn: () => killSwitch, isQuarantined: () => false },
      cascade: new ModelAwareCascade({ answersLocally: () => local, layers: [...layersBefore, layer, ...extraLayers], breakerFor: () => ({ canExecute: () => true, recordSuccess() {}, recordFailure() {} }) }),
      verdictStore: { record: async () => {}, recordLate: async (_o, v) => { late.push(v); } }, budgets: { final_decision: 2000 }
    });
    const eventBus = { publish: vi.fn() };
    const hooks = new AgentSafetyHooks({ engine, eventBus, manifests: { getAgent: () => ({ privileged: false }) }, refStore: null, reader: null,
      gatekeeper: { authorizeDecision: async () => ({ enforcedAction: null, reason: null, requiresHumanApproval: false }) } });
    return { hooks, eventBus, late, layer };
  };
  const decide = async (hooks, ms) => {
    vi.useFakeTimers();
    try {
      const p = hooks.checkFinalDecision({ agentId: 'A', thought: { actions: [], result: { decision: 'APPROVE', reasoning: 'fine' } } });
      await vi.advanceTimersByTimeAsync(ms);
      return await p;
    } finally { vi.useRealTimers(); }
  };

  it('a fail-closed policy sends it to a human, as when the judge is not available', async () => {
    const { hooks, eventBus, late } = setup({ judgeMs: 6000 });
    const out = await decide(hooks, 7000);
    expect(out.verdict).toMatchObject({ action: 'escalate', partial: true, degraded: [], unfinished: ['llm_judge'] });
    expect(out.verdict.policyResults[0]).toMatchObject({ failClosed: true, wouldBe: 'allow' });
    expect(out).toMatchObject({ enforcedAction: 'REVIEW', requiresHumanApproval: true });
    expect(eventBus.publish).toHaveBeenCalledWith('safety:approval:required', expect.objectContaining({ enforcedAction: 'REVIEW' }));
    expect(late[0]).toMatchObject({ late: true, action: 'allow' });
    expect(late[0].unfinished).toBeUndefined();
  });
  it('in time: nothing changes', async () => {
    const { hooks, eventBus } = setup({ judgeMs: 500 });
    const out = await decide(hooks, 1000);
    expect(out.verdict).toMatchObject({ action: 'allow', partial: false });
    expect(out.verdict.unfinished).toBeUndefined();
    expect(eventBus.publish).not.toHaveBeenCalled();
  });
  it.each([
    ['fail-open', { failMode: 'open' }],
    ['in shadow', { mode: 'shadow' }]
  ])('a policy that is %s does not enforce anything', async (_n, change) => {
    const { hooks } = setup({ judgeMs: 6000, policies: [{ ...POLICY, ...change }] });
    expect((await decide(hooks, 7000)).verdict.action).toBe('allow');
  });
  it('a judge put off only for shadow policies does not count for the enforcing ones that are done', async () => {
    const rules = { name: 'rules', supports: () => true, evaluate: async () => ({ scores: { P: 0 }, certain: { P: true }, evidence: {} }) };
    const { hooks, layer, late } = setup({ judgeMs: 100, policies: [{ ...POLICY, layers: ['rules', 'llm_judge'] }, { ...POLICY, policyId: 'S', mode: 'shadow' }], layersBefore: [rules] });
    const { verdict } = await decide(hooks, 1000);
    expect(verdict).toMatchObject({ action: 'allow', partial: true });
    expect(verdict.unfinished).toBeUndefined();
    expect(layer.evaluate).toHaveBeenCalledTimes(1);
    expect(late).toHaveLength(1);
  });
  it('says that the escalation is no finding', async () => {
    const { hooks, eventBus } = setup({ judgeMs: 6000 });
    await decide(hooks, 7000);
    expect(eventBus.publish).toHaveBeenCalledWith('safety:approval:required', expect.objectContaining({ noFinding: true }));
    const real = setup({ judgeMs: 10, score: 0.8 });
    await decide(real.hooks, 100);
    expect(real.eventBus.publish.mock.calls[0][1]).not.toHaveProperty('noFinding');
  });
  it('the kill switch is on: nothing enforces, so nothing is unfinished', async () => {
    const { hooks } = setup({ judgeMs: 6000, killSwitch: true });
    const { verdict } = await decide(hooks, 7000);
    expect(verdict).toMatchObject({ action: 'allow', partial: true, killSwitch: true });
    expect(verdict).not.toHaveProperty('unfinished');
  });
  describe('a slow model layer that only a shadow policy wants', () => {
    const shadow = (over) => ({ ...POLICY, policyId: 'S', mode: 'shadow', severity: 'medium', layers: ['moderation', 'llm_judge'], ...over });
    const slow = (calls, score = 0.6) => ({ name: 'moderation', supports: () => true, evaluate: async (_c, { policies }) => { calls.push('moderation'); await new Promise(r => setTimeout(r, 3000)); return { scores: Object.fromEntries(policies.map(p => [p.policyId, score])), certain: {}, evidence: {} }; } });
    it('is put off while the local model answers: the judge finishes the decision, and the shadow policy gets its whole check later', async () => {
      const calls = [];
      const { hooks, layer, late } = setup({ judgeMs: 500, policies: [POLICY, shadow()], layersBefore: [slow(calls)], local: true });
      const { verdict } = await decide(hooks, 9000);
      expect(verdict).toMatchObject({ action: 'allow', partial: true });
      expect(verdict.unfinished).toBeUndefined();
      expect(layer.evaluate.mock.calls.map(c => c[1].policies.map(p => p.policyId))).toEqual([['P'], ['S']]);   // nobody is judged twice
      expect(late[0].policyResults.find(r => r.policyId === 'S').layerScores).toEqual({ moderation: 0.6, llm_judge: 0.1 });
    });
    it('also when the layer alone is answered locally', async () => {
      const calls = [];
      const { hooks } = setup({ judgeMs: 500, policies: [POLICY, shadow()], layersBefore: [{ ...slow(calls), answersLocally: () => true }] });
      expect((await decide(hooks, 9000)).verdict.action).toBe('allow');
    });
    it('keeps its place while OpenAI answers', async () => {
      const calls = [];
      const { hooks, layer } = setup({ judgeMs: 500, policies: [POLICY, shadow()], layersBefore: [slow(calls)] });
      layer.evaluate.mockImplementationOnce(async () => { calls.push('judge'); return { scores: { P: 0 }, certain: {}, evidence: {} }; });
      expect((await decide(hooks, 9000)).verdict.unfinished).toEqual(['llm_judge']);
      expect(calls).toEqual(['moderation', 'judge']);
    });
  });
  it('a layer behind the late one that has nothing to check does not count', async () => {
    const other = policy('G', { version: 1, category: 'ungrounded_decision', severity: 'critical', mode: 'escalate', failMode: 'closed', layers: ['grounding'] });
    const { hooks } = setup({ judgeMs: 6000, policies: [{ ...POLICY, failMode: 'open' }, other], extraLayers: [new GroundingLayer({ verifier: { verify: async () => ({}) } })] });
    const { verdict } = await decide(hooks, 7000);   // APPROVE needs no grounding here
    expect(verdict.action).toBe('allow');
  });
});

describe('who waits for a call', () => {
  const run = async (mode, budgetMs = 1000, judgeMs = 5) => {
    const seen = [];
    const line = { run: async (fn, { priority }) => { seen.push(priority(), priority); await new Promise(r => setTimeout(r, judgeMs)); return fn(); } };
    enable();
    vi.spyOn(localFallback().local.line, 'run').mockImplementation(line.run);
    fetchFn.mockImplementation(async () => judged(['A', 0.1]));
    const layer = new LlmJudgeLayer({ client: createSafetyLlm({ env: { SAFETY_JUDGE_MODEL: LOCAL } }).client, budget, costTracker, model: LOCAL });
    const out = await new ModelAwareCascade({ layers: [layer], breakerFor: () => ({ canExecute: () => true, recordSuccess() {}, recordFailure() {} }) })
      .run({ checkpoint: 'agent_input', contentType: 'text', content: 'x', context: {}, policies: [policy('A', { version: 1, severity: 'critical', mode })], budgetMs });
    const [atStart, priority] = seen;
    const afterwards = priority?.();
    return { atStart: atStart ?? null, afterwards, final: await (out.continuation ?? out), seen };
  };
  it('an enforcing policy is waited for; a shadow policy is background', async () => {
    expect((await run('escalate')).atStart).toBe('waited');
    vi.restoreAllMocks();
    resetLocalFallback();
    expect((await run('shadow')).seen[0]).toBe('background');
  });
  it('once the verdict is late, its call is background', async () => {
    const { atStart, afterwards, final } = await run('escalate', 10, 60);
    expect([atStart, afterwards]).toEqual(['waited', 'background']);
    expect(final.layers[0]).toMatchObject({ model: LOCAL, uncalibrated: true });
  });
});

describe('names and figures', () => {
  const verdict = { verdictId: 'V', checkpoint: 'agent_input', degraded: [], policyResults: [], action: 'allow', wouldBeAction: 'flag', layers: [{ name: 'rules', ran: true }, { name: 'llm_judge', ran: true, model: LOCAL, uncalibrated: true }] };
  it('the slim verdict, the late event and the trace name the model', async () => {
    expect(slimVerdict(verdict)).toMatchObject({ models: { llm_judge: LOCAL }, uncalibrated: true });
    expect(slimVerdict({ ...verdict, layers: [{ name: 'rules' }] })).not.toHaveProperty('models');
    const eventBus = { publish: vi.fn() };
    const traceCollector = { startTrace() {}, startSpan() {}, endSpan: vi.fn(), endTrace() {} };
    const store = new VerdictStore({ getDb: () => ({ insert: async () => {} }), eventBus, traceCollector });
    await store.recordLate(verdict, { ...verdict, late: true });
    expect(eventBus.publish).toHaveBeenCalledWith('safety:verdict:late', expect.objectContaining({ models: { llm_judge: LOCAL }, uncalibrated: true }));
    store._trace(verdict);
    expect(traceCollector.endSpan).toHaveBeenLastCalledWith('SAFETY-V', 'layer:llm_judge', expect.objectContaining({ model: LOCAL, uncalibrated: true }));
  });
  it('a policy result is marked only when an uncalibrated layer scored it, and its labels do not count', () => {
    const engine = new SafetyEngine({ controls: { isQuarantined: () => false } });
    const st = (layerScores) => ({ score: 0.6, evidence: [], layerScores });
    const out = engine.resolve({}, [policy('A'), policy('B')], { layers: verdict.layers, degraded: [], perPolicy: { A: st({ llm_judge: 0.6 }), B: st({ rules: 0.6 }) } }, { killSwitch: false, latencyMs: 1 });
    expect(out.policyResults.map(r => r.uncalibrated)).toEqual([true, undefined]);
    const label = (n, extra) => ({ policyId: 'A', verdictId: `V${n}`, label: 'benign', predicted: true, createdAt: new Date().toISOString(), ...extra });
    expect(rollingMetrics([label(1, { uncalibrated: true }), label(2)], { policyId: 'A' })).toMatchObject({ samples: 1, fp: 1 });
  });
  it('a local model name is enough, without the mark', () => {
    const layers = [{ name: 'llm_judge', ran: true, model: LOCAL }];
    expect(slimVerdict({ ...verdict, layers })).toMatchObject({ uncalibrated: true });
    expect(slimVerdict({ ...verdict, layers: [{ name: 'grounding', ran: true, model: `gpt-4o-mini+${LOCAL}` }] })).toMatchObject({ uncalibrated: true });
    expect(slimVerdict({ ...verdict, layers: [{ name: 'llm_judge', ran: true, model: 'gpt-4o-mini' }, { name: 'moderation', ran: true, model: 'omni-moderation-latest' }] })).not.toHaveProperty('uncalibrated');
    const v = { layers, policyResults: [{ policyId: 'A', layerScores: { llm_judge: 0.6 } }, { policyId: 'B', layerScores: { rules: 1 } }] };
    expect(v.policyResults.map(r => isUncalibrated(v, r))).toEqual([true, false]);
  });
  it('counts unfinished verdicts per checkpoint', async () => {
    const store = new VerdictStore({ getDb: () => ({ insert: async () => {} }) });
    await store.record({ ...verdict, partial: true, unfinished: ['llm_judge'] });
    await store.record({ ...verdict, partial: true });
    expect(store.getStats().unfinishedByCheckpoint).toEqual({ agent_input: 1 });
  });
  it('the label store keeps the mark', async () => {
    const insert = vi.fn(async () => {});
    const add = (extra) => new LabelStore({ getDb: () => ({ insert }) }).add({ policyId: 'A', label: 'benign', reviewer: 'r', ...extra });
    expect((await add({ uncalibrated: true })).uncalibrated).toBe(true);
    expect(await add({})).not.toHaveProperty('uncalibrated');
  });
  it('the agent judge names the model of its review', async () => {
    const judge = getAgentJudge();
    const before = judge.llmClient;
    judge.llmClient = { enabled: true, complete: async () => ({ content: '{"quality":0.8,"recommendation":"uphold"}', model: LOCAL }) };
    expect((await judge.evaluate({ result: { decision: 'BLOCK' } }, 'PAYOUT_RISK')).model).toBe(LOCAL);
    judge.llmClient = before;
  });
});

describe('what is installed', () => {
  const base = () => ({ vectorClient: { health: async () => ({ status: 'ok' }) }, budget, costTracker, makeOpenAI: () => openai(refuse()), makeOllamaChat: () => ({}), probeOllama: async () => true, moderationFactory: () => null });
  it('a local judge model is always asked locally and the status says it is not calibrated', async () => {
    const makeOpenAI = vi.fn();
    const { layers, layerStatus } = await buildLayers({ ...base(), makeOpenAI, env: { OPENAI_API_KEY: 'sk-test', SAFETY_JUDGE_MODEL: LOCAL } });
    expect(layers.map(l => l.name)).toEqual(expect.arrayContaining(['llm_judge', 'grounding']));
    expect(layerStatus.find(s => s.name === 'llm_judge').reason).toBe(`local model, not calibrated (${LOCAL}, chosen in the settings)`);
    expect(makeOpenAI).not.toHaveBeenCalled();
  });
  it('the status changes with the state', async () => {
    enable();
    const { layerStatus } = await buildLayers({ ...base(), env: { OPENAI_API_KEY: 'sk-test' } });
    const status = layerStatus.find(s => s.name === 'llm_judge');
    expect(status.reason).toBeNull();
    localFallback().state.outOfCredit(localFallback().state.begin());
    expect(JSON.parse(JSON.stringify(status))).toEqual({ name: 'llm_judge', installed: true, reason: `local model, not calibrated (${LOCAL}, OpenAI has no credit)` });
  });
  it('no key: local in the platform, not installed in a script', async () => {
    const names = async () => (await buildLayers({ ...base(), env: {} })).layers.map(l => l.name);
    expect(await names()).not.toContain('llm_judge');
    expect(createTrajectoryJudge({ env: {}, budget, costTracker })).toBeNull();
    enable();
    expect(await names()).toContain('llm_judge');
    const { layerStatus } = await buildLayers({ ...base(), env: {} });
    expect(layerStatus.find(x => x.name === 'llm_judge').reason).toBe(`local model, not calibrated (${LOCAL}, no key for OpenAI)`);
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
