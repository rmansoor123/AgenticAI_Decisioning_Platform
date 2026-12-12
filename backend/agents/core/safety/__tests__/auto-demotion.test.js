import { describe, it, expect, vi } from 'vitest';
import { PolicyRegistry } from '../policy-registry.js';
import { AutoDemoter, DEMOTE_ONE, startAutoDemotion } from '../auto-demotion.js';
import { APPEAL_LABEL_SOURCE } from '../label-store.js';

const now = Date.parse('2026-12-08T00:00:00Z');
const labels = (policyId, tp, fp) => [
  ...Array.from({ length: tp }, () => ({ policyId, policyVersion: 1, predicted: true, label: 'violation', createdAt: new Date(now - 3600000).toISOString() })),
  ...Array.from({ length: fp }, () => ({ policyId, policyVersion: 1, predicted: true, label: 'benign', createdAt: new Date(now - 3600000).toISOString() }))
];

function setup(policies, allLabels) {
  policies.forEach(p => { p.version ??= 1; });
  const registry = {
    list: () => policies,
    fingerprintsByVersion: () => ({ 1: 'fp', 2: 'fp2', 3: 'fp3' }),
    get: (id) => policies.find(p => p.policyId === id),
    setMode: vi.fn(async (id, mode) => ({ policyId: id, mode })),
    recordProductionEvidence: vi.fn(async () => ({}))
  };
  const labelStore = { list: vi.fn(async () => allLabels) };
  const onDemoted = vi.fn(async () => {});
  return { registry, onDemoted, labelStore, demoter: new AutoDemoter({ registry, labelStore, onDemoted, clock: () => now }) };
}

