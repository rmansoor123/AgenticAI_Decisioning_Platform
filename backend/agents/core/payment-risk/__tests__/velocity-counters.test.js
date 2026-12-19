import { describe, it, expect } from 'vitest';
import { VelocityCounters } from '../velocity-counters.js';
import { MemoryCounterStore } from '../../../../evaluation/shared/memory-counter-store.js';

const cfg = {
  counters: { cap: 500, ttlSlackMinutes: 60, timeoutMs: 50, maxInFlight: 2 },
  seeds: {
    device_cards: { key: 'device', member: 'card', windowMinutes: 1440, minDistinct: 5 },
    bin_small_cards: { key: 'bin', member: 'card', windowMinutes: 15, minDistinct: 3, smallAmountOnly: true }
  }
};
const k = (p, i) => `${p}_${'abcdefghijklmnop'[i % 16].repeat(24)}`;
const at = (min) => new Date(Date.parse('2026-12-10T12:00:00.000Z') + min * 60000).toISOString();

describe('VelocityCounters (plan P4 ruling 12)', () => {
  it('a device is hot at its 5th distinct card inside 24 h, not before; repeats do not count', async () => {
    const c = new VelocityCounters({ store: new MemoryCounterStore(), config: cfg });
    for (let i = 0; i < 4; i++) expect((await c.observe({ ts: at(i), keys: { device: k('pid', 0), card: k('pic', i) }, small: false })).hits).toEqual([]);
    expect((await c.observe({ ts: at(5), keys: { device: k('pid', 0), card: k('pic', 1) }, small: false })).hits).toEqual([]);
    expect((await c.observe({ ts: at(6), keys: { device: k('pid', 0), card: k('pic', 4) }, small: false })).hits).toEqual(['device_cards']);
    expect((await c.observe({ ts: at(6 + 1441), keys: { device: k('pid', 0), card: k('pic', 5) }, small: false })).hits).toEqual([]);
  });
  it('small-amount seeds only add small checkouts (others are counted, never added)', async () => {
    const c = new VelocityCounters({ store: new MemoryCounterStore(), config: cfg });
    await c.observe({ ts: at(0), keys: { bin: k('pib', 0), card: k('pic', 0) }, small: true });
    await c.observe({ ts: at(1), keys: { bin: k('pib', 0), card: k('pic', 1) }, small: false });
    await c.observe({ ts: at(2), keys: { bin: k('pib', 0), card: k('pic', 2) }, small: true });
    expect((await c.observe({ ts: at(3), keys: { bin: k('pib', 0), card: k('pic', 3) }, small: true })).hits).toEqual(['bin_small_cards']);
  });
  it('failure-soft: a slow store times out, an overloaded one answers at once, a throwing one gives a code', async () => {
    const slow = { addAndCount: () => new Promise(r => setTimeout(() => r(9), 500)), count: () => new Promise(r => setTimeout(() => r(9), 500)) };
    const c = new VelocityCounters({ store: slow, config: cfg });
    expect(await c.observe({ ts: at(0), keys: { device: k('pid', 0), card: k('pic', 0) } })).toMatchObject({ status: 'unavailable', reason: 'timeout', hits: [] });
    await c.observe({ ts: at(0), keys: { device: k('pid', 0), card: k('pic', 1) } });
    expect(await c.observe({ ts: at(0), keys: { device: k('pid', 0), card: k('pic', 2) } })).toMatchObject({ reason: 'overloaded' });
    const bad = new VelocityCounters({ store: { addAndCount: async () => { throw Object.assign(new Error('10.0.0.1'), { code: 'redis_error' }); }, count: async () => 0 }, config: cfg });
    const r = await bad.observe({ ts: at(0), keys: { device: k('pid', 0), card: k('pic', 0) } });
    expect(r).toMatchObject({ status: 'unavailable', reason: 'redis_error' });
    expect(JSON.stringify(r)).not.toMatch(/10\.0\.0\.1/);
  });
  it('status() carries counts and codes only; an unparseable ts is a code, never a store call', async () => {
    const calls = [];
    const store = { addAndCount: async (...a) => { calls.push(a); return 1; }, count: async () => 0 };
    const c = new VelocityCounters({ store, config: cfg });
    expect(await c.observe({ ts: 'not a time', keys: { device: k('pid', 0), card: k('pic', 0) } })).toMatchObject({ status: 'unavailable', reason: 'ts_invalid' });
    expect(calls).toEqual([]);
    await c.observe({ ts: at(0), keys: { device: k('pid', 0), card: k('pic', 0) } });
    expect(calls[0][0]).toBe(`device_cards:${k('pid', 0)}`);
    expect(calls[0][1]).toBe(k('pic', 0));
    expect(calls[0][3]).toEqual({ windowMs: 1440 * 60000, ttlSec: (1440 + 60) * 60, cap: 500 });
    const s = c.status();
    expect(s).toMatchObject({ countersObserved: 2, countersUnavailable: 1, countersLastFailureCode: 'ts_invalid', countersInFlight: 0 });
    expect(JSON.stringify(s)).not.toMatch(/pid_|pic_/);
  });
});
