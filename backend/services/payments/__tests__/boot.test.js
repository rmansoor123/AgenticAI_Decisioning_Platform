// R2 / R5 / ruling 7: the gateway boots whatever is missing; reasons are codes; the key is never logged.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'fs';
import { startPaymentsServices, stopPaymentsServices } from '../boot.js';
import { getPaymentsRuntime, setPaymentsRuntime } from '../runtime.js';
import { TEST_KEY } from './helpers/events.js';

const okDb = () => ({ count: vi.fn(async () => 0) });
const fakeIngestion = (over = {}) => ({ start: vi.fn(async () => {}), stop: vi.fn(async () => {}), status: () => ({ keyId: 'abcd1234' }), ...over });
const base = (over = {}) => ({ env: { PAYMENTS_HASH_KEY: TEST_KEY }, getDb: okDb, getStreaming: vi.fn(async () => ({ createConsumerGroup: vi.fn() })), getStreamingBackendType: () => 'kafka', createIngestion: vi.fn(() => fakeIngestion()), log: vi.fn(), ...over });

beforeEach(() => setPaymentsRuntime(null));

describe('startPaymentsServices', () => {
  it('starts ingestion with the key on Kafka and logs the key id only', async () => {
    const opts = base();
    const rt = await startPaymentsServices(opts);
    expect(rt.ingestionStatus).toEqual({ enabled: true, reason: null });
    expect(opts.createIngestion).toHaveBeenCalledWith({ getDb: opts.getDb, secret: TEST_KEY, riskEventsEnabled: true });
    expect(getPaymentsRuntime()).toBe(rt);
    const line = opts.log.mock.calls.at(-1)[0];
    expect(line).toBe('[payments] ingestion on (Kafka payments.checkout + payments.issuer, group payments-ingestion, key id abcd1234)');
    expect(line).not.toContain(TEST_KEY);
  });
  it.each([
    [{ env: { PAYMENTS_INGESTION: 'false', PAYMENTS_HASH_KEY: TEST_KEY } }, 'disabled_by_env'],
    [{ env: {} }, 'hash_key_missing'],
    [{ env: { PAYMENTS_HASH_KEY: 'xyz' } }, 'hash_key_invalid'],
    [{ getDb: () => ({ count: async () => { throw Object.assign(new Error('relation "pay_checkouts" does not exist'), { code: '42P01' }); } }) }, 'migration_026_missing'],
    [{ getDb: () => ({ count: async () => { throw Object.assign(new Error(`password=${TEST_KEY}`), { code: 'ECONNREFUSED' }); } }) }, 'db_probe_failed:ECONNREFUSED'],
    [{ getStreamingBackendType: () => 'memory' }, 'kafka_unavailable'],
    [{ createIngestion: null, loadIngestion: async () => { throw Object.assign(new Error('bad'), { code: 'weights_schema' }); } }, 'weights_invalid:weights_schema']
  ])('stays OFF with a code: %#', async (over, reason) => {
    const opts = base(over);
    const rt = await startPaymentsServices(opts);
    expect(rt.ingestionStatus).toEqual({ enabled: false, reason });
    expect(rt.ingestion).toBeNull();
    expect(opts.log).toHaveBeenCalledWith(`[payments] ingestion OFF: ${reason}`);
    expect(JSON.stringify(opts.log.mock.calls)).not.toContain(TEST_KEY);
  });
  it('a missing key touches neither the database nor Kafka (fail-closed before any I/O)', async () => {
    const opts = base({ env: {}, getDb: vi.fn() });
    await startPaymentsServices(opts);
    expect(opts.getDb).not.toHaveBeenCalled();
    expect(opts.getStreaming).not.toHaveBeenCalled();
  });
  it('a start failure stops the half-started ingestion and is reported by code', async () => {
    const ing = fakeIngestion({ start: vi.fn(async () => { throw Object.assign(new Error('x'), { code: 'KAFKA_DOWN' }); }) });
    const rt = await startPaymentsServices(base({ createIngestion: () => ing }));
    expect(rt.ingestionStatus).toEqual({ enabled: false, reason: 'start_failed:KAFKA_DOWN' });
    expect(ing.stop).toHaveBeenCalled();
  });
  it('PAYMENTS_RISK_EVENTS=false reaches the ingestion factory', async () => {
    const opts = base({ env: { PAYMENTS_HASH_KEY: TEST_KEY, PAYMENTS_RISK_EVENTS: 'false' } });
    await startPaymentsServices(opts);
    expect(opts.createIngestion.mock.calls[0][0].riskEventsEnabled).toBe(false);
  });
  it('a second start while running is a no-op; stop is bounded and idempotent', async () => {
    const opts = base();
    const rt = await startPaymentsServices(opts);
    expect(await startPaymentsServices(opts)).toBe(rt);
    expect(opts.createIngestion).toHaveBeenCalledTimes(1);
    expect(await stopPaymentsServices({ log: vi.fn() })).toBe('stopped');
    expect(rt.ingestionStatus).toEqual({ enabled: false, reason: 'stopped' });
    expect(await stopPaymentsServices({ log: vi.fn() })).toBe('idle');
    setPaymentsRuntime({ ingestion: fakeIngestion({ stop: () => new Promise(() => {}) }), ingestionStatus: { enabled: true, reason: null } });
    const log = vi.fn();
    expect(await stopPaymentsServices({ timeoutMs: 20, log })).toBe('timeout');
    expect(log).toHaveBeenCalledWith('[payments] ingestion stop: stop_timeout');
  });
});

describe('gateway wiring', () => {
  const server = readFileSync(new URL('../../../gateway/server.js', import.meta.url), 'utf8');
  it('starts after ATO, stops on SIGTERM, and never imports the payments simulator (label wall)', () => {
    expect(server).toContain("import { startPaymentsServices, stopPaymentsServices } from '../services/payments/boot.js';");
    expect(server).toMatch(/await startPaymentsServices\(\{ getDb: getDbOps, getStreaming: getStreamingBackend, getStreamingBackendType \}\);/);
    expect(server.indexOf('await startPaymentsServices(')).toBeGreaterThan(server.indexOf('await startAtoServices('));
    expect(server).toMatch(/await stopPaymentsServices\(\);/);
    expect(server).not.toMatch(/services\/payments\/simulator/);
  });
});
