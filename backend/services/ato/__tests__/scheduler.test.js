import { describe, it, expect, vi, afterEach } from 'vitest';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { runScheduledTick, startAtoSimulatorSchedule, SCHED_SELLERS, FIRST_TICK_MAX_EVENTS, TICK_MAX_EVENTS, MIN_INTERVAL_MS } from '../simulator/scheduler.js';
import { SCHEDULER_MIN_INTERVAL_MS } from '../constants.js';

const TOLERANCE_MS = 10 * 60e3;   // F6: benign sequences anchored in the window start up to ~6 min before liveFrom
function db12() {
  const db = fakeQueryDb();
  const m = new Map();
  for (let i = 0; i < 12; i++) m.set(`SLR-S${i}`, { data: { sellerId: `SLR-S${i}`, country: 'DE' } });
  db.tables.set('sellers', m);
  return db;
}

afterEach(() => { vi.useRealTimers(); });

describe('constants', () => {
  it('match the brief and the single-sourced boot clamp', () => {
    expect({ SCHED_SELLERS, FIRST_TICK_MAX_EVENTS, TICK_MAX_EVENTS, MIN_INTERVAL_MS }).toEqual({ SCHED_SELLERS: 10, FIRST_TICK_MAX_EVENTS: 3000, TICK_MAX_EVENTS: 500, MIN_INTERVAL_MS: 1_800_000 });
    expect(SCHEDULER_MIN_INTERVAL_MS).toBe(MIN_INTERVAL_MS);
  });
});

describe('runScheduledTick', () => {
  it('first tick provisions SCHED-<worldSeed> with history; later ticks reuse its sellers with new ids, live window only', async () => {
    const db = db12();
    const produced = [];
    const produce = async (_t, _k, v) => { produced.push(v); };
    const t1 = await runScheduledTick({ getDb: () => db, produce, worldSeed: 99, nowMs: Date.parse('2026-12-12T10:00:00.000Z') });
    expect(t1).toMatchObject({ runId: 'SCHED-99', first: true, idPrefix: 'SCHED-99-20261212T1000', produced: produced.length });
    expect(db.tables.get('seller_identities').size).toBe(SCHED_SELLERS);
    expect(produced.length).toBeGreaterThan(100);
    expect(produced[0].ts < '2026-12-06T00:00:00.000Z').toBe(true);   // backdated history (7 days)
    const n1 = produced.length;
    const identitiesAfter1 = [...db.tables.get('seller_identities').keys()].sort();

    const ticks = [];
    for (let k = 1; k <= 6; k++) {
      const nowMs = Date.parse('2026-12-12T10:00:00.000Z') + k * MIN_INTERVAL_MS;
      const from = produced.length;
      const t = await runScheduledTick({ getDb: () => db, produce, worldSeed: 99, nowMs });
      ticks.push(t);
      const liveFrom = nowMs - MIN_INTERVAL_MS;
      const batch = produced.slice(from);
      expect(t.produced).toBe(batch.length);
      expect(t.produced).toBeLessThanOrEqual(TICK_MAX_EVENTS);
      expect(batch.every(e => e.runId === 'SCHED-99' && Date.parse(e.ts) >= liveFrom - TOLERANCE_MS && Date.parse(e.ts) <= nowMs)).toBe(true);
      expect(batch.every((e, i) => i === 0 || batch[i - 1].ts <= e.ts)).toBe(true);
    }
    expect(ticks[0]).toMatchObject({ first: false, idPrefix: 'SCHED-99-20261212T1030' });
    expect([...db.tables.get('seller_identities').keys()].sort()).toEqual(identitiesAfter1);
    const ids = produced.map(e => e.eventId);
    expect(new Set(ids).size).toBe(ids.length);
    expect(new Set(produced.slice(n1).map(e => e.sellerId)).size).toBeGreaterThan(0);
    expect(produced.slice(n1).every(e => identitiesAfter1.includes(e.sellerId))).toBe(true);
    // every recorded label refers only to events that were produced (no dangling ids after the live-window filter)
    const all = new Set(ids);
    const labels = [...(db.tables.get('ato_ground_truth')?.values() || [])].map(r => r.data);
    expect(labels.every(l => l.eventIds.every(id => all.has(id)))).toBe(true);
  });

  it('refuses to provision when the free sellers run out (sellers stay in at most one uncleaned run)', async () => {
    const db = fakeQueryDb();
    const m = new Map();
    for (let i = 0; i < 5; i++) m.set(`SLR-T${i}`, { data: { sellerId: `SLR-T${i}`, country: 'DE' } });
    db.tables.set('sellers', m);
    await expect(runScheduledTick({ getDb: () => db, produce: async () => {}, worldSeed: 1, nowMs: Date.parse('2026-12-12T10:00:00.000Z') })).rejects.toMatchObject({ code: 'not_enough_sellers' });
  });
});

