import { describe, it, expect, vi } from 'vitest';
import { AutoDemoter, DEMOTE_ONE, startAutoDemotion } from '../auto-demotion.js';

const now = Date.parse('2026-12-08T00:00:00Z');
const labels = (policyId, tp, fp) => [
  ...Array.from({ length: tp }, () => ({ policyId, predicted: true, label: 'violation', createdAt: new Date(now - 3600000).toISOString() })),
  ...Array.from({ length: fp }, () => ({ policyId, predicted: true, label: 'benign', createdAt: new Date(now - 3600000).toISOString() }))
];

function setup(policies, allLabels) {
  const registry = {
    list: () => policies,
    get: (id) => policies.find(p => p.policyId === id),
    setMode: vi.fn(async (id, mode) => ({ policyId: id, mode })),
    recordProductionEvidence: vi.fn(async () => ({}))
  };
  const labelStore = { list: vi.fn(async () => allLabels) };
  const onDemoted = vi.fn(async () => {});
  return { registry, onDemoted, demoter: new AutoDemoter({ registry, labelStore, onDemoted, clock: () => now }) };
}

describe('AutoDemoter', () => {
  it('maps one level down', () => {
    expect(DEMOTE_ONE).toEqual({ block: 'escalate', escalate: 'flag', flag: 'shadow' });
  });

  it('demotes an enforcing policy whose precision fell below its gate with enough samples', async () => {
    const { demoter, registry, onDemoted } = setup([{ policyId: 'A', mode: 'block', promotionGates: { minPrecision: 0.9 } }], labels('A', 15, 6));
    const out = await demoter.run();
    expect(registry.setMode).toHaveBeenCalledWith('A', 'escalate', expect.objectContaining({ actor: 'auto-demotion', reason: expect.stringContaining('precision') }));
    expect(out.demoted).toEqual([{ policyId: 'A', from: 'block', to: 'escalate', precision: 0.7143, samples: 21 }]);
    expect(onDemoted).toHaveBeenCalledWith(expect.objectContaining({ policyId: 'A', from: 'block', to: 'escalate' }));
  });

  it('does not demote with too few samples, good precision, or a shadow policy', async () => {
    const { demoter, registry } = setup([
      { policyId: 'Few', mode: 'flag', promotionGates: { minPrecision: 0.9 } },
      { policyId: 'Good', mode: 'flag', promotionGates: { minPrecision: 0.9 } },
      { policyId: 'Shadow', mode: 'shadow', promotionGates: { minPrecision: 0.9 } }
    ], [...labels('Few', 5, 5), ...labels('Good', 20, 1), ...labels('Shadow', 1, 30)]);
    const out = await demoter.run();
    expect(registry.setMode).not.toHaveBeenCalled();
    expect(out.refreshed.sort()).toEqual(['Few', 'Good', 'Shadow']);
    expect(registry.recordProductionEvidence).toHaveBeenCalledTimes(3);
  });

  it('startAutoDemotion runs on an interval and swallows errors', async () => {
    vi.useFakeTimers();
    const demoter = { run: vi.fn().mockRejectedValueOnce(new Error('db down')).mockResolvedValue({ refreshed: [], demoted: [] }) };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const handle = startAutoDemotion({ demoter, intervalMs: 1000 });
    await vi.advanceTimersByTimeAsync(2100);
    expect(demoter.run).toHaveBeenCalledTimes(2);
    handle.stop();
    await vi.advanceTimersByTimeAsync(5000);
    expect(demoter.run).toHaveBeenCalledTimes(2);
    vi.useRealTimers();
    warn.mockRestore();
  });
});
