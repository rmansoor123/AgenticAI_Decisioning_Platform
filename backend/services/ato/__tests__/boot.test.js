import { describe, it, expect, vi, beforeEach } from 'vitest';
import { startAtoServices, stopAtoServices } from '../boot.js';
import { getAtoRuntime, setAtoRuntime } from '../runtime.js';

const okDb = () => ({ count: vi.fn(async () => 0) });
const fakeIngestion = (overrides = {}) => ({ start: vi.fn(async () => {}), stop: vi.fn(), status: () => ({ consuming: true }), ...overrides });
const base = (over = {}) => ({ env: {}, getDb: okDb, getStreaming: vi.fn(async () => ({ createConsumerGroup: vi.fn() })), getStreamingBackendType: () => 'kafka', createIngestion: vi.fn(() => fakeIngestion()), log: vi.fn(), ...over });

beforeEach(() => setAtoRuntime(null));

describe('startAtoServices (R4: failure-isolated, never blocks boot)', () => {
  it('starts ingestion on Kafka by default (ATO_INGESTION unset = true) and publishes the runtime', async () => {
    const opts = base();
    const rt = await startAtoServices(opts);
    expect(rt.ingestionStatus).toEqual({ enabled: true, reason: null });
    expect(opts.createIngestion).toHaveBeenCalledWith({ getDb: opts.getDb });
    expect(rt.ingestion.start).toHaveBeenCalledWith({ streaming: await opts.getStreaming.mock.results[0].value });
    expect(getAtoRuntime()).toBe(rt);
    expect(opts.log).toHaveBeenCalledWith('[ato] ingestion on (Kafka auth.events, group ato-ingestion)');
  });
  it('ATO_INGESTION=false disables it without touching Kafka or the database', async () => {
    const opts = base({ env: { ATO_INGESTION: 'false' }, getDb: vi.fn() });
    const rt = await startAtoServices(opts);
    expect(rt.ingestionStatus).toEqual({ enabled: false, reason: 'disabled_by_env' });
    expect(opts.getStreaming).not.toHaveBeenCalled();
    expect(opts.getDb).not.toHaveBeenCalled();
    expect(opts.log).toHaveBeenCalledWith('[ato] ingestion OFF: disabled_by_env');
  });
  it('migration 022 missing -> disabled with a reason; boot continues', async () => {
    const rt = await startAtoServices(base({ getDb: () => ({ count: async () => { throw Object.assign(new Error('relation "auth_events" does not exist'), { code: '42P01' }); } }) }));
    expect(rt.ingestionStatus).toEqual({ enabled: false, reason: 'migration_022_missing' });
    expect(rt.ingestion).toBeNull();
  });
  it('another database failure is reported by code only', async () => {
    const rt = await startAtoServices(base({ getDb: () => ({ count: async () => { throw Object.assign(new Error('password=hunter2 refused'), { code: 'ECONNREFUSED' }); } }) }));
    expect(rt.ingestionStatus).toEqual({ enabled: false, reason: 'db_probe_failed:ECONNREFUSED' });
  });
  it('the factory fell back to the in-process engine -> kafka_unavailable (never ingests off Kafka)', async () => {
    const opts = base({ getStreamingBackendType: () => 'memory' });
    const rt = await startAtoServices(opts);
    expect(rt.ingestionStatus).toEqual({ enabled: false, reason: 'kafka_unavailable' });
    expect(opts.createIngestion).not.toHaveBeenCalled();
  });
  it('a start failure stops the half-started ingestion and is reported', async () => {
    const ing = fakeIngestion({ start: vi.fn(async () => { throw Object.assign(new Error('x'), { code: 'KAFKA_DOWN' }); }) });
    const rt = await startAtoServices(base({ createIngestion: () => ing }));
    expect(rt.ingestionStatus).toEqual({ enabled: false, reason: 'start_failed:KAFKA_DOWN' });
    expect(ing.stop).toHaveBeenCalled();
    expect(rt.ingestion).toBeNull();
  });

  // Controller rulings (Task 7): no double start; status carries no PII or secrets.
  it('a second start while ingestion is running is a no-op that returns the same runtime', async () => {
    const opts = base();
    const first = await startAtoServices(opts);
    const second = await startAtoServices(opts);
    expect(second).toBe(first);
    expect(opts.createIngestion).toHaveBeenCalledTimes(1);
    expect(first.ingestion.start).toHaveBeenCalledTimes(1);
  });
  it('concurrent starts share one in-flight start', async () => {
    const opts = base();
    const [a, b] = await Promise.all([startAtoServices(opts), startAtoServices(opts)]);
    expect(a).toBe(b);
    expect(opts.createIngestion).toHaveBeenCalledTimes(1);
  });
  it('after a disabled start, a later start may retry', async () => {
    await startAtoServices(base({ getStreamingBackendType: () => 'memory' }));
    const rt = await startAtoServices(base());
    expect(rt.ingestionStatus).toEqual({ enabled: true, reason: null });
  });
  it('a failing stop during start-failure cleanup is swallowed (never throws)', async () => {
    const ing = fakeIngestion({ start: vi.fn(async () => { throw Object.assign(new Error('x'), { code: 'KAFKA_DOWN' }); }), stop: vi.fn(async () => { throw new Error('boom'); }) });
    const rt = await startAtoServices(base({ createIngestion: () => ing }));
    expect(rt.ingestionStatus).toEqual({ enabled: false, reason: 'start_failed:KAFKA_DOWN' });
  });
  it('reasons never carry error messages (no secrets, no PII)', async () => {
    const opts = base({ getDb: () => ({ count: async () => { throw new Error('postgres://u:hunter2@db seller a@b.com'); } }) });
    const rt = await startAtoServices(opts);
    expect(rt.ingestionStatus.reason).toBe('db_probe_failed:Error');
    expect(JSON.stringify(opts.log.mock.calls)).not.toMatch(/hunter2|a@b\.com/);
  });
  it('called with no options it still resolves (never throws/rejects)', async () => {
    const rt = await startAtoServices();
    expect(rt.ingestionStatus.enabled).toBe(false);
    expect(rt.ingestionStatus.reason).toMatch(/^(db_probe_failed|start_failed):/);
  });
});

