import { describe, it, expect, vi } from 'vitest';
import { ContainmentEventStore } from '../containment/containment-event-store.js';

describe('ContainmentEventStore', () => {
  it('record() resolves even when the db insert never resolves', async () => {
    const store = new ContainmentEventStore({ getDb: () => ({ insert: () => new Promise(() => {}) }) });
    const out = await Promise.race([
      store.record({ type: 'tool_denied', agentId: 'A', violation: true, reason: 'x' }),
      new Promise(r => setTimeout(() => r('timeout'), 500))
    ]);
    expect(out).not.toBe('timeout');
    expect(out.eventId).toMatch(/^CE-/);
  });

  it('warns (does not throw) when the insert rejects or throws synchronously', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const rejecting = new ContainmentEventStore({ getDb: () => ({ insert: async () => { throw new Error('db down'); } }) });
    await expect(rejecting.record({ type: 't', agentId: 'A' })).resolves.toBeTruthy();
    const sync = new ContainmentEventStore({ getDb: () => { throw new Error('no db'); } });
    await expect(sync.record({ type: 't', agentId: 'A' })).resolves.toBeTruthy();
    await new Promise(r => setTimeout(r, 10));
    expect(warn).toHaveBeenCalledWith('[safety] containment event persist failed:', 'db down');
    warn.mockRestore();
  });
});

describe('decision_uncertainty events do not pollute containment telemetry (M1 c1)', () => {
  const memDb = () => {
    const rows = [];
    return {
      rows,
      insert: async (_t, _id, _key, data) => { rows.unshift({ data }); },   // newest first, like ORDER BY created_at DESC
      getAll: vi.fn(async (_t, limit, offset) => rows.slice(offset, offset + limit))
    };
  };
  const unc = (agentId, abstain) => ({ type: 'decision_uncertainty', agentId, violation: abstain, enforced: false, reason: abstain ? 'high_semantic_entropy' : null });

  it('abstains are counted under stats.uncertainty, not as containment violations', async () => {
    const store = new ContainmentEventStore({ getDb: () => memDb() });
    await store.record({ type: 'tool_denied', agentId: 'A', violation: true, reason: 'tool_not_allowed' });
    await store.record(unc('A', true));
    await store.record(unc('B', true));
    await store.record(unc('B', false));
    // A real enforce-mode decision violation (high_semantic_entropy on a `decision` event) still counts.
    await store.record({ type: 'decision', agentId: 'C', violation: true, enforced: true, reason: 'high_semantic_entropy' });
    const s = store.getStats();
    expect(s.violations).toBe(2);
    expect(s.byReason).toEqual({ tool_not_allowed: 1, high_semantic_entropy: 1 });
    expect(s.byAgent).toEqual({ A: 1, C: 1 });
    expect(s.byType.decision_uncertainty).toBe(3);
    expect(s.uncertainty).toEqual({ events: 3, abstained: 2, byAgent: { A: 1, B: 1 } });
  });

  it('they live in their own recent ring, so they cannot push real violations out of getRecent()', async () => {
    const store = new ContainmentEventStore({ getDb: () => memDb() });
    await store.record({ type: 'tool_denied', agentId: 'A', violation: true, reason: 'tool_not_allowed' });
    for (let i = 0; i < 600; i++) await store.record(unc('A', true));
    const recent = store.getRecent(50);
    expect(recent).toHaveLength(1);
    expect(recent[0].type).toBe('tool_denied');
    const u = store.getRecent(10, { type: 'decision_uncertainty' });
    expect(u).toHaveLength(10);
    expect(u.every(e => e.type === 'decision_uncertainty')).toBe(true);
    expect(store.recentUncertainty.length).toBe(500);
  });

  it('list() excludes them unless asked for by type, and filters before applying the limit', async () => {
    const db = memDb();
    const store = new ContainmentEventStore({ getDb: () => db });
    for (let i = 0; i < 3; i++) await store.record({ type: 'tool_denied', agentId: 'A', violation: true, reason: 'tool_not_allowed' });
    for (let i = 0; i < 1200; i++) await store.record(unc('A', i % 2 === 0));   // newer than the 3 real events
    const out = await store.list({ limit: 10 });
    expect(out.map(e => e.type)).toEqual(['tool_denied', 'tool_denied', 'tool_denied']);
    expect(db.getAll.mock.calls.length).toBeGreaterThan(1);                        // paged past the uncertainty rows
    const only = await store.list({ limit: 5, type: 'decision_uncertainty' });
    expect(only).toHaveLength(5);
    expect(only.every(e => e.type === 'decision_uncertainty')).toBe(true);
  });
});
