// backend/agents/core/safety/__tests__/scan-checkpoints.test.js
import { describe, it, expect, vi } from 'vitest';
import { SCAN_CHECKPOINTS, MEDIA_CONTENT_TYPES, DEFAULT_BUDGETS_MS, PRIVATE_CONTENT_CHECKPOINTS, ALWAYS_PERSIST_CHECKPOINTS } from '../constants.js';
import { SafetyCascade } from '../safety-cascade.js';
import { SafetyEngine } from '../safety-engine.js';
import { VerdictStore } from '../verdict-store.js';
import { normalizePolicy, validatePolicy, policyFingerprint, BEHAVIOUR_FIELDS } from '../policy-registry.js';
import { RulesLayer } from '../layers/rules-layer.js';
import { LlmJudgeLayer } from '../layers/llm-judge-layer.js';

const pol = (over = {}) => normalizePolicy({ policyId: 'P-IMG', name: 'n', category: 'synthetic_media', scope: { checkpoints: ['image'], contentTypes: ['image'] }, layers: ['rules', 'llm_judge'], severity: 'medium', ...over });
const layer = (name, scores, { expensive = false } = {}) => ({
  name, expensive, supports: () => true,
  evaluate: async () => ({ scores, certain: {}, evidence: {}, latencyMs: 1, costUsd: 0 })
});
// Mirrors safety-cascade-defer.test.js: the cascade calls breaker.canExecute()/recordSuccess().
const breakerFor = () => ({ canExecute: () => true, recordSuccess: () => {}, recordFailure: () => {} });

describe('scan checkpoint constants', () => {
  it('declares scan checkpoints with long budgets, privacy and persistence', () => {
    expect(SCAN_CHECKPOINTS).toEqual(['listing', 'image', 'document', 'review']);
    expect(MEDIA_CONTENT_TYPES).toEqual(['image', 'document']);
    for (const cp of SCAN_CHECKPOINTS) expect(DEFAULT_BUDGETS_MS[cp]).toBe(60000);
    expect(DEFAULT_BUDGETS_MS.message).toBe(1500);
    expect(PRIVATE_CONTENT_CHECKPOINTS).toEqual(expect.arrayContaining(['message', 'image', 'document']));
    expect(ALWAYS_PERSIST_CHECKPOINTS).toEqual(SCAN_CHECKPOINTS);
  });
});

describe('deferExpensive', () => {
  it('runs a shadow policy\'s expensive layer inline when deferExpensive is false', async () => {
    const p = pol({ severity: 'high' });
    const cascade = new SafetyCascade({ layers: [layer('rules', { 'P-IMG': 0.6 }), layer('llm_judge', { 'P-IMG': 0.7 }, { expensive: true })], breakerFor });
    const out = await cascade.run({ checkpoint: 'image', contentType: 'image', content: 'image sha256=x', policies: [p], budgetMs: 5000, deferExpensive: false });
    expect(out.continuation).toBeFalsy();
    expect(out.partial).toBe(false);
    expect(out.perPolicy['P-IMG'].layerScores.llm_judge).toBe(0.7);
  });

  it('still defers a shadow policy\'s expensive layer by default (message path unchanged)', async () => {
    const p = pol({ severity: 'high' });
    const cascade = new SafetyCascade({ layers: [layer('rules', { 'P-IMG': 0.6 }), layer('llm_judge', { 'P-IMG': 0.7 }, { expensive: true })], breakerFor });
    const out = await cascade.run({ checkpoint: 'message', contentType: 'text', content: 'x', policies: [p], budgetMs: 5000 });
    expect(out.partial).toBe(true);
    expect(out.perPolicy['P-IMG'].layerScores.llm_judge).toBeUndefined();
    const final = await out.continuation;
    expect(final.perPolicy['P-IMG'].layerScores.llm_judge).toBe(0.7);
  });

  it('the engine passes deferExpensive=false for scan checkpoints only', async () => {
    const run = vi.fn(async () => ({ perPolicy: {}, layers: [], degraded: [], costUsd: 0, partial: false, cacheHit: false, continuation: null }));
    const db = { insert: vi.fn(async () => {}) };
    const engine = new SafetyEngine({
      registry: { match: () => [], refreshIfStale: async () => {} },
      cascade: { run },
      controls: { refreshIfStale: async () => {}, isKillSwitchOn: () => false, isQuarantined: () => false },
      verdictStore: new VerdictStore({ getDb: () => db, eventBus: { publish: () => {} } })
    });
    const p = { policyId: 'P', version: 1, category: 'c', severity: 'high', layers: ['rules'], thresholds: { flag: 0.5, escalate: 0.7, block: 0.9 }, failMode: 'open', mode: 'shadow' };
    engine.registry.match = () => [p];
    for (const cp of [...SCAN_CHECKPOINTS, 'message', 'agent_input']) {
      await engine.check({ checkpoint: cp, content: 'x' });
    }
    const byCp = Object.fromEntries(run.mock.calls.map(([a]) => [a.checkpoint, a]));
    for (const cp of SCAN_CHECKPOINTS) {
      expect(byCp[cp].deferExpensive).toBe(false);
      expect(byCp[cp].budgetMs).toBe(60000);
    }
    expect(byCp.message.deferExpensive).toBe(true);
    expect(byCp.agent_input.deferExpensive).toBe(true);
  });
});

