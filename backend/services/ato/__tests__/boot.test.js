import { describe, it, expect, vi, beforeEach } from 'vitest';
import { startAtoServices, stopAtoServices } from '../boot.js';
import { getAtoRuntime, setAtoRuntime } from '../runtime.js';
import path from 'path';
import { existsSync, readFileSync } from 'fs';
import { BACKEND } from '../../../agents/core/account-security/__tests__/helpers/import-scan.js';

const okDb = () => ({ count: vi.fn(async () => 0) });
const fakeIngestion = (overrides = {}) => ({ start: vi.fn(async () => {}), stop: vi.fn(), status: () => ({ consuming: true }), ...overrides });
// ATO-3: hermetic notification and recovery loaders by default (no SMTP transport, no recovery config in unrelated tests).
const stubNotifications = async () => ({ createSellerNotifier: async () => ({ smtp: { host: 'stub', port: 0 }, drain: async () => {}, stop: () => {}, status: () => ({}) }) });
const stubRecovery = async () => ({ createRecoveryService: () => ({ status: () => ({}), releaseOrphanedHolds: async () => [] }) });
const base = (over = {}) => ({ env: {}, getDb: okDb, getStreaming: vi.fn(async () => ({ createConsumerGroup: vi.fn() })), getStreamingBackendType: () => 'kafka', createIngestion: vi.fn(() => fakeIngestion()), loadNotifications: stubNotifications, loadRecovery: stubRecovery, log: vi.fn(), ...over });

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
    // ATO-3: notifications and recovery run without ingestion (they probe their own tables), so they are switched off too here
    const opts = base({ env: { ATO_INGESTION: 'false', ATO_NOTIFICATIONS: 'false', ATO_RECOVERY: 'false' }, getDb: vi.fn() });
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

