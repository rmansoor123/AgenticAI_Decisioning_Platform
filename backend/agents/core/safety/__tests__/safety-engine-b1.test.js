import { describe, it, expect, vi } from 'vitest';
import { SafetyEngine } from '../safety-engine.js';

const policy = (id, mode) => ({ policyId: id, version: 1, mode, category: 'scam', severity: 'high', layers: ['rules'], thresholds: { flag: 0.5, escalate: 0.7, block: 0.9 }, failMode: 'open', scope: { checkpoints: ['message'] } });
function engineWith() {
  const all = { P1: policy('P1', 'shadow'), P2: policy('P2', 'draft') };
  const registry = { match: vi.fn(() => [all.P1]), get: (id) => all[id] || null, refreshIfStale: async () => {} };
  const cascade = { run: vi.fn(async () => ({ perPolicy: {}, layers: [], degraded: [], partial: false, costUsd: 0, continuation: null })) };
  const controls = { refreshIfStale: async () => {}, isKillSwitchOn: () => false, isQuarantined: () => false };
  const verdictStore = { record: vi.fn(async () => {}), recordLate: vi.fn() };
  return { engine: new SafetyEngine({ registry, cascade, controls, verdictStore }), registry, cascade };
}

describe('SafetyEngine dry-run options', () => {
  it('dry-run with policyIds evaluates exactly those policies, including drafts, with forced layers and a custom budget', async () => {
    const { engine, registry, cascade } = engineWith();
    const v = await engine.check({ checkpoint: 'message', content: 'x', dryRun: true, policyIds: ['P2', 'NOPE'], forceAllLayers: true, budgetMs: 30000 });
    expect(registry.match).not.toHaveBeenCalled();
    const args = cascade.run.mock.calls[0][0];
    expect(args.policies.map(p => p.policyId)).toEqual(['P2']);
    expect(args.forceAllLayers).toBe(true);
    expect(args.budgetMs).toBe(30000);
    expect(v.policyResults.map(r => r.policyId)).toEqual(['P2']);
  });

  it('ignores policyIds, forceAllLayers and budgetMs outside dry-run', async () => {
    const { engine, registry, cascade } = engineWith();
    await engine.check({ checkpoint: 'message', content: 'x', policyIds: ['P2'], forceAllLayers: true, budgetMs: 30000 });
    expect(registry.match).toHaveBeenCalled();
    const args = cascade.run.mock.calls[0][0];
    expect(args.forceAllLayers).toBe(false);
    expect(args.budgetMs).toBe(1500);
  });
});
