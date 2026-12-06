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