describe('startAtoSimulatorSchedule', () => {
  it('runs ticks, records status, and stops itself when migration 022 is missing', async () => {
    const log = vi.fn();
    const ok = startAtoSimulatorSchedule({ tick: async () => ({ idPrefix: 'P', produced: 3, campaigns: [] }), intervalMs: 1_800_000, initialDelayMs: 1e9, log });
    await ok.run();
    expect(ok.status()).toMatchObject({ enabled: true, ticks: 1, lastProduced: 3, lastError: null });
    await ok.stop();
    expect(ok.status().enabled).toBe(false);
    const bad = startAtoSimulatorSchedule({ tick: async () => { throw Object.assign(new Error('x'), { code: '42P01' }); }, intervalMs: 1_800_000, initialDelayMs: 1e9, log });
    await bad.run();
    expect(bad.status()).toMatchObject({ enabled: false, lastError: '42P01' });
    expect(log).toHaveBeenCalledWith('[ato] simulator schedule disabled: apply migration 022');
  });
  it('a failing tick is logged by code (never thrown) and the schedule keeps going', async () => {
    const log = vi.fn();
    let n = 0;
    const s = startAtoSimulatorSchedule({ tick: async () => { n++; if (n === 1) throw Object.assign(new Error('secret a@b.com'), { code: 'event_cap' }); return { idPrefix: 'P2', produced: 1, campaigns: ['phishing'] }; }, intervalMs: 1_800_000, initialDelayMs: 1e9, log });
    await expect(s.run()).resolves.toBeUndefined();
    expect(s.status()).toMatchObject({ enabled: true, lastError: 'event_cap', ticks: 0 });
    await s.run();
    expect(s.status()).toMatchObject({ enabled: true, lastError: null, ticks: 1 });
    expect(log).toHaveBeenCalledWith('[ato] simulator tick failed: event_cap');
    // m6: counts and the run id only; no attack type, campaign or label data in the gateway log
    expect(log).toHaveBeenCalledWith('[ato] simulator tick P2: 1 events');
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/a@b\.com|phishing|campaign/);
    await s.stop();
  });
  it('fires on its timers, never overlaps ticks, and stop() awaits the in-flight tick', async () => {
    vi.useFakeTimers();
    let release;
    const tick = vi.fn(() => new Promise(r => { release = () => r({ idPrefix: 'P', produced: 0, campaigns: [] }); }));
    const s = startAtoSimulatorSchedule({ tick, intervalMs: 1_800_000, initialDelayMs: 1000, log: vi.fn() });
    await vi.advanceTimersByTimeAsync(1000);
    expect(tick).toHaveBeenCalledTimes(1);
    s.run();                                      // a tick is in flight: no second one
    expect(tick).toHaveBeenCalledTimes(1);
    let stopped = false;
    const stopping = s.stop().then(() => { stopped = true; });
    await Promise.resolve();
    expect(stopped).toBe(false);
    release();
    await stopping;
    expect(stopped).toBe(true);
    await vi.advanceTimersByTimeAsync(10 * 1_800_000);
    expect(tick).toHaveBeenCalledTimes(1);        // no more ticks after stop
  });
});
