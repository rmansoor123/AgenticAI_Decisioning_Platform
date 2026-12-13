// Unit tests for the shared ATO integration helpers (helpers/stack.js): offline, stub db and consumer.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { snapshotSafety, countTables, waitForConsumerReady, stable, parseBaselineModes, stripProductionEvidence } from './helpers/stack.js';

const stubDb = ({ policies = [], manifests = [], controls = null, counts = {} } = {}) => ({
  getAll: vi.fn(async (table) => (table === 'safety_policies' ? policies.map(data => ({ policy_id: data.policyId, data }))
    : table === 'capability_manifests' ? manifests.map(([agent_id, data]) => ({ agent_id, data })) : [])),
  getById: vi.fn(async (table, col, id) => (table === 'safety_controls' && col === 'control_id' && id === 'global' && controls ? { control_id: 'global', data: controls } : null)),
  count: vi.fn(async (t) => { if (!(t in counts)) throw new Error(`relation "${t}" does not exist`); return counts[t]; })
});

const P1 = { policyId: 'TS-B', mode: 'block', version: 2, thresholds: { flag: 0.5, block: 0.9 }, versions: [{ version: 1 }] };
const P2 = { policyId: 'TS-A', mode: 'shadow', version: 1, thresholds: { block: 0.8, flag: 0.4 } };

describe('helpers/stack.js', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('final fix (14a minor): parseBaselineModes strips CRLF, surrounding space and blank lines; sorted by policy id', () => {
    const text = 'TS-B|block\r\n\r\n  TS-A|shadow  \r\n\n\t\nTS-C|flag\r\n';
    expect(parseBaselineModes(text)).toEqual([['TS-A', 'shadow'], ['TS-B', 'block'], ['TS-C', 'flag']]);
    expect(parseBaselineModes('')).toEqual([]);
  });
  it('stripProductionEvidence removes metrics.production from TS-ATO rows only', () => {
    const rows = { 'TS-ATO-LOCK': stable({ policyId: 'TS-ATO-LOCK', metrics: { production: { samples: 3 }, offline: 1 } }), 'TS-X': stable({ policyId: 'TS-X', metrics: { production: { samples: 1 } } }) };
    const out = stripProductionEvidence(rows);
    expect(JSON.parse(out['TS-ATO-LOCK'])).toEqual({ policyId: 'TS-ATO-LOCK', metrics: { offline: 1 } });
    expect(out['TS-X']).toBe(rows['TS-X']);
  });
  it('stable() sorts keys at every depth and keeps array order', () => {
    expect(stable({ b: 1, a: { d: [2, 1], c: null } })).toBe('{"a":{"c":null,"d":[2,1]},"b":1}');
    expect(stable({ a: 1, b: 2 })).toBe(stable({ b: 2, a: 1 }));
  });

  it('snapshotSafety: full policy rows by id, modes sorted by id, full manifests, controls; independent of row and key order', async () => {
    const a = await snapshotSafety(stubDb({ policies: [P1, P2], manifests: [['PAYOUT_RISK', { mode: 'shadow', modeChangedBy: 'x' }], ['ATO_DETECTION', { mode: 'shadow' }]], controls: { killSwitch: { on: false, at: 't' }, quarantined: {} } }));
    const reordered = { ...P1, thresholds: { block: 0.9, flag: 0.5 } };
    const b = await snapshotSafety(stubDb({ policies: [P2, reordered], manifests: [['ATO_DETECTION', { mode: 'shadow' }], ['PAYOUT_RISK', { modeChangedBy: 'x', mode: 'shadow' }]], controls: { quarantined: {}, killSwitch: { at: 't', on: false } } }));
    expect(b).toEqual(a);
    expect(Object.keys(a.policies)).toEqual(['TS-A', 'TS-B']);
    expect(JSON.parse(a.policies['TS-B'])).toEqual(P1);
    expect(a.modes).toBe(JSON.stringify([['TS-A', 'shadow'], ['TS-B', 'block']]));
    expect(JSON.parse(a.manifests).map(([id]) => id)).toEqual(['ATO_DETECTION', 'PAYOUT_RISK']);
  });

  it('snapshotSafety detects a change in any policy field, any manifest field and the controls (not only modes)', async () => {
    const base = await snapshotSafety(stubDb({ policies: [P1, P2], manifests: [['ATO_DETECTION', { mode: 'shadow', modeChangedBy: 'a' }]], controls: { killSwitch: { on: false } } }));
    const policyEdit = await snapshotSafety(stubDb({ policies: [{ ...P1, thresholds: { flag: 0.5, block: 0.95 } }, P2], manifests: [['ATO_DETECTION', { mode: 'shadow', modeChangedBy: 'a' }]], controls: { killSwitch: { on: false } } }));
    expect(policyEdit.modes).toBe(base.modes);
    expect(policyEdit.policies).not.toEqual(base.policies);
    const manifestEdit = await snapshotSafety(stubDb({ policies: [P1, P2], manifests: [['ATO_DETECTION', { mode: 'shadow', modeChangedBy: 'b' }]], controls: { killSwitch: { on: false } } }));
    expect(manifestEdit.manifests).not.toBe(base.manifests);
    const controlsEdit = await snapshotSafety(stubDb({ policies: [P1, P2], manifests: [['ATO_DETECTION', { mode: 'shadow', modeChangedBy: 'a' }]], controls: { killSwitch: { on: true } } }));
    expect(controlsEdit.controls).not.toBe(base.controls);
    expect((await snapshotSafety(stubDb())).controls).toBe('null');
  });

  it('countTables returns a count per table and propagates a missing table', async () => {
    const db = stubDb({ counts: { cases: 3, payouts: 0 } });
    expect(await countTables(db, ['cases', 'payouts'])).toEqual({ cases: 3, payouts: 0 });
    await expect(countTables(db, ['cases', 'nope'])).rejects.toThrow(/does not exist/);
  });

  it('waitForConsumerReady waits for consumerReady and a Stable group with members, then settles 2 s', async () => {
    vi.useFakeTimers();
    const states = [new Error('coordinator not available'), { state: 'PreparingRebalance', members: [{}] }, { state: 'Stable', members: [] }, { state: 'Stable', members: [{}] }];
    const describeGroup = vi.fn(async () => { const s = states.shift(); if (s instanceof Error) throw s; return s; });
    let ready = false;
    const ing = { status: () => ({ consumerReady: ready }), group: { _kafkaConsumer: { describeGroup } } };
    let done = false;
    const p = waitForConsumerReady(ing, 'g', 45000).then(() => { done = true; });
    await vi.advanceTimersByTimeAsync(1000);
    expect(describeGroup).not.toHaveBeenCalled();   // not consumerReady yet: never asks Kafka
    ready = true;
    await vi.advanceTimersByTimeAsync(2000);
    expect(describeGroup).toHaveBeenCalledTimes(4);
    expect(done).toBe(false);   // the 2 s settle after Stable
    await vi.advanceTimersByTimeAsync(2000);
    await p;
    expect(done).toBe(true);
  });

  it('waitForConsumerReady throws naming the group when it never becomes Stable', async () => {
    vi.useFakeTimers();
    const ing = { status: () => ({ consumerReady: true }), group: { _kafkaConsumer: { describeGroup: async () => ({ state: 'Empty', members: [] }) } } };
    const p = waitForConsumerReady(ing, 'ato-ingestion-it2-x', 3000);
    const assertion = expect(p).rejects.toThrow(/ato-ingestion-it2-x did not become Stable within 3000 ms/);
    await vi.advanceTimersByTimeAsync(4000);
    await assertion;
  });
});
