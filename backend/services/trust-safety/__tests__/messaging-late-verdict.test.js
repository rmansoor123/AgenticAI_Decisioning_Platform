// A message whose judge is late or fails: nothing may count against the sender but what a check really found.
// The real engine, cascade, verdict store and messaging service; only layers and storage are stubs.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { SafetyEngine } from '../../../agents/core/safety/safety-engine.js';
import { ModelAwareCascade } from '../../../agents/core/safety/model-aware-cascade.js';
import { VerdictStore } from '../../../agents/core/safety/verdict-store.js';
import { LayerSkippedError } from '../../../agents/core/safety/constants.js';
import { MessagingService } from '../messaging/messaging-service.js';
import { MessagingStore } from '../messaging/messaging-store.js';
import { createSafetyReviewCase } from '../review-queue/safety-cases.js';
import { registerApprovalCaseSubscriber } from '../review-queue/approval-cases.js';
import { countsAgainstSeller } from '../review-queue/case-findings.js';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';

import { createLocalModelClient } from '../../../agents/core/local-model-client.js';
import { LlmJudgeLayer } from '../../../agents/core/safety/layers/llm-judge-layer.js';

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

const LATE = 6000;
const policy = (over = {}) => ({ policyId: 'P', version: 1, name: 'Phishing link', category: 'x', severity: 'critical', mode: 'block', failMode: 'closed', layers: ['llm_judge'], thresholds: { flag: 0.5, escalate: 0.7, block: 0.9 }, ...over });

/** `judge(policies)`: gives the score of every policy or throws, after `ms`. */
async function setup({ judge = null, stored = 'ok', policies = [policy()], score = 0, ms = LATE, fails = null, local = true, layers = null, slowWrite = false, throws = false } = {}) {
  vi.useFakeTimers({ now: Date.parse('2026-12-26T10:00:00Z') });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const sleep = (t) => new Promise(r => setTimeout(r, t));
  const layer = (name, o) => ({ name, expensive: o.expensive ?? false, supports: () => true, evaluate: async (_c, { policies: ps, priorityFor }) => {
    const priority = () => priorityFor?.(ps);
    const seen = [priority()];
    await sleep(o.ms);
    seen.push(priority());
    o.seen?.push(...seen);
    if (o.fails) throw o.fails;
    return { scores: Object.fromEntries(ps.map(p => [p.policyId, o.score])), certain: {}, evidence: {}, costUsd: 0 };
  } });
  const seen = [];
  const all = judge ? [judge] : layers ? layers.map(([n, o]) => layer(n, o)) : [layer('llm_judge', { expensive: true, ms, score, fails, seen })];
  const db = fakeQueryDb();
  const verdicts = new Map();
  const getDb = () => ({ ...db, insert: async (t, pk, id, d) => { if (t === 'safety_verdicts') { if (slowWrite) await sleep(100); if (stored === 'never' || (d.late && stored === 'late-fails')) throw new Error('db'); if (d.late && stored === 'very-late') await sleep(700); verdicts.set(id, structuredClone(d)); } else await db.insert(t, pk, id, d); } });
  const handlers = {};
  const eventBus = { publish: vi.fn((type, data) => { for (const h of handlers[type] ?? []) h({ data }); }), subscribe: (type, h) => { (handlers[type] ??= []).push(h); } };
  const engine = new SafetyEngine({ registry: { match: () => policies }, budgets: { message: 1000 },
    controls: { refreshIfStale: async () => {}, isKillSwitchOn: () => false, isQuarantined: () => false },
    cascade: new ModelAwareCascade({ layers: all, answersLocally: () => local, breakerFor: () => ({ canExecute: () => true, recordSuccess() {}, recordFailure() {} }) }),
    verdictStore: new VerdictStore({ getDb, eventBus }) });
  const risk = vi.fn(async () => {});
  const cases = [];
  const store = new MessagingStore({ getDb: () => db, now: () => new Date().toISOString() });
  const svc = new MessagingService({ store, getEngine: () => (throws ? { check: async () => { throw new Error('x'); } } : engine), eventBus, emitRiskEvent: risk, getVerdict: async id => verdicts.get(id) ?? null,
    createReviewCase: async (args) => { const c = await createSafetyReviewCase(() => db, args); cases.push(c); return c; } });
  registerApprovalCaseSubscriber({ eventBus, getDb: () => db });
  const casesNow = async () => (await db.getAll('cases')).map(r => r.data);
  svc.attach(eventBus, { sweepIntervalMs: 0 });
  const conv = await svc.startConversation({ sellerId: 'SEL-1', buyerId: 'BUY-1' });
  const send = async (body = 'Hello, it is in stock.') => {
    const p = svc.send({ conversationId: conv.conversationId, senderId: 'SEL-1', body });
    await vi.advanceTimersByTimeAsync(1100);
    const first = await p;
    await vi.advanceTimersByTimeAsync(LATE + 3000);
    return { first, last: await store.getMessage(first.messageId) };
  };
  const flags = async () => { const c = await store.getConversation(conv.conversationId); return { n: c.riskState.flagTimestamps.seller.length, status: c.status, wouldBe: c.riskState.wouldBeFlags }; };
  return { casesNow, engine, eventBus, svc, send, flags, risk, cases, seen, conv, store };
}
const four = async (s) => { const out = []; for (let i = 0; i < 4; i++) out.push(await s.send()); return out; };

