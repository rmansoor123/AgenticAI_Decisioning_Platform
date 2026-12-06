// backend/agents/core/safety/__tests__/controls.test.js
import { describe, it, expect } from 'vitest';
import { SafetyControls } from '../controls.js';

function memoryStore(initial = null) {
  let state = initial;
  return { async load() { return state ? structuredClone(state) : null; }, async save(s) { state = structuredClone(s); }, peek: () => state };
}

describe('SafetyControls', () => {
  it('defaults to kill switch off and no quarantines', async () => {
    const controls = new SafetyControls({ store: memoryStore() });
    await controls.init();
    expect(controls.isKillSwitchOn()).toBe(false);
    expect(controls.isQuarantined('A')).toBe(false);
  });

  it('persists kill switch and quarantine changes with the actor', async () => {
    const store = memoryStore();
    const controls = new SafetyControls({ store });
    await controls.init();
    await controls.setKillSwitch(true, { actor: 'alice', reason: 'false positive storm' });
    await controls.quarantine('PAYOUT_RISK', { actor: 'alice', reason: 'erratic approvals' });
    expect(store.peek().killSwitch).toMatchObject({ on: true, actor: 'alice' });
    expect(controls.isQuarantined('PAYOUT_RISK')).toBe(true);
    await controls.release('PAYOUT_RISK', { actor: 'bob' });
    expect(controls.isQuarantined('PAYOUT_RISK')).toBe(false);
  });

  it('requires an actor', async () => {
    const controls = new SafetyControls({ store: memoryStore() });
    await controls.init();
    await expect(controls.setKillSwitch(true, {})).rejects.toThrow(/actor/);
  });

  it('picks up changes made by another instance after the refresh interval', async () => {
    const store = memoryStore();
    let now = 0;
    const a = new SafetyControls({ store, refreshMs: 5000, clock: () => now });
    const b = new SafetyControls({ store, refreshMs: 5000, clock: () => now });
    await a.init(); await b.init();
    await a.setKillSwitch(true, { actor: 'alice' });
    await b.refreshIfStale();
    expect(b.isKillSwitchOn()).toBe(false);
    now = 5000;
    await b.refreshIfStale();
    expect(b.isKillSwitchOn()).toBe(true);
  });

  it('avoids lost updates: A quarantines X, B quarantines Y, final state has both', async () => {
    const store = memoryStore();
    let now = 0;
    const a = new SafetyControls({ store, refreshMs: 5000, clock: () => now });
    const b = new SafetyControls({ store, refreshMs: 5000, clock: () => now });
    await a.init(); await b.init();
    await a.quarantine('X', { actor: 'alice', reason: 'test' });
    // B starts stale, never refreshed yet
    expect(b.isQuarantined('X')).toBe(false);
    // B quarantines Y (without refresh, B would lose A's X, but with refresh it won't)
    await b.quarantine('Y', { actor: 'bob', reason: 'test' });
    // Check final stored state has both
    const finalState = store.peek();
    expect(finalState.quarantined.X).toBeDefined();
    expect(finalState.quarantined.Y).toBeDefined();
  });
});