describe('scoring-config failure isolation (m8)', () => {
  it('a weights/scoring-config load error leaves ingestion OFF with a code-only reason; boot resolves', async () => {
    const opts = base({ createIngestion: undefined, loadIngestion: vi.fn(async () => { throw Object.assign(new Error('ENOENT: no such file /secret/path/ato-weights-v1.json'), { code: 'ENOENT' }); }) });
    const rt = await startAtoServices(opts);
    expect(rt.ingestionStatus).toEqual({ enabled: false, reason: 'weights_invalid:ENOENT' });
    expect(rt.ingestion).toBeNull();
    expect(getAtoRuntime()).toBe(rt);
    expect(opts.log).toHaveBeenCalledWith('[ato] ingestion OFF: weights_invalid:ENOENT');
    expect(JSON.stringify(opts.log.mock.calls)).not.toContain('/secret/path');
  });
  it('a synchronous loader throw (e.g. a schema error) is isolated too', async () => {
    const rt = await startAtoServices(base({ createIngestion: undefined, loadIngestion: () => { throw Object.assign(new Error('missing weight for ip_abuse'), { code: 'weights_schema' }); } }));
    expect(rt.ingestionStatus).toEqual({ enabled: false, reason: 'weights_invalid:weights_schema' });
  });
  it('without an injected factory the ingestion module is loaded lazily and started', async () => {
    const ing = fakeIngestion();
    const createAtoIngestion = vi.fn(() => ing);
    const opts = base({ createIngestion: undefined, loadIngestion: vi.fn(async () => ({ createAtoIngestion })) });
    const rt = await startAtoServices(opts);
    expect(rt.ingestionStatus).toEqual({ enabled: true, reason: null });
    expect(createAtoIngestion).toHaveBeenCalledWith({ getDb: opts.getDb });
    expect(rt.ingestion).toBe(ing);
  });
  it('the loader is not called when ingestion is off for another reason', async () => {
    const loadIngestion = vi.fn();
    await startAtoServices(base({ createIngestion: undefined, loadIngestion, getStreamingBackendType: () => 'memory' }));
    expect(loadIngestion).not.toHaveBeenCalled();
  });
  it('the gateway\'s static ATO imports never load the scoring config (a bad weights file cannot stop boot)', () => {
    const STATIC = /(?:\bfrom\s*|\bimport\s+)['"]([^'"]+)['"]/g;
    const reach = (entry) => {
      const seen = new Set();
      const visit = (f) => {
        if (seen.has(f) || !existsSync(f)) return;
        seen.add(f);
        if (f.endsWith('.json')) return;
        for (const [, spec] of readFileSync(f, 'utf8').matchAll(STATIC)) {
          if (!spec.startsWith('.')) continue;
          const to = path.resolve(path.dirname(f), spec);
          visit(/\.(m?js|json)$/.test(to) ? to : `${to}.js`);
        }
      };
      visit(entry);
      return seen;
    };
    const config = ['services/ato/scoring.js', 'services/ato/ingestion.js', 'agents/core/account-security/scorer.js', 'agents/core/account-security/features.js'].map(p => path.join(BACKEND, p));
    // non-vacuous: the scan does follow static imports (ingestion.js statically reaches the scoring config)
    expect([...reach(path.join(BACKEND, 'services/ato/ingestion.js'))]).toEqual(expect.arrayContaining(config.slice(0, 1)));
    for (const entry of ['services/ato/boot.js', 'services/ato/api.js', 'services/ato/recovery-api.js', 'services/ato/runtime.js', 'services/ato/simulator/scheduler.js']) {
      const r = reach(path.join(BACKEND, entry));
      expect(r.size, entry).toBeGreaterThan(entry.endsWith('runtime.js') ? 0 : 1);
      expect([...r].filter(f => config.includes(f)).map(f => path.relative(BACKEND, f)), entry).toEqual([]);
    }
    // ATO-3 (review fix 3): the statically imported API routers never load the recovery config either (lazily loaded by boot)
    const recoveryConfig = ['services/ato/settlement.js', 'services/ato/recovery/service.js'].map(p => path.join(BACKEND, p));
    expect([...reach(path.join(BACKEND, 'services/ato/recovery/service.js'))]).toEqual(expect.arrayContaining(recoveryConfig));   // non-vacuous
    for (const entry of ['services/ato/api.js', 'services/ato/recovery-api.js']) {
      expect([...reach(path.join(BACKEND, entry))].filter(f => recoveryConfig.includes(f)).map(f => path.relative(BACKEND, f)), entry).toEqual([]);
    }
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

describe('prevention start (plan ATO-2 ruling 6: failure-isolated; ingestion unaffected)', () => {
  const fakePrevention = () => ({ start: vi.fn(), stop: vi.fn(async () => {}), status: () => ({ decided: 0 }) });
  const withPrevention = (over = {}) => {
    const ing = fakeIngestion({ setPrevention: vi.fn() });
    const prev = fakePrevention();
    const createAtoPrevention = vi.fn(() => prev);
    return { ing, prev, createAtoPrevention, opts: base({ createIngestion: () => ing, loadPrevention: vi.fn(async () => ({ createAtoPrevention })), getSafetyRuntime: () => ({ registry: { get: () => null }, audit: null }), ...over }) };
  };
  it('starts with ingestion, wires it into the ingestion and reports enabled', async () => {
    const { ing, prev, createAtoPrevention, opts } = withPrevention();
    const rt = await startAtoServices(opts);
    expect(rt.preventionStatus).toEqual({ enabled: true, reason: null });
    expect(ing.setPrevention).toHaveBeenCalledWith(prev);
    expect(prev.start).toHaveBeenCalled();
    const args = createAtoPrevention.mock.calls[0][0];
    expect(args.getRegistry()).toEqual({ get: expect.any(Function) });
    expect(opts.log).toHaveBeenCalledWith('[ato] prevention on (policy modes from the registry)');
  });
  it('migration 023 missing -> prevention OFF with a reason; ingestion stays on', async () => {
    const getDb = () => ({ count: async (t) => { if (t === 'ato_actions') throw Object.assign(new Error('relation "ato_actions" does not exist'), { code: '42P01' }); return 0; } });
    const { ing, createAtoPrevention, opts } = withPrevention({ getDb });
    const rt = await startAtoServices(opts);
    expect(rt.ingestionStatus).toEqual({ enabled: true, reason: null });
    expect(rt.preventionStatus).toEqual({ enabled: false, reason: 'migration_023_missing' });
    expect(opts.log).toHaveBeenCalledWith('[ato] prevention OFF: migration_023_missing');
    expect(createAtoPrevention).not.toHaveBeenCalled();
    expect(ing.setPrevention).not.toHaveBeenCalled();
    expect(rt.ingestion).toBe(ing);
  });
  it('ATO_PREVENTION=false, a bad module and ingestion OFF are reported by code', async () => {
    expect((await startAtoServices(withPrevention({ env: { ATO_PREVENTION: 'false' } }).opts)).preventionStatus).toEqual({ enabled: false, reason: 'disabled_by_env' });
    setAtoRuntime(null);
    expect((await startAtoServices(withPrevention({ loadPrevention: async () => { throw Object.assign(new Error('/secret/x.json'), { code: 'kill_chain_config' }); } }).opts)).preventionStatus).toEqual({ enabled: false, reason: 'config_invalid:kill_chain_config' });
    setAtoRuntime(null);
    expect((await startAtoServices(withPrevention({ getStreamingBackendType: () => 'memory' }).opts)).preventionStatus).toEqual({ enabled: false, reason: 'ingestion_off' });
  });
  it('another probe failure and a start failure are reported by code only (no message)', async () => {
    const getDb = () => ({ count: async (t) => { if (t === 'ato_actions') throw Object.assign(new Error('password=hunter2'), { code: 'ECONNRESET' }); return 0; } });
    const a = withPrevention({ getDb });
    expect((await startAtoServices(a.opts)).preventionStatus).toEqual({ enabled: false, reason: 'db_probe_failed:ECONNRESET' });
    setAtoRuntime(null);
    const b = withPrevention();
    b.prev.start = vi.fn(() => { throw Object.assign(new Error('secret path'), { code: 'EPREV' }); });
    const rt = await startAtoServices(b.opts);
    expect(rt.preventionStatus).toEqual({ enabled: false, reason: 'start_failed:EPREV' });
    expect(rt.ingestionStatus).toEqual({ enabled: true, reason: null });
    expect(JSON.stringify([...a.opts.log.mock.calls, ...b.opts.log.mock.calls])).not.toMatch(/hunter2|secret/);
  });
  it('without a safety runtime it still starts (shadow fallback is the executor\'s job)', async () => {
    const { opts } = withPrevention({ getSafetyRuntime: () => null });
    const rt = await startAtoServices(opts);
    expect(rt.preventionStatus.enabled).toBe(true);
    expect(opts.log).toHaveBeenCalledWith('[ato] prevention on (no policy registry: shadow fallback, nothing is applied)');
  });
  it('stop stops ingestion, then prevention, within the shared cap', async () => {
    const { ing, prev, opts } = withPrevention();
    await startAtoServices(opts);
    expect(await stopAtoServices({ log: vi.fn() })).toBe('stopped');
    expect(ing.stop).toHaveBeenCalled();
    expect(prev.stop).toHaveBeenCalled();
    expect(getAtoRuntime().preventionStatus).toEqual({ enabled: false, reason: 'stopped' });
  });
  it('with getReviewAgent (and no injected factory) a reviewer is built; a factory failure leaves prevention on without review', async () => {
    const { createAtoPrevention, opts } = withPrevention({ getReviewAgent: () => ({ evaluateEvent: async () => null }) });
    await startAtoServices(opts);
    expect(createAtoPrevention.mock.calls[0][0].reviewer).toMatchObject({ config: expect.objectContaining({ maxPerHour: 20 }) });
    setAtoRuntime(null);
    const failing = withPrevention({ createReviewer: async () => { throw Object.assign(new Error('x'), { code: 'RV' }); } });
    const rt = await startAtoServices(failing.opts);
    expect(rt.preventionStatus.enabled).toBe(true);
    expect(failing.createAtoPrevention.mock.calls[0][0].reviewer).toBeNull();
    expect(failing.opts.log).toHaveBeenCalledWith('[ato] grey-zone review OFF: RV');
  });
  it('prevention stop gets only the budget ingestion left (one shared deadline)', async () => {
    const { ing, prev, opts } = withPrevention();
    ing.stop = vi.fn(() => new Promise(r => setTimeout(r, 40)));
    await startAtoServices(opts);
    expect(await stopAtoServices({ timeoutMs: 200, log: vi.fn() })).toBe('stopped');
    const given = prev.stop.mock.calls[0][0].timeoutMs;
    expect(given).toBeGreaterThan(0);
    expect(given).toBeLessThanOrEqual(165);
  });
  it('logs ingestion on before prevention on', async () => {
    const { opts } = withPrevention();
    await startAtoServices(opts);
    const lines = opts.log.mock.calls.map(([m]) => m);
    expect(lines.indexOf('[ato] ingestion on (Kafka auth.events, group ato-ingestion)')).toBeGreaterThanOrEqual(0);
    expect(lines.indexOf('[ato] ingestion on (Kafka auth.events, group ato-ingestion)')).toBeLessThan(lines.indexOf('[ato] prevention on (policy modes from the registry)'));
  });
  it('a prevention stop that hangs is bounded by the shared cap (timeout reported, shutdown continues)', async () => {
    const { prev, opts } = withPrevention();
    prev.stop = vi.fn(() => new Promise(() => {}));
    await startAtoServices(opts);
    const log = vi.fn();
    expect(await stopAtoServices({ timeoutMs: 20, log })).toBe('timeout');
    expect(log).toHaveBeenCalledWith('[ato] prevention stop: stop_timeout');
  });

  // Controller ruling (Task 7 re-review): production passes the REAL SafetyControls; null controls never reach the
  // executor once safety is bootstrapped, and before bootstrap the executor treats null controls as kill switch ON.
  it('wiring: getControls returns the live safety runtime\'s SafetyControls once bootstrapped, null before', async () => {
    const { getSafetyRuntime, setSafetyRuntime } = await import('../../../agents/core/safety/index.js');
    const { SafetyControls } = await import('../../../agents/core/safety/controls.js');
    const before = getSafetyRuntime();
    try {
      setSafetyRuntime(null);
      const { createAtoPrevention, opts } = withPrevention({ getSafetyRuntime });
      await startAtoServices(opts);
      const args = createAtoPrevention.mock.calls[0][0];
      expect(args.getControls()).toBeNull();   // before bootstrap: the executor forces shadow (kill_switch)
      expect(args.getRegistry()).toBeNull();
      const controls = new SafetyControls({ store: { load: async () => ({}), save: async () => {} } });
      setSafetyRuntime({ registry: { get: () => null }, audit: null, controls });
      expect(args.getControls()).toBe(controls);
      expect(args.getControls()).toBeInstanceOf(SafetyControls);
    } finally {
      setSafetyRuntime(before);
    }
  });
  it('wiring: the real prevention factory forces shadow before safety bootstrap and honours the real controls after', async () => {
    const { getSafetyRuntime, setSafetyRuntime } = await import('../../../agents/core/safety/index.js');
    const { SafetyControls } = await import('../../../agents/core/safety/controls.js');
    const { createAtoPrevention } = await import('../prevention.js');
    const before = getSafetyRuntime();
    let captured;
    try {
      setSafetyRuntime(null);
      const { opts } = withPrevention({ getSafetyRuntime, loadPrevention: async () => ({ createAtoPrevention: (a) => { captured = createAtoPrevention(a); return captured; } }) });
      await startAtoServices(opts);
      const mode = (id) => captured.executor._mode(id);
      const registry = { get: (id) => ({ policyId: id, mode: 'block', version: 1 }) };
      setSafetyRuntime({ registry, audit: null, controls: null });   // a registry but no controls: kill switch ON
      expect(mode('TS-ATO-REVOKE-SESSION')).toEqual({ mode: 'shadow', version: 1, fallback: 'kill_switch' });
      const controls = new SafetyControls({ store: { load: async () => ({}), save: async () => {} } });
      await controls.init();
      setSafetyRuntime({ registry, audit: null, controls });
      expect(mode('TS-ATO-REVOKE-SESSION')).toEqual({ mode: 'block', version: 1, fallback: null });
      setSafetyRuntime(null);
      expect(mode('TS-ATO-REVOKE-SESSION')).toEqual({ mode: 'shadow', version: null, fallback: 'registry_unavailable' });
    } finally {
      setSafetyRuntime(before);
      await stopAtoServices({ log: vi.fn() });
    }
  });
  it('wiring: the gateway passes the safety runtime getter into startAtoServices', () => {
    const src = readFileSync(path.join(BACKEND, 'gateway/server.js'), 'utf8');
    const call = src.slice(src.indexOf('await startAtoServices('), src.indexOf(')', src.indexOf('await startAtoServices(')) + 1);
    expect(call).toMatch(/\bgetSafetyRuntime\b/);
    expect(src).toMatch(/import \{[^}]*\bgetSafetyRuntime\b[^}]*\} from '\.\.\/agents\/core\/safety\/index\.js'/);
  });
});

describe('ATO-3 wiring (notifications, recovery with the injected verifier, hold backstop)', () => {
  const fakeNotifier = (order = []) => ({ smtp: { host: '127.0.0.1', port: 1025 }, drain: vi.fn(async () => { order.push('drain'); }), stop: vi.fn(() => { order.push('stop'); }), status: () => ({ sent: 0 }) });
  const fakeRecovery = () => ({ status: () => ({ opened: 0 }), releaseOrphanedHolds: vi.fn(async () => []) });
  const wired = (over = {}) => {
    const ing = fakeIngestion({ setPrevention: vi.fn(), setNotifier: vi.fn() });
    const order = [];
    const notifier = fakeNotifier(order);
    const recovery = fakeRecovery();
    const prev = { start: vi.fn(), stop: vi.fn(async () => {}), status: () => ({}), setHoldBackstop: vi.fn() };
    const createAtoPrevention = vi.fn(() => prev);
    const createRecoveryService = vi.fn(() => recovery);
    const createSellerNotifier = vi.fn(async () => notifier);
    const loadNotifications = vi.fn(async () => ({ createSellerNotifier }));
    const loadRecovery = vi.fn(async () => ({ createRecoveryService }));
    const verifier = { kind: 'simulated', verify: vi.fn() };
    const createVerifier = vi.fn(() => verifier);
    const opts = base({ createIngestion: () => ing, loadPrevention: vi.fn(async () => ({ createAtoPrevention })), loadNotifications, loadRecovery, createVerifier, getSafetyRuntime: () => ({ registry: null, audit: { record: vi.fn() }, labelStore: { add: vi.fn() } }), ...over });
    return { ing, order, notifier, recovery, prev, createAtoPrevention, createRecoveryService, createSellerNotifier, loadNotifications, loadRecovery, verifier, createVerifier, opts };
  };

  it('(a) notifications start, are logged, reach ingestion and prevention', async () => {
    const w = wired();
    const rt = await startAtoServices(w.opts);
    expect(w.opts.log).toHaveBeenCalledWith('[ato] notifications on (smtp 127.0.0.1:1025)');
    expect(rt.notificationsStatus).toEqual({ enabled: true, reason: null });
    expect(rt.notifier).toBe(w.notifier);
    expect(w.ing.setNotifier).toHaveBeenCalledWith(w.notifier);
    expect(w.createAtoPrevention.mock.calls[0][0].notifier).toBe(w.notifier);
    expect(w.createRecoveryService.mock.calls[0][0].notifier).toBe(w.notifier);
  });
  it('(b) migration 024 missing -> notifications OFF with a reason; ingestion stays on', async () => {
    const getDb = () => ({ count: async (t) => { if (t === 'seller_notifications') throw Object.assign(new Error('relation "seller_notifications" does not exist'), { code: '42P01' }); return 0; } });
    const w = wired({ getDb });
    const rt = await startAtoServices(w.opts);
    expect(rt.notificationsStatus).toEqual({ enabled: false, reason: 'migration_024_missing' });
    expect(rt.notifier).toBeNull();
    expect(rt.ingestionStatus).toEqual({ enabled: true, reason: null });
    expect(w.createSellerNotifier).not.toHaveBeenCalled();
    expect(w.ing.setNotifier).not.toHaveBeenCalled();
    expect(w.createAtoPrevention.mock.calls[0][0].notifier).toBeNull();
    expect(w.opts.log).toHaveBeenCalledWith('[ato] notifications OFF: migration_024_missing');
  });
  it('(c) ATO_NOTIFICATIONS=false -> disabled_by_env (the module is never loaded)', async () => {
    const w = wired({ env: { ATO_NOTIFICATIONS: 'false' } });
    const rt = await startAtoServices(w.opts);
    expect(rt.notificationsStatus).toEqual({ enabled: false, reason: 'disabled_by_env' });
    expect(w.loadNotifications).not.toHaveBeenCalled();
  });
  it('(d) recovery gets the injected verifier by default, null with ATO_RECOVERY_SIM_VERIFIER=false; audit and labels read live', async () => {
    const w = wired();
    const rt = await startAtoServices(w.opts);
    const args = w.createRecoveryService.mock.calls[0][0];
    expect(w.createVerifier).toHaveBeenCalledWith({ getDb: w.opts.getDb });
    expect(args.verifier).toBe(w.verifier);
    expect(args.getDb).toBe(w.opts.getDb);
    expect(args.getAudit()).toMatchObject({ record: expect.any(Function) });
    expect(args.getLabelStore()).toMatchObject({ add: expect.any(Function) });
    expect(rt.recovery).toBe(w.recovery);
    expect(rt.recoveryStatus).toEqual({ enabled: true, reason: null, verifier: 'simulated' });
    setAtoRuntime(null);
    const off = wired({ env: { ATO_RECOVERY_SIM_VERIFIER: 'false' } });
    const rt2 = await startAtoServices(off.opts);
    expect(off.createVerifier).not.toHaveBeenCalled();
    expect(off.createRecoveryService.mock.calls[0][0].verifier).toBeNull();
    expect(rt2.recoveryStatus).toEqual({ enabled: true, reason: null, verifier: 'none' });
  });
  it('(e) a recovery load failure -> start_failed:<code>; ingestion and notifications unaffected', async () => {
    const w = wired({ loadRecovery: vi.fn(async () => { throw Object.assign(new Error('/secret/ato-recovery-v1.json'), { code: 'recovery_config' }); }) });
    const rt = await startAtoServices(w.opts);
    expect(rt.recoveryStatus.reason).toMatch(/^start_failed:/);
    expect(rt.recoveryStatus).toEqual({ enabled: false, reason: 'start_failed:recovery_config' });
    expect(rt.recovery).toBeNull();
    expect(rt.ingestionStatus).toEqual({ enabled: true, reason: null });
    expect(rt.notificationsStatus.enabled).toBe(true);
    expect(JSON.stringify(w.opts.log.mock.calls)).not.toContain('/secret/');
    expect(w.prev.setHoldBackstop).not.toHaveBeenCalled();
  });
  it('(f) stopAtoServices drains then stops the notifier', async () => {
    const w = wired();
    const rt = await startAtoServices(w.opts);
    expect(await stopAtoServices({ log: vi.fn() })).toBe('stopped');
    expect(w.order).toEqual(['drain', 'stop']);
    expect(w.notifier.drain.mock.calls[0][0]).toMatchObject({ timeoutMs: expect.any(Number) });
    expect(rt.notifier).toBeNull();
    expect(rt.notificationsStatus).toEqual({ enabled: false, reason: 'stopped' });
  });
  it('(f2) with ingestion OFF the notifier still drains and stops at shutdown', async () => {
    const w = wired({ env: { ATO_INGESTION: 'false' } });
    const rt = await startAtoServices(w.opts);
    expect(rt.ingestionStatus.enabled).toBe(false);
    expect(rt.notificationsStatus.enabled).toBe(true);
    expect(rt.recoveryStatus.enabled).toBe(true);
    await stopAtoServices({ log: vi.fn() });
    expect(w.order).toEqual(['drain', 'stop']);
  });
  it('(g) the hold sweeper gets the orphaned case-hold backstop, which calls the live recovery service', async () => {
    const w = wired();
    await startAtoServices(w.opts);
    expect(w.prev.setHoldBackstop).toHaveBeenCalledTimes(1);
    const backstop = w.prev.setHoldBackstop.mock.calls[0][0];
    await backstop();
    expect(w.recovery.releaseOrphanedHolds).toHaveBeenCalledTimes(1);
  });
  it('the order is ingestion -> notifications -> prevention -> recovery', async () => {
    const w = wired();
    await startAtoServices(w.opts);
    const lines = w.opts.log.mock.calls.map(([m]) => m);
    const at = (p) => lines.findIndex(l => l.startsWith(p));
    expect(at('[ato] ingestion on')).toBeLessThan(at('[ato] notifications on'));
    expect(at('[ato] notifications on')).toBeLessThan(at('[ato] prevention on'));
    expect(at('[ato] prevention on')).toBeLessThan(at('[ato] recovery on'));
  });
  it('wiring: the gateway injects the simulated verifier and mounts the recovery API before /api/ato/security', () => {
    const src = readFileSync(path.join(BACKEND, 'gateway/server.js'), 'utf8');
    expect(src).toMatch(/import \{ createSimulatedIdentityVerifier \} from '\.\.\/services\/ato\/simulator\/identity-verifier\.js'/);
    const callStart = src.indexOf('await startAtoServices(');
    expect(src.slice(callStart, src.indexOf('\n', callStart))).toMatch(/\bcreateVerifier\b/);
    const rec = src.indexOf("app.use('/api/ato/security/recovery'");
    expect(rec).toBeGreaterThan(0);
    expect(rec).toBeLessThan(src.indexOf("app.use('/api/ato/security',"));
  });
});

// Plan ATO-4 rulings 13-14 (amendment C-F-S1): campaign detection needs ingestion and ATO_INFRA_HASH_KEY (>= 32 chars, no
// fallback); a missing or short key leaves it OFF (infra_key_missing) and setCampaigns is never called; ingestion unaffected.
describe('ATO-4 campaigns', () => {
  const KEY = 'x'.repeat(40);
  const memCounters = async () => new (await import('../../../evaluation/shared/memory-counter-store.js')).MemoryCounterStore();
  const memGraph = async () => new (await import('../../../evaluation/shared/memory-campaign-graph.js')).MemoryCampaignGraph();
  const withCampaigns = async (over = {}) => {
    const ingestion = fakeIngestion({ setCampaigns: vi.fn() });
    const counterStore = await memCounters();
    const graph = await memGraph();
    const opts = base({ env: { ATO_INFRA_HASH_KEY: KEY }, createIngestion: () => ingestion, createCounterStore: () => counterStore, createGraph: () => graph, ...over });
    return { opts, ingestion, rt: await startAtoServices(opts) };
  };
  it('(a) ATO_CAMPAIGNS=false -> disabled_by_env', async () => {
    const { rt, ingestion } = await withCampaigns({ env: { ATO_CAMPAIGNS: 'false', ATO_INFRA_HASH_KEY: KEY } });
    expect(rt.campaignsStatus).toEqual({ enabled: false, reason: 'disabled_by_env' });
    expect(ingestion.setCampaigns).not.toHaveBeenCalled();
    expect(rt.campaigns).toBeNull();
  });
  it('(b) no key, or a short key -> infra_key_missing; setCampaigns is never called; ingestion stays on', async () => {
    for (const env of [{}, { SAFETY_ADMIN_TOKEN: 'a'.repeat(64) }, { ATO_INFRA_HASH_KEY: 'short' }]) {
      setAtoRuntime(null);
      const { rt, ingestion, opts } = await withCampaigns({ env });
      expect(rt.campaignsStatus).toEqual({ enabled: false, reason: 'infra_key_missing' });
      expect(ingestion.setCampaigns).not.toHaveBeenCalled();
      expect(rt.campaigns).toBeNull();
      expect(rt.ingestionStatus).toEqual({ enabled: true, reason: null });
      expect(opts.log).toHaveBeenCalledWith('[ato] campaign detection OFF: infra_key_missing');
    }
  });
  it('(b2) ingestion off -> ingestion_off', async () => {
    const { rt } = await withCampaigns({ getStreamingBackendType: () => 'memory' });
    expect(rt.campaignsStatus).toEqual({ enabled: false, reason: 'ingestion_off' });
  });
  it('(c) with the key and injected stores: on, wired into ingestion, graph memory, key id (never the key) in status and log', async () => {
    const { rt, ingestion, opts } = await withCampaigns();
    expect(rt.campaignsStatus).toMatchObject({ enabled: true, reason: null });
    expect(rt.campaignsStatus.keyId).toMatch(/^[0-9a-f]{8}$/);
    expect(ingestion.setCampaigns).toHaveBeenCalledWith(rt.campaigns);
    expect(rt.campaigns.status()).toMatchObject({ graph: 'memory', keyId: rt.campaignsStatus.keyId });
    const logged = opts.log.mock.calls.map(c => String(c[0])).join('\n');
    expect(logged).toMatch(/\[ato\] campaign detection on/);
    expect(logged).toContain(rt.campaignsStatus.keyId);
    expect(logged).not.toContain(KEY);
    await stopAtoServices({ log: vi.fn() });
  });
  it('(d) migration 025 missing -> on with a reason (counters only), graph off', async () => {
    const getDb = () => ({ count: vi.fn(async (t) => { if (t === 'ato_campaigns') throw Object.assign(new Error('relation does not exist'), { code: '42P01' }); return 0; }) });
    const { rt } = await withCampaigns({ getDb });
    expect(rt.campaignsStatus).toMatchObject({ enabled: true, reason: 'migration_025_missing' });
    expect(rt.campaigns.status().graph).toBe('off');
    await stopAtoServices({ log: vi.fn() });
  });
  it('(d2) GRAPH_BACKEND other than neo4j and no injected graph -> graph_backend_not_neo4j (counters keep running)', async () => {
    const { rt } = await withCampaigns({ env: { ATO_INFRA_HASH_KEY: KEY, GRAPH_BACKEND: 'memory' }, createGraph: null });
    expect(rt.campaignsStatus).toMatchObject({ enabled: true, reason: 'graph_backend_not_neo4j' });
    expect(rt.campaigns.status().graph).toBe('off');
    await stopAtoServices({ log: vi.fn() });
  });
  it('(d3) a module load failure -> start_failed:<code>; ingestion unaffected', async () => {
    const { rt, ingestion } = await withCampaigns({ loadCampaigns: async () => { throw Object.assign(new Error('x'), { code: 'BAD_MOD' }); } });
    expect(rt.campaignsStatus).toEqual({ enabled: false, reason: 'start_failed:BAD_MOD' });
    expect(ingestion.setCampaigns).not.toHaveBeenCalled();
    expect(rt.ingestionStatus).toEqual({ enabled: true, reason: null });
  });
  it('(e) stopAtoServices stops the campaign service (status stopped)', async () => {
    const { rt } = await withCampaigns();
    const svc = rt.campaigns;
    const stop = vi.spyOn(svc, 'stop');
    await stopAtoServices({ log: vi.fn() });
    expect(stop).toHaveBeenCalled();
    expect(rt.campaigns).toBeNull();
    expect(rt.campaignsStatus).toEqual({ enabled: false, reason: 'stopped' });
  });
});