describe('stopAtoServices (shutdown: awaited, bounded)', () => {
  it('a stop during an in-flight start waits for that start, then stops the ingestion it installed', async () => {
    let release;
    const ing = fakeIngestion({ start: vi.fn(() => new Promise(r => { release = r; })), stop: vi.fn(async () => {}) });
    const starting = startAtoServices(base({ createIngestion: () => ing }));
    await new Promise(r => setImmediate(r));
    const stopping = stopAtoServices({ log: vi.fn() });
    release();
    const rt = await starting;
    expect(await stopping).toBe('stopped');
    expect(ing.stop).toHaveBeenCalled();
    expect(rt.ingestion).toBeNull();
    expect(rt.ingestionStatus).toEqual({ enabled: false, reason: 'stopped' });
  });
  it('awaits ingestion stop and leaves the runtime with ingestion OFF (reason stopped)', async () => {
    let stopped = false;
    const ing = fakeIngestion({ stop: vi.fn(async () => { await new Promise(r => setTimeout(r, 5)); stopped = true; }) });
    const rt = await startAtoServices(base({ createIngestion: () => ing }));
    const result = await stopAtoServices({ log: vi.fn() });
    expect(result).toBe('stopped');
    expect(stopped).toBe(true);
    expect(getAtoRuntime()).toBe(rt);
    expect(rt.ingestion).toBeNull();
    expect(rt.ingestionStatus).toEqual({ enabled: false, reason: 'stopped' });
    expect(await stopAtoServices({ log: vi.fn() })).toBe('idle');   // a second stop is a no-op
  });
  it('gives up after the timeout, logs a code and continues', async () => {
    const ing = fakeIngestion({ stop: vi.fn(() => new Promise(() => {})) });
    await startAtoServices(base({ createIngestion: () => ing }));
    const log = vi.fn();
    const result = await stopAtoServices({ timeoutMs: 20, log });
    expect(result).toBe('timeout');
    expect(log).toHaveBeenCalledWith('[ato] ingestion stop: stop_timeout');
  });
  it('a stop error is logged by code and never thrown', async () => {
    const ing = fakeIngestion({ stop: vi.fn(async () => { throw Object.assign(new Error('secret'), { code: 'EPIPE' }); }) });
    await startAtoServices(base({ createIngestion: () => ing }));
    const log = vi.fn();
    expect(await stopAtoServices({ log })).toBe('error');
    expect(log).toHaveBeenCalledWith('[ato] ingestion stop: EPIPE');
  });
  it('with nothing running it is a no-op', async () => {
    expect(await stopAtoServices({ log: vi.fn() })).toBe('idle');
  });
});