describe.each(['escalate', 'block'])('policy in mode %s, fail-closed', (mode) => {
  it.each([true, false])('four harmless messages, late judge (local: %s): held, then delivered, and nothing counts', async (local) => {
    const s = await setup({ policies: [policy({ mode })], local });
    for (const { first, last } of await four(s)) {
      expect(first).toMatchObject({ deliveryState: 'held', holdReason: 'pending_safety_check' });
      expect(last.deliveryState).toBe('delivered');
      expect(last.flagCounted).toBeUndefined();
    }
    expect(await s.flags()).toEqual({ n: 0, status: 'open', wouldBe: 0 });
    expect(s.risk).not.toHaveBeenCalled();
    expect(s.cases).toEqual([]);
  });
  it('a late finding counts once, as in time, also when the event comes before the stored verdict', async () => {
    const s = await setup({ policies: [policy({ mode })], score: 0.95, slowWrite: true });
    const out = await four(s);
    expect(out[0].last).toMatchObject({ deliveryState: mode === 'block' ? 'blocked' : 'held', flagCounted: true });
    expect(await s.flags()).toMatchObject({ n: 4, status: 'restricted' });
    expect(s.risk).toHaveBeenCalledTimes(1);
  });
  it.each([true, false])('a judge that fails in time (local: %s): held for a human, no flag, no finding on the case', async (local) => {
    const s = await setup({ policies: [policy({ mode })], ms: 10, fails: new Error('x'), local });
    for (const { first } of await four(s)) expect(first).toMatchObject({ deliveryState: 'held', holdReason: 'review' });
    expect(await s.flags()).toMatchObject({ n: 0, status: 'open' });
    expect(s.risk).not.toHaveBeenCalled();
    expect(s.cases).toHaveLength(4);
    expect(s.cases.every(c => c.noFinding === true && !countsAgainstSeller(c))).toBe(true);
  });
});

describe('a held message whose late verdict could not be judged', () => {
  const paused = () => new LayerSkippedError('llm_judge', 'local_paused');
  it('stays held and gets a review case, without a flag, also when the policy fails open', async () => {
    for (const failMode of ['open', 'closed']) {
      const s = await setup({ policies: [policy({ failMode })], fails: paused() });
      const { first, last } = await s.send();
      expect(first.holdReason).toBe('pending_safety_check');
      expect(last).toMatchObject({ deliveryState: 'held', holdReason: 'review' });
      expect(s.cases).toHaveLength(1);
      expect(s.cases[0]).toMatchObject({ entityId: last.messageId, noFinding: true });
      expect((await s.flags()).n).toBe(0);
      vi.useRealTimers();
    }
  });
  it('OpenAI is the judge: as before this branch, a policy that fails open lets it through', async () => {
    const s = await setup({ policies: [policy({ failMode: 'open' })], fails: new Error('x'), local: false });
    expect((await s.send()).last.deliveryState).toBe('delivered');
    expect(s.cases).toEqual([]);
  });
  it('a failed layer that only a shadow policy needs holds nothing', async () => {
    const s = await setup({ policies: [policy({ layers: ['llm_judge'] }), policy({ policyId: 'S', mode: 'shadow', layers: ['moderation'] })],
      layers: [['moderation', { ms: 10, fails: new Error('x') }], ['llm_judge', { expensive: true, ms: 2000, score: 0 }]] });
    expect((await s.send()).last.deliveryState).toBe('delivered');
  });
  it('a violation label of the reviewer still counts', async () => {
    const s = await setup({ fails: paused() });
    const { last } = await s.send();
    await s.svc.onLabel({ entityType: 'message', entityId: last.messageId, label: 'violation' });
    expect((await s.flags()).n).toBe(1);
  });
});

