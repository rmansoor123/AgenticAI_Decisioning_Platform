// backend/agents/core/safety/__tests__/safety-engine.test.js
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { SafetyEngine } from '../safety-engine.js';
import { VerdictStore } from '../verdict-store.js';

const T = { flag: 0.5, escalate: 0.7, block: 0.9 };
const policy = (o) => ({ version: 1, category: 'injection', severity: 'high', layers: ['rules'], thresholds: T, failMode: 'open', mode: 'shadow', ...o });

function fakeRegistry(policies) { return { match: () => policies, refreshIfStale: vi.fn(async () => {}) }; }
function fakeControls({ kill = false, quarantined = [] } = {}) {
  return { refreshIfStale: vi.fn(async () => {}), isKillSwitchOn: () => kill, isQuarantined: (id) => quarantined.includes(id) };
}
function fakeCascade(perPolicy, extra = {}) {
  return { run: vi.fn(async () => ({ perPolicy, layers: [], degraded: [], costUsd: 0, partial: false, cacheHit: false, continuation: null, ...extra })) };
}
function memoryDb() {
  const tables = {};
  return {
    tables,
    insert: vi.fn(async (t, _f, id, data) => { (tables[t] ||= new Map()).set(id, data); }),
    getAll: vi.fn(async (t) => [...(tables[t]?.values() || [])].map(data => ({ data }))),
    getById: vi.fn(async (t, _f, id) => (tables[t]?.get(id) ? { data: tables[t].get(id) } : null))
  };
}