describe('AutoDemoter', () => {
  it('maps one level down', () => {
    expect(DEMOTE_ONE).toEqual({ block: 'escalate', escalate: 'flag', flag: 'shadow' });
  });

  it('demotes an enforcing policy whose precision fell below its gate with enough samples', async () => {
    const { demoter, registry, onDemoted } = setup([{ policyId: 'A', mode: 'block', promotionGates: { minPrecision: 0.9 } }], labels('A', 15, 6));
    const out = await demoter.run();
    expect(registry.setMode).toHaveBeenCalledWith('A', 'escalate', expect.objectContaining({ actor: 'auto-demotion', reason: expect.stringContaining('precision') }));
    expect(out.errors).toEqual([]);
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

  it('needs enough positives (the precision denominator), not just samples', async () => {
    const tn = Array.from({ length: 19 }, () => ({ policyId: 'A', policyVersion: 1, predicted: false, label: 'benign', createdAt: new Date(now - 3600000).toISOString() }));
    const { demoter, registry } = setup([{ policyId: 'A', mode: 'block' }], [...tn, ...labels('A', 0, 1)]);
    await demoter.run();
    expect(registry.setMode).not.toHaveBeenCalled();
  });

  it('ignores labels from a previous behaviour version and labels without a version', async () => {
    const old = labels('A', 0, 25).map(l => ({ ...l, policyVersion: 3 }));
    const none = labels('A', 0, 25).map(l => ({ ...l, policyVersion: null }));
    const { demoter, registry } = setup([{ policyId: 'A', mode: 'block', version: 4 }], [...old, ...none]);
    registry.fingerprintsByVersion = () => ({ 3: 'fp3', 4: 'fp4' });
    const out = await demoter.run();
    expect(out.refreshed).toEqual([]);
    expect(registry.setMode).not.toHaveBeenCalled();
    // mode-only change keeps the same fingerprint, so older-version labels still count
    registry.fingerprintsByVersion = () => ({ 3: 'same', 4: 'same' });
    const out2 = await demoter.run();
    expect(out2.demoted).toHaveLength(1);
  });

  it('re-reads the mode before demoting and never promotes', async () => {
    const { demoter, registry } = setup([{ policyId: 'A', mode: 'block', promotionGates: { minPrecision: 0.9 } }], labels('A', 5, 20));
    registry.get = () => ({ policyId: 'A', mode: 'flag', version: 1 });
    await demoter.run();
    expect(registry.setMode).toHaveBeenCalledWith('A', 'shadow', expect.anything());
    registry.setMode.mockClear();
    registry.get = () => ({ policyId: 'A', mode: 'shadow', version: 1 });
    await demoter.run();
    expect(registry.setMode).not.toHaveBeenCalled();
  });

  it('shares one in-flight run between overlapping callers', async () => {
    const { demoter, labelStore } = setup([{ policyId: 'A', mode: 'block' }], labels('A', 5, 20));
    const [a, b] = await Promise.all([demoter.run(), demoter.run()]);
    expect(a).toBe(b);
    expect(labelStore.list).toHaveBeenCalledTimes(1);
  });

  it('isolates per-policy errors and reports an onDemoted failure after the demotion stands', async () => {
    const { demoter, registry, onDemoted } = setup([
      { policyId: 'Bad', mode: 'block' }, { policyId: 'A', mode: 'block' }
    ], [...labels('Bad', 5, 20), ...labels('A', 5, 20)]);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    registry.recordProductionEvidence.mockRejectedValueOnce(new Error('db'));
    onDemoted.mockRejectedValueOnce(new Error('case failed'));
    const out = await demoter.run();
    expect(out.errors).toEqual([{ policyId: 'Bad', stage: 'evidence', message: 'db' }, { policyId: 'A', stage: 'onDemoted', message: 'case failed' }]);
    expect(out.demoted.map(d => d.policyId)).toEqual(['A']);
    warn.mockRestore();
  });

  it('does not re-demote within the cooldown unless enough new positives arrived', async () => {
    const recent = new Date(now - 1800000).toISOString();
    const { demoter, registry } = setup([{ policyId: 'A', mode: 'escalate', lastAutoDemotedAt: recent, updatedBy: 'ana', updatedAt: recent }], labels('A', 5, 20));
    await demoter.run();
    expect(registry.setMode).not.toHaveBeenCalled();
  });

  it('D1: a human edit after an auto-demotion does not end the cooldown (lastAutoDemotedAt, not updatedBy)', async () => {
    const recent = new Date(now - 1800000).toISOString();
    const { demoter, registry } = setup([{ policyId: 'A', mode: 'escalate', lastAutoDemotedAt: recent, updatedBy: 'human-editor', updatedAt: new Date(now - 60000).toISOString() }], labels('A', 5, 20));
    await demoter.run();
    expect(registry.setMode).not.toHaveBeenCalled();
    const old = setup([{ policyId: 'B', mode: 'escalate', lastAutoDemotedAt: new Date(now - 2 * 86_400_000).toISOString() }], labels('B', 5, 20));
    await old.demoter.run();
    expect(old.registry.setMode).toHaveBeenCalledWith('B', 'flag', expect.objectContaining({ expectedFrom: 'escalate', markAutoDemoted: true }));
  });

  it('D1: a mode changed under the lock (stale snapshot) is skipped, never promoted', async () => {
    const rows = new Map();
    const store = { loadAll: async () => [...rows.values()], load: async (id) => structuredClone(rows.get(id) || null), save: async (p) => { rows.set(p.policyId, structuredClone(p)); } };
    const r = new PolicyRegistry({ store });
    await r.init();
    await r.register({ policyId: 'R2', name: 'R', category: 'scam', scope: { checkpoints: ['message'] }, layers: ['rules'], mode: 'block' });
    // Another instance (or a human) moves it to shadow after the demoter's snapshot, just before setMode runs.
    const orig = r.setMode.bind(r);
    r.setMode = async (...args) => { rows.set('R2', { ...rows.get('R2'), mode: 'shadow' }); return orig(...args); };
    const demoter = new AutoDemoter({ registry: r, labelStore: { list: async () => labels('R2', 5, 20) }, clock: () => now });
    const out = await demoter.run();
    expect(out.demoted).toEqual([]);
    expect(out.errors).toEqual([]);
    expect(out.skipped).toEqual([expect.objectContaining({ policyId: 'R2', reason: expect.stringContaining('expected block') })]);
    expect(rows.get('R2').mode).toBe('shadow');
  });

  it('D1/C1: the demotion floor follows promotionGates.minProductionPositives', async () => {
    const { demoter, registry } = setup([{ policyId: 'A', mode: 'block', promotionGates: { minPrecision: 0.9, minProductionPositives: 30 } }], labels('A', 5, 20));
    await demoter.run();
    expect(registry.setMode).not.toHaveBeenCalled();
  });

  it('demotes a real PolicyRegistry policy and records the history entry', async () => {
    const rows = new Map();
    const store = { loadAll: async () => [...rows.values()], load: async (id) => structuredClone(rows.get(id) || null), save: async (p) => { rows.set(p.policyId, structuredClone(p)); } };
    const r = new PolicyRegistry({ store });
    await r.init();
    await r.register({ policyId: 'R1', name: 'R', category: 'scam', scope: { checkpoints: ['message'] }, layers: ['rules'], mode: 'block' });
    const ls = labels('R1', 5, 20);
    const demoter = new AutoDemoter({ registry: r, labelStore: { list: async () => ls }, clock: () => now });
    const out = await demoter.run();
    expect(out.demoted[0]).toMatchObject({ policyId: 'R1', from: 'block', to: 'escalate' });
    const p = r.get('R1');
    expect(p.mode).toBe('escalate');
    expect(p.versions.at(-1)).toMatchObject({ mode: 'block', supersededBy: 'auto-demotion', changeReason: expect.stringContaining('precision') });
    expect(p.versions).toHaveLength(1); // production evidence added no history
    expect(p.lastAutoDemotedAt).toEqual(expect.any(String));
    expect(p.metrics.production.positives).toBe(25);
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

  it('startAutoDemotion can run once after an initial delay', async () => {
    vi.useFakeTimers();
    const demoter = { run: vi.fn().mockResolvedValue({}) };
    const h = startAutoDemotion({ demoter, intervalMs: 100000, initialDelayMs: 300 });
    await vi.advanceTimersByTimeAsync(350);
    expect(demoter.run).toHaveBeenCalledTimes(1);
    h.stop();
    vi.useRealTimers();
  });
});

describe('AutoDemoter ignores appeal labels (plan e ruling 13, controller ruling E1)', () => {
  it('overturned appeals never trigger a demotion or reach production evidence', async () => {
    const appealFps = Array.from({ length: 10 }, (_, i) => ({ policyId: 'A', policyVersion: 1, predicted: true, label: 'benign', source: APPEAL_LABEL_SOURCE, verdictId: `AV${i}`, createdAt: new Date(now - 1800000).toISOString() }));
    const { demoter, registry } = setup([{ policyId: 'A', mode: 'block', promotionGates: { minPrecision: 0.9 } }], [...labels('A', 21, 0), ...appealFps]);
    const out = await demoter.run();
    expect(registry.setMode).not.toHaveBeenCalled();
    expect(out.demoted).toEqual([]);
    expect(registry.recordProductionEvidence).toHaveBeenCalledWith('A', expect.objectContaining({ samples: 21, precision: 1 }));
  });
});