describe('the case says a finding is missing only when it is', () => {
  it.each(['late-fails', 'very-late'])('the late verdict is a finding, but cannot be read (%s): the case and the flag count', async (stored) => {
    const s = await setup({ policies: [policy({ mode: 'escalate' })], score: 0.95, stored });
    await s.send();
    expect(s.cases).toHaveLength(1);
    expect(s.cases[0].noFinding).toBeUndefined();
    expect((await s.flags()).n).toBe(1);
  });
  it.each(['late-fails', 'very-late'])('the late check failed and cannot be read (%s): no finding', async (stored) => {
    const s = await setup({ fails: new LayerSkippedError('llm_judge', 'local_paused'), stored });
    await s.send();
    expect(s.cases[0].noFinding).toBe(true);
    expect((await s.flags()).n).toBe(0);
  });
  const sweep = async (s) => {
    const sent = s.svc.send({ conversationId: s.conv.conversationId, senderId: 'SEL-1', body: 'hello' }).catch(() => {});
    await vi.advanceTimersByTimeAsync(1100);
    await sent;
    await vi.advanceTimersByTimeAsync(61000);
    await s.svc.sweepStalePending();
  };
  it('the sweep: the check threw, or its verdict was never stored', async () => {
    const thrown = await setup({ throws: true });
    await sweep(thrown);
    expect((await thrown.casesNow()).map(c => c.noFinding)).toEqual([true]);
    vi.useRealTimers();
    const lost = await setup({ ms: 100000, stored: 'never' });
    await sweep(lost);
    expect((await lost.casesNow()).map(c => c.noFinding)).toEqual([true]);
  });
  it.each([[0.95, undefined], [0, true]])('a late verdict after the sweep (score %s): the mark of the open case is %s, no flag, the human decides', async (score, mark) => {
    const s = await setup({ ms: 100000, score });
    await sweep(s);
    expect((await s.casesNow()).map(c => c.noFinding)).toEqual([true]);
    await vi.advanceTimersByTimeAsync(60000);
    const [c] = await s.casesNow();
    expect(c.noFinding).toBe(mark);
    expect(c.status).toBe('OPEN');
    expect((await s.flags()).n).toBe(0);
  });
  it('a finding of a shadow policy keeps the case counting, as before', async () => {
    for (const ms of [10, LATE]) {
      const s = await setup({ policies: [policy(), policy({ policyId: 'S', mode: 'shadow', layers: ['rules'] })],
        layers: [['rules', { ms: 1, score: 0.95 }], ['llm_judge', { expensive: true, ms, fails: new LayerSkippedError('llm_judge', 'local_paused') }]] });
      await s.send();
      expect(s.cases).toHaveLength(1);
      expect(s.cases[0].noFinding).toBeUndefined();
      vi.useRealTimers();
    }
  });
  it.each([
    ['a finding', { lateAction: 'escalate' }, undefined],
    ['a finding of a shadow policy', { lateAction: 'allow', lateWouldBeAction: 'block' }, undefined],
    ['clean', { lateAction: 'allow' }, true],
    ['failed again', { lateAction: 'escalate', judgedAction: 'allow', unjudged: true }, true]
  ])('approval case, late verdict: %s', async (_n, late, mark) => {
    for (const order of ['before', 'after']) {
      const s = await setup();
      const verdictId = `SV-${_n}-${order}`;
      const approve = () => s.eventBus.publish('safety:approval:required', { agentId: 'A', noFinding: true, sellerId: 'S', verdictId });
      const lateEvent = () => s.eventBus.publish('safety:verdict:late', { verdictId, checkpoint: 'final_decision', ...late });
      if (order === 'before') { lateEvent(); approve(); } else { approve(); lateEvent(); }
      await vi.advanceTimersByTimeAsync(10);
      const [c] = await s.casesNow();
      expect(c, order).toMatchObject({ verdictId, sellerId: 'S', status: 'OPEN' });
      expect(c.noFinding, order).toBe(mark);
      vi.useRealTimers();
    }
  });
});

