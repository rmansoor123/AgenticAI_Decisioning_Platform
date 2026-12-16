// A5: the domain-neutral serial poll loop (scheduling, one tick in flight, backoff, reset, stop).
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createSerialPollLoop } from '../poll-loop.js';

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('createSerialPollLoop', () => {
  it('schedules the first tick after the interval and the next only after the tick settles', async () => {
    const tick = vi.fn(async () => {});
    const loop = createSerialPollLoop({ tick, log: () => {} });
    loop.start(100);
    expect(tick).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(99);
    expect(tick).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(tick).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(300);
    expect(tick).toHaveBeenCalledTimes(4);
    await loop.stop();
  });

  it('never runs two ticks at once: a slow tick delays the next one', async () => {
    let active = 0; let maxActive = 0; let release;
    const tick = vi.fn(() => new Promise((res) => { active++; maxActive = Math.max(maxActive, active); release = () => { active--; res(); }; }));
    const loop = createSerialPollLoop({ tick, log: () => {} });
    loop.start(10);
    await vi.advanceTimersByTimeAsync(500);   // many intervals pass while the first tick is still pending
    expect(tick).toHaveBeenCalledTimes(1);
    release();
    await vi.advanceTimersByTimeAsync(10);
    expect(tick).toHaveBeenCalledTimes(2);
    expect(maxActive).toBe(1);
    release();
    await loop.stop();
  });

  it('backs off exponentially on failure (capped), logs a code once per step, and resets on success', async () => {
    let fail = true;
    const tick = vi.fn(async () => { if (fail) throw Object.assign(new Error('x secret=1'), { code: 'ECONNRESET' }); });
    const logs = []; const errors = [];
    const loop = createSerialPollLoop({ tick, log: (m) => logs.push(m), onError: (e) => errors.push(e.code), backoff: { maxMs: 40 }, logPrefix: '[t]' });
    loop.start(10);
    await vi.advanceTimersByTimeAsync(10);   // tick 1 fails -> next in 10
    expect(loop.status()).toMatchObject({ backoffMs: 10, lastErrorCode: 'ECONNRESET' });
    await vi.advanceTimersByTimeAsync(10);   // tick 2 fails -> next in 20
    expect(loop.status().backoffMs).toBe(20);
    await vi.advanceTimersByTimeAsync(20);   // tick 3 fails -> 40
    await vi.advanceTimersByTimeAsync(40);   // tick 4 fails -> capped at 40
    expect(loop.status().backoffMs).toBe(40);
    expect(tick).toHaveBeenCalledTimes(4);
    expect(errors).toEqual(['ECONNRESET', 'ECONNRESET', 'ECONNRESET', 'ECONNRESET']);
    expect(logs).toEqual(['[t] poll failed: ECONNRESET', '[t] poll failed: ECONNRESET', '[t] poll failed: ECONNRESET']);   // 10, 20, 40: the capped repeat is not logged again
    expect(JSON.stringify(logs)).not.toContain('secret');
    fail = false;
    await vi.advanceTimersByTimeAsync(40);
    expect(loop.status()).toMatchObject({ backoffMs: 0, lastErrorCode: null });
    await vi.advanceTimersByTimeAsync(10);   // back on the plain interval
    expect(tick).toHaveBeenCalledTimes(6);
    await loop.stop();
  });

  it('stop prevents further ticks, waits for the in-flight tick, and a swallowed onError cannot kill the loop', async () => {
    let release; let finished = false;
    const tick = vi.fn(() => new Promise((res) => { release = () => { finished = true; res(); }; }));
    const loop = createSerialPollLoop({ tick, log: () => {}, onError: () => { throw new Error('bad hook'); } });
    loop.start(10);
    await vi.advanceTimersByTimeAsync(10);
    const stopped = loop.stop();
    release();
    await stopped;
    expect(finished).toBe(true);
    expect(loop.status().running).toBe(false);
    await vi.advanceTimersByTimeAsync(1000);
    expect(tick).toHaveBeenCalledTimes(1);
    const f = vi.fn(async () => { throw new Error('boom'); });
    const l2 = createSerialPollLoop({ tick: f, log: () => {}, onError: () => { throw new Error('bad hook'); } });
    l2.start(10);
    await vi.advanceTimersByTimeAsync(50);
    expect(f.mock.calls.length).toBeGreaterThan(1);
    await l2.stop();
  });

  it('start is idempotent while running and restartable after stop', async () => {
    const tick = vi.fn(async () => {});
    const loop = createSerialPollLoop({ tick, log: () => {} });
    loop.start(10); loop.start(10);
    await vi.advanceTimersByTimeAsync(10);
    expect(tick).toHaveBeenCalledTimes(1);
    await loop.stop();
    loop.start(10);
    await vi.advanceTimersByTimeAsync(10);
    expect(tick).toHaveBeenCalledTimes(2);
    await loop.stop();
  });

  it('a restart while a stopped tick is still in flight never arms a second chain (I1)', async () => {
    let active = 0; let maxActive = 0; const releases = [];
    const tick = vi.fn(() => new Promise((res) => { active++; maxActive = Math.max(maxActive, active); releases.push(() => { active--; res(); }); }));
    const loop = createSerialPollLoop({ tick, log: () => {} });
    loop.start(5);
    await vi.advanceTimersByTimeAsync(5);      // tick 1 is now pending
    const stopping = loop.stop();              // not awaited
    loop.start(5);                             // restart during the pending stop
    await vi.advanceTimersByTimeAsync(100);
    expect(tick).toHaveBeenCalledTimes(1);     // the old tick is still the only one
    releases.shift()();
    await stopping;
    for (let i = 0; i < 6; i++) { await vi.advanceTimersByTimeAsync(5); releases.splice(0).forEach(r => r()); }
    expect(tick.mock.calls.length).toBeGreaterThan(1);   // the loop carries on, as ONE chain
    expect(maxActive).toBe(1);
    await loop.stop();
  });
});
