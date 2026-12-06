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

  it('does not persist clean verdicts or dry runs, but counts them', async () => {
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

  it('returns allow without evaluating when disabled', async () => {
    const cascade = fakeCascade({});
    const e = new SafetyEngine({ registry: fakeRegistry([policy({ policyId: 'P1' })]), cascade, controls: fakeControls(), verdictStore: store, enabled: false });
    const v = await e.check({ checkpoint: 'agent_input', content: 'x' });
    expect(v).toMatchObject({ action: 'allow', disabled: true });
    expect(cascade.run).not.toHaveBeenCalled();
  });
});