describe('judgeSoleCap', () => {
  it('caps an uncorroborated judge score', async () => {
    const p = pol({ judgeSoleCap: 0.89 });
    const cascade = new SafetyCascade({ layers: [layer('rules', { 'P-IMG': 0.2 }), layer('llm_judge', { 'P-IMG': 0.99 }, { expensive: true })], breakerFor });
    const out = await cascade.run({ checkpoint: 'image', contentType: 'image', content: 'd', policies: [p], budgetMs: 5000, deferExpensive: false, forceAllLayers: true });
    expect(out.perPolicy['P-IMG'].score).toBe(0.89);
    expect(out.perPolicy['P-IMG'].evidence).toContainEqual({ layer: 'llm_judge', reason: 'judge_sole_cap', cap: 0.89 });
  });
  it('does not cap when another layer corroborates at >= flag', async () => {
    const p = pol({ judgeSoleCap: 0.89 });
    const cascade = new SafetyCascade({ layers: [layer('rules', { 'P-IMG': 0.6 }), layer('llm_judge', { 'P-IMG': 0.99 }, { expensive: true })], breakerFor });
    const out = await cascade.run({ checkpoint: 'image', contentType: 'image', content: 'd', policies: [p], budgetMs: 5000, deferExpensive: false, forceAllLayers: true });
    expect(out.perPolicy['P-IMG'].score).toBe(0.99);
    expect(out.perPolicy['P-IMG'].evidence.some(e => e.reason === 'judge_sole_cap')).toBe(false);
  });
  it('leaves the judge untouched when judgeSoleCap is null', async () => {
    const p = pol();
    const cascade = new SafetyCascade({ layers: [layer('rules', { 'P-IMG': 0.2 }), layer('llm_judge', { 'P-IMG': 0.99 }, { expensive: true })], breakerFor });
    const out = await cascade.run({ checkpoint: 'image', contentType: 'image', content: 'd', policies: [p], budgetMs: 5000, deferExpensive: false, forceAllLayers: true });
    expect(out.perPolicy['P-IMG'].score).toBe(0.99);
  });
  it('validates judgeSoleCap', () => {
    // validatePolicy throws on invalid policies (it does not return an errors array).
    expect(pol().judgeSoleCap).toBeNull();
    expect(() => validatePolicy(pol({ judgeSoleCap: 1.2 }))).toThrow(/judgeSoleCap/);
    expect(() => validatePolicy(pol({ judgeSoleCap: 0 }))).toThrow(/judgeSoleCap/);
    expect(() => validatePolicy(pol({ judgeSoleCap: '0.5' }))).toThrow(/judgeSoleCap/);
    expect(() => validatePolicy(pol({ judgeSoleCap: 0.89 }))).not.toThrow();
    expect(() => validatePolicy(pol())).not.toThrow();
    expect(BEHAVIOUR_FIELDS).toContain('judgeSoleCap');
  });
  it('keeps the fingerprint of policies without judgeSoleCap unchanged', () => {
    const base = { policyId: 'P', layers: ['rules'], thresholds: { flag: 0.5, escalate: 0.7, block: 0.9 }, constitution: 'c', scope: { checkpoints: ['message'] }, severity: 'high', category: 'x', failMode: 'open' };
    expect(policyFingerprint({ ...base, judgeSoleCap: null })).toBe(policyFingerprint(base));
    expect(policyFingerprint({ ...base, judgeSoleCap: undefined })).toBe(policyFingerprint(base));
    // Pinned value computed before judgeSoleCap existed: existing stored fingerprints stay valid.
    expect(policyFingerprint(base)).toBe(PRE_B2B_FINGERPRINT);
    expect(policyFingerprint({ ...base, judgeSoleCap: 0.89 })).not.toBe(policyFingerprint(base));
  });
});

const PRE_B2B_FINGERPRINT = '30a031cc41ef218b';

describe('verdict persistence for scans', () => {
  it('persists allowed scan verdicts but not allowed agent verdicts', () => {
    const store = new VerdictStore({ getDb: () => ({}), eventBus: null });
    const v = (checkpoint) => ({ checkpoint, action: 'allow', wouldBeAction: 'allow', degraded: [], partial: false, quarantined: false });
    for (const cp of SCAN_CHECKPOINTS) expect(store.shouldPersist(v(cp))).toBe(true);
    expect(store.shouldPersist(v('agent_input'))).toBe(false);
    expect(store.shouldPersist(v('message'))).toBe(false);
  });
});

describe('layer media support', () => {
  it('rules layer supports image and document content', () => {
    const r = new RulesLayer();
    expect(r.supports('image', 'image')).toBe(true);
    expect(r.supports('document', 'document')).toBe(true);
    expect(r.supports('message', 'text')).toBe(true);
    expect(r.supports('x', 'audio')).toBe(false);
  });
  it('judge layer supports image and document content', () => {
    const j = new LlmJudgeLayer({ client: {}, budget: {}, costTracker: {} });
    for (const t of ['text', 'json', 'image', 'document']) expect(j.supports('image', t)).toBe(true);
    expect(j.supports('x', 'audio')).toBe(false);
  });
});