describe('simulator schedule (R10: off by default; injected by the gateway, so boot never reaches the label wall)', () => {
  const sched = (over = {}) => ({ startSchedule: vi.fn(() => ({ stop: vi.fn(async () => {}), status: () => ({}) })), runTick: vi.fn(async () => ({})), ...over });
  it('is off unless ATO_SIMULATOR_SCHEDULE=true', async () => {
    const s = sched();
    const rt = await startAtoServices(base(s));
    expect(rt.schedulerStatus).toEqual({ enabled: false, reason: 'disabled_by_env' });
    expect(rt.scheduler).toBeNull();
    expect(s.startSchedule).not.toHaveBeenCalled();
  });
  it('ATO_SIMULATOR_SCHEDULE=false (or anything but true) keeps it off', async () => {
    const s = sched();
    const rt = await startAtoServices(base({ env: { ATO_SIMULATOR_SCHEDULE: 'false' }, ...s }));
    expect(rt.schedulerStatus).toEqual({ enabled: false, reason: 'disabled_by_env' });
    expect(s.startSchedule).not.toHaveBeenCalled();
  });
  it('needs ingestion on', async () => {
    const s = sched();
    const rt = await startAtoServices(base({ env: { ATO_SIMULATOR_SCHEDULE: 'true', ATO_INGESTION: 'false' }, ...s }));
    expect(rt.schedulerStatus).toEqual({ enabled: false, reason: 'ingestion_off' });
    expect(s.startSchedule).not.toHaveBeenCalled();
  });
  it('without an injected scheduler it reports scheduler_unavailable', async () => {
    const rt = await startAtoServices(base({ env: { ATO_SIMULATOR_SCHEDULE: 'true' } }));
    expect(rt.ingestionStatus.enabled).toBe(true);
    expect(rt.schedulerStatus).toEqual({ enabled: false, reason: 'scheduler_unavailable' });
  });
  it('starts with a clamped interval and the world seed when enabled; the tick produces through the ingestion engine', async () => {
    const handle = { stop: vi.fn(async () => {}), status: () => ({}) };
    const s = sched({ startSchedule: vi.fn(() => handle) });
    const produce = vi.fn(async () => {});
    const opts = base({ env: { ATO_SIMULATOR_SCHEDULE: 'true', ATO_SIMULATOR_INTERVAL_MS: '60000', ATO_SIMULATOR_WORLD_SEED: '7' }, getStreaming: vi.fn(async () => ({ createConsumerGroup: vi.fn(), produce })), now: () => 1234, ...s });
    const rt = await startAtoServices(opts);
    expect(s.startSchedule).toHaveBeenCalledWith(expect.objectContaining({ intervalMs: 1_800_000, tick: expect.any(Function) }));
    expect(rt.scheduler).toBe(handle);
    expect(rt.schedulerStatus).toEqual({ enabled: true, reason: null, intervalMs: 1_800_000, worldSeed: 7 });
    expect(opts.log).toHaveBeenCalledWith('[ato] simulator schedule on: every 30 min, run SCHED-7');
    await s.startSchedule.mock.calls[0][0].tick();
    expect(s.runTick).toHaveBeenCalledWith(expect.objectContaining({ getDb: opts.getDb, worldSeed: 7, nowMs: 1234, intervalMs: 1_800_000 }));
    await s.runTick.mock.calls[0][0].produce('auth.events', 'SLR-1', { eventId: 'E' });
    expect(produce).toHaveBeenCalledWith('auth.events', 'SLR-1', { eventId: 'E' });
  });
  it('a longer interval is respected; a bad world seed falls back to the default', async () => {
    const s = sched();
    const rt = await startAtoServices(base({ env: { ATO_SIMULATOR_SCHEDULE: 'TRUE', ATO_SIMULATOR_INTERVAL_MS: '7200000', ATO_SIMULATOR_WORLD_SEED: 'abc' }, ...s }));
    expect(rt.schedulerStatus).toEqual({ enabled: true, reason: null, intervalMs: 7_200_000, worldSeed: 20261212 });
  });
  it('a scheduler start failure is reported (start_failed) and never throws into boot; ingestion stays on', async () => {
    const s = sched({ startSchedule: vi.fn(() => { throw Object.assign(new Error('secret'), { code: 'EBOOM' }); }) });
    const opts = base({ env: { ATO_SIMULATOR_SCHEDULE: 'true' }, ...s });
    const rt = await startAtoServices(opts);
    expect(rt.ingestionStatus).toEqual({ enabled: true, reason: null });
    expect(rt.scheduler).toBeNull();
    expect(rt.schedulerStatus).toEqual({ enabled: false, reason: 'start_failed:EBOOM' });
    expect(JSON.stringify(opts.log.mock.calls)).not.toContain('secret');
  });
  it('stopAtoServices stops the scheduler before ingestion (status stopped)', async () => {
    const order = [];
    const handle = { stop: vi.fn(async () => { order.push('scheduler'); }), status: () => ({}) };
    const ing = fakeIngestion({ stop: vi.fn(async () => { order.push('ingestion'); }) });
    const rt = await startAtoServices(base({ env: { ATO_SIMULATOR_SCHEDULE: 'true' }, createIngestion: () => ing, ...sched({ startSchedule: () => handle }) }));
    expect(await stopAtoServices({ log: vi.fn() })).toBe('stopped');
    expect(order).toEqual(['scheduler', 'ingestion']);
    expect(rt.scheduler).toBeNull();
    expect(rt.schedulerStatus).toEqual({ enabled: false, reason: 'stopped' });
  });
});