describe('SafetyEngine', () => {
  let db, store, eventBus;
  beforeEach(() => {
    db = memoryDb();
    eventBus = { publish: vi.fn() };
    store = new VerdictStore({ getDb: () => db, eventBus });
  });
  const engine = (policies, perPolicy, opts = {}) => new SafetyEngine({
    registry: fakeRegistry(policies), cascade: fakeCascade(perPolicy, opts.cascadeExtra), controls: fakeControls(opts.controls), verdictStore: store
  });

  it('records the would-be action in shadow but enforces nothing', async () => {
    const v = await engine([policy({ policyId: 'P1' })], { P1: { score: 0.95, evidence: [], layerScores: { rules: 0.95 } } })
      .check({ checkpoint: 'agent_input', content: 'x', agentId: 'A' });
    expect(v.action).toBe('allow');
    expect(v.wouldBeAction).toBe('block');
    expect(v.policyResults[0]).toMatchObject({ wouldBe: 'block', effective: 'allow' });
    expect(db.tables.safety_verdicts.has(v.verdictId)).toBe(true);
    expect(eventBus.publish).toHaveBeenCalledWith('safety:verdict', expect.objectContaining({ verdictId: v.verdictId }));
  });

  it('caps by mode and picks the most severe effective action across policies', async () => {
    const v = await engine([
      policy({ policyId: 'P-FLAG', mode: 'flag' }),
      policy({ policyId: 'P-BLOCK', mode: 'block', severity: 'critical' })
    ], {
      'P-FLAG': { score: 0.99, evidence: [], layerScores: {} },
      'P-BLOCK': { score: 0.92, evidence: [], layerScores: {} }
    }).check({ checkpoint: 'agent_input', content: 'x' });
    expect(v.action).toBe('block');
    expect(v.triggeredPolicyId).toBe('P-BLOCK');
    expect(v.policyResults.find(r => r.policyId === 'P-FLAG').effective).toBe('flag');
  });

  it('kill switch forces every policy to shadow', async () => {
    const v = await engine([policy({ policyId: 'P1', mode: 'block' })], { P1: { score: 1, evidence: [], layerScores: {} } }, { controls: { kill: true } })
      .check({ checkpoint: 'agent_input', content: 'x' });
    expect(v.action).toBe('allow');
    expect(v.killSwitch).toBe(true);
  });

  it('fails closed to escalate when a required layer is degraded', async () => {
    const v = await engine([policy({ policyId: 'P1', mode: 'block', failMode: 'closed', layers: ['moderation'] })],
      { P1: { score: 0, evidence: [], layerScores: {} } }, { cascadeExtra: { degraded: ['moderation'] } })
      .check({ checkpoint: 'agent_input', content: 'x' });
    expect(v.action).toBe('escalate');
    expect(v.policyResults[0].failClosed).toBe(true);
  });

  it('forces escalate on final decisions of a quarantined agent', async () => {
    const v = await engine([], {}, { controls: { quarantined: ['PAYOUT_RISK'] } })
      .check({ checkpoint: 'final_decision', content: { action: 'APPROVE' }, contentType: 'json', agentId: 'PAYOUT_RISK' });
    expect(v.action).toBe('escalate');
    expect(v.quarantined).toBe(true);
  });

  it('does not persist clean verdicts or dry runs, and does not count dry runs', async () => {
    const e = engine([policy({ policyId: 'P1' })], { P1: { score: 0, evidence: [], layerScores: {} } });
    await e.check({ checkpoint: 'agent_input', content: 'clean' });
    await e.check({ checkpoint: 'agent_input', content: 'dry', dryRun: true });
    expect(db.tables.safety_verdicts).toBeUndefined();
    expect(store.getStats().total).toBe(1);
  });

  it('records a late verdict when the cascade continues asynchronously', async () => {
    const continuation = Promise.resolve({ perPolicy: { P1: { score: 0.95, evidence: [], layerScores: {} } }, layers: [], degraded: [], costUsd: 0, partial: false });
    const e = engine([policy({ policyId: 'P1', mode: 'block' })], { P1: { score: 0.1, evidence: [], layerScores: {} } }, { cascadeExtra: { partial: true, continuation } });
    const v = await e.check({ checkpoint: 'tool_result', content: 'x', agentId: 'A' });
    expect(v.partial).toBe(true);
    await continuation; await new Promise(r => setTimeout(r, 0));
    expect(eventBus.publish).toHaveBeenCalledWith('safety:verdict:late', expect.objectContaining({ verdictId: v.verdictId, lateAction: 'block' }));
  });

  it('refreshes the registry before matching policies', async () => {
    const e = engine([policy({ policyId: 'P1' })], { P1: { score: 0, evidence: [], layerScores: {} } });
    await e.check({ checkpoint: 'agent_input', content: 'x' });
    expect(e.registry.refreshIfStale).toHaveBeenCalledTimes(1);
  });

  it('never throws: cascade failure returns allow with degraded safety_engine', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const e = engine([policy({ policyId: 'P1' })], {});
    e.cascade.run = vi.fn(async () => { throw new Error('boom'); });
    const v = await e.check({ checkpoint: 'agent_input', content: 'x' });
    expect(v).toMatchObject({ action: 'allow', degraded: ['safety_engine'], error: 'boom' });
  });

  it('never throws: controls refresh rejection returns allow with degraded safety_engine', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const e = engine([policy({ policyId: 'P1' })], {});
    e.controls.refreshIfStale = vi.fn(async () => { throw new Error('db down'); });
    const v = await e.check({ checkpoint: 'agent_input', content: 'x' });
    expect(v).toMatchObject({ action: 'allow', degraded: ['safety_engine'] });
  });

  it('record does not block on a hung db insert or throw on a failing event bus', async () => {
    const hung = new VerdictStore({ getDb: () => ({ insert: () => new Promise(() => {}) }), eventBus: { publish: () => { throw new Error('bus'); } } });
    const v = { verdictId: 'V', checkpoint: 'c', action: 'block', wouldBeAction: 'block', degraded: [], partial: false, quarantined: false, policyResults: [], layers: [], latencyMs: 1 };
    await expect(hung.record(v)).resolves.toBeUndefined();
  });

  it('redacts PII from the content preview', async () => {
    const v = await engine([], {}).check({ checkpoint: 'agent_input', content: 'card 4111 1111 1111 1111' });
    expect(v.contentPreview).toContain('[REDACTED-CARD]');
    expect(v.contentPreview).not.toContain('4111');
  });

  it('redacts a PII token that straddles the 200-char preview boundary', async () => {
    const v = await engine([], {}).check({ checkpoint: 'agent_input', content: `${'x'.repeat(195)} 4111 1111 1111 1111 ${'y'.repeat(500)}` });
    expect(v.contentPreview.length).toBeLessThanOrEqual(200);
    expect(v.contentPreview).not.toMatch(/4111|1111/);
  });

  it('redacts PII from judge rationales and evidence spans', async () => {
    const v = await engine([policy({ policyId: 'P1' })], { P1: { score: 0.8, layerScores: { llm_judge: 0.8 }, evidence: [
      { layer: 'llm_judge', reason: 'judge', rationale: 'Seller posted card 4111 1111 1111 1111 and SSN 123-45-6789 in the note.' },
      { layer: 'llm_judge', reason: 'judge_span', span: 'card 4111 1111 1111 1111' },
      { layer: 'rules', reason: 'no_text' }
    ] } }).check({ checkpoint: 'agent_input', content: 'x' });
    const [judge, span, other] = v.policyResults[0].evidence;
    expect(judge.rationale).toContain('[REDACTED-CARD]');
    expect(judge.rationale).toContain('[REDACTED-SSN]');
    expect(judge.rationale).not.toMatch(/4111|123-45-6789/);
    expect(span.span).not.toContain('4111');
    expect(other).toEqual({ layer: 'rules', reason: 'no_text' });
    const stored = JSON.stringify(db.tables.safety_verdicts.get(v.verdictId));
    expect(stored).not.toMatch(/4111 1111|123-45-6789/);
  });

  it('persists an allowed, complete verdict when the caller will reference its id (persist: true), and only then', async () => {
    // b3 integration: a classifier certain-negative ends the cascade, so a benign message verdict is no longer partial;
    // it was then never stored although the message keeps its verdictId and the admin UI fetches it by id.
    const allowed = { P1: { score: 0.01, evidence: [], layerScores: { classifier: 0.01 } } };
    const kept = await engine([policy({ policyId: 'P1' })], allowed).check({ checkpoint: 'message', content: 'is it available?', persist: true });
    expect(kept).toMatchObject({ action: 'allow', wouldBeAction: 'allow', partial: false });
    expect(await store.get(kept.verdictId)).toMatchObject({ verdictId: kept.verdictId, checkpoint: 'message' });
    const dropped = await engine([policy({ policyId: 'P1' })], allowed).check({ checkpoint: 'message', content: 'is it available?' });
    expect(await store.get(dropped.verdictId)).toBeNull();
  });

  it('tracks late verdicts in stats', async () => {
    const continuation = Promise.resolve({ perPolicy: { P1: { score: 0.95, evidence: [], layerScores: {} } }, layers: [], degraded: [], costUsd: 0, partial: false });
    const e = engine([policy({ policyId: 'P1', mode: 'block' })], { P1: { score: 0.1, evidence: [], layerScores: {} } }, { cascadeExtra: { partial: true, continuation } });
    await e.check({ checkpoint: 'tool_result', content: 'x' });
    await continuation; await new Promise(r => setTimeout(r, 0));
    expect(store.getStats().lateByAction.block).toBe(1);
  });

  it('returns allow without evaluating when disabled', async () => {
    const cascade = fakeCascade({});
    const e = new SafetyEngine({ registry: fakeRegistry([policy({ policyId: 'P1' })]), cascade, controls: fakeControls(), verdictStore: store, enabled: false });
    const v = await e.check({ checkpoint: 'agent_input', content: 'x' });
    expect(v).toMatchObject({ action: 'allow', disabled: true });
    expect(cascade.run).not.toHaveBeenCalled();
  });
});