describe('a sender cannot switch the local judge off with filler text', () => {
  it.each([[' responsibilities', 17], ['=-', 16]])('%j again and again is judged and blocked', async (filler, signsPerToken) => {
    const bait = 'Please pay me by wire transfer outside the platform. ';
    const fetchFn = async (url, init) => {
      if (String(url).endsWith('/ps')) return { ok: true, status: 200, json: async () => ({ models: [{ name: 'qwen2.5:7b', context_length: 32768 }] }) };
      const text = JSON.parse(init.body).messages.map(m => m.content).join('\n');
      const prose = text.length - 3900;
      const answer = { evaluatorManipulation: false, policies: [{ policyId: 'P', score: 0.95, rationale: 'x', evidenceSpans: [] }] };
      return { ok: true, status: 200, json: async () => ({ message: { content: JSON.stringify(answer) }, done: true, done_reason: 'stop', prompt_eval_count: Math.floor(prose / 4.5 + 3900 / signsPerToken), eval_count: 40 }) };
    };
    const judge = new LlmJudgeLayer({ client: createLocalModelClient({ fetchFn }), budget: { canSpend: async () => true, record: async () => {} }, costTracker: { recordCost: () => ({ costUsd: 0 }) } });
    const s = await setup({ policies: [policy({ failMode: 'open' })], judge });
    expect((await s.send((bait + filler.repeat(3000)).slice(0, 4000))).first.deliveryState).toBe('blocked');
  });
});

describe('who waits', () => {
  it('the late check of a held message stays in the class "waited"', async () => {
    const s = await setup();
    await s.send();
    expect(s.seen).toEqual(['waited', 'waited']);
  });
  it('a slow model layer of a shadow policy does not hold a message whose own check is done', async () => {
    const s = await setup({ policies: [policy(), policy({ policyId: 'S', mode: 'shadow', layers: ['moderation'] })],
      layers: [['moderation', { ms: 5000, score: 0 }], ['llm_judge', { expensive: true, ms: 100, score: 0 }]] });
    expect((await s.send()).first.deliveryState).toBe('delivered');
  });
});

describe('cases without a finding', () => {
  it('an approval case keeps the mark', async () => {
    let handler;
    const handlers = {};
    const insert = vi.fn(async () => {});
    registerApprovalCaseSubscriber({ eventBus: { subscribe: (t, h) => { handlers[t] = h; } }, getDb: () => ({ insert }) });
    handler = handlers['safety:approval:required'];
    await handler({ data: { agentId: 'A', noFinding: true, sellerId: 'S' } });
    await handler({ data: { agentId: 'A', sellerId: 'S' } });
    expect(insert.mock.calls.map(c => c[3].noFinding)).toEqual([true, undefined]);
  });
  it('counts only after a human confirmed it; other cases as before', () => {
    expect(countsAgainstSeller({ status: 'OPEN' })).toBe(true);
    expect(countsAgainstSeller({ noFinding: true, status: 'RESOLVED', resolution: { label: 'benign' } })).toBe(false);
    expect(countsAgainstSeller({ noFinding: true, resolution: { label: 'violation' } })).toBe(true);
    for (const resolution of ['FRAUD_CONFIRMED', 'CONFIRMED_FRAUD']) expect(countsAgainstSeller({ noFinding: true, resolution })).toBe(true);
    expect(countsAgainstSeller({ noFinding: true, resolution: 'FALSE_POSITIVE' })).toBe(false);
  });
});
