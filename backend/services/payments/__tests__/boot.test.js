// R2 / R5 / ruling 7: the gateway boots whatever is missing; reasons are codes; the key is never logged.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'fs';
import { startPaymentsServices, stopPaymentsServices } from '../boot.js';
import { getPaymentsRuntime, setPaymentsRuntime } from '../runtime.js';
import { TEST_KEY } from './helpers/events.js';

const okDb = () => ({ count: vi.fn(async () => 0) });
const fakeIngestion = (over = {}) => ({ start: vi.fn(async () => {}), stop: vi.fn(async () => {}), status: () => ({ keyId: 'abcd1234' }), ...over });
const fakePrevention = (over = {}) => ({ start: vi.fn(), stop: vi.fn(async () => {}), status: () => ({ decided: 0 }), ...over });
const base = (over = {}) => ({ env: { PAYMENTS_HASH_KEY: TEST_KEY, PAYMENTS_CAMPAIGNS: 'false' }, getDb: okDb, getStreaming: vi.fn(async () => ({ createConsumerGroup: vi.fn() })), getStreamingBackendType: () => 'kafka', createIngestion: vi.fn(() => fakeIngestion()), loadPrevention: async () => ({ createPaymentsPrevention: () => fakePrevention() }), loadDisputes: async () => ({ startDisputes: async () => ({ status: { enabled: false, reason: 'test_stub' }, drafterStatus: { enabled: false, reason: 'disabled_by_env' }, component: null }) }), log: vi.fn(), ...over });

beforeEach(() => setPaymentsRuntime(null));

describe('startPaymentsServices', () => {
  it('starts ingestion with the key on Kafka and logs the key id only', async () => {
    const opts = base();
    const rt = await startPaymentsServices(opts);
    expect(rt.ingestionStatus).toEqual({ enabled: true, reason: null });
    expect(opts.createIngestion).toHaveBeenCalledWith({ getDb: opts.getDb, secret: TEST_KEY, riskEventsEnabled: true });
    expect(getPaymentsRuntime()).toBe(rt);
    const line = opts.log.mock.calls.map(c => c[0]).find(l => l.startsWith('[payments] ingestion'));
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
  it('starts after ATO, stops on SIGTERM, and imports only the simulated issuer decider from the payments simulator (injected; label wall)', () => {
    expect(server).toContain("import { startPaymentsServices, stopPaymentsServices } from '../services/payments/boot.js';");
    expect(server).toMatch(/await startPaymentsServices\(\{ getDb: getDbOps, getStreaming: getStreamingBackend, getStreamingBackendType, getSafetyRuntime, getAgentTrust: \(q\) => getKyaRuntime\(\)\?\.agentTrust\?\.resolve\(q\) \?\? null, agentEvidence: createAgentEvidencePort\(\{ getRuntime: getKyaRuntime \}\), createIssuerDecider: createSimulatedIssuerDecider \}\);/);
    expect(server.indexOf('await startPaymentsServices(')).toBeGreaterThan(server.indexOf('await startAtoServices('));
    expect(server).toMatch(/await stopPaymentsServices\(\);/);
    expect(server.match(/services\/payments\/simulator[^'"]*/g)).toEqual(['services/payments/simulator/issuer-decision.js']);
  });
});

describe('prevention attach (plan P2 rulings 9, 15, 20)', () => {
  const prevOpts = (over = {}) => base({ createIngestion: vi.fn(() => fakeIngestion({ setPrevention: vi.fn() })), ...over });
  it('attaches with registry, controls and audit read live from the safety runtime; logs the posture', async () => {
    const created = [];
    const runtime = { registry: { get: () => null }, controls: { isKillSwitchOn: () => false }, audit: { record: vi.fn() } };
    const opts = prevOpts({ getSafetyRuntime: () => runtime, loadPrevention: async () => ({ createPaymentsPrevention: (o) => { created.push(o); return fakePrevention(); } }) });
    const rt = await startPaymentsServices(opts);
    expect(rt.preventionStatus).toEqual({ enabled: true, reason: null });
    expect(rt.reviewStatus).toEqual({ enabled: false, reason: 'disabled_by_env' });
    expect(created[0].getRegistry()).toBe(runtime.registry);
    expect(created[0].getControls()).toBe(runtime.controls);
    expect(created[0].getAudit()).toBe(runtime.audit);
    expect(created[0].reviewer).toBeNull();
    expect(rt.ingestion.setPrevention).toHaveBeenCalledWith(rt.prevention);
    expect(opts.log).toHaveBeenCalledWith('[payments] prevention on (policy modes from the registry)');
  });
  it('no safety runtime -> shadow fallback log (nothing is executed)', async () => {
    const opts = prevOpts();
    await startPaymentsServices(opts);
    expect(opts.log).toHaveBeenCalledWith('[payments] prevention on (no policy registry: shadow fallback, nothing is executed)');
  });
  it.each([
    [{ env: { PAYMENTS_HASH_KEY: TEST_KEY, PAYMENTS_PREVENTION: 'false' } }, 'disabled_by_env'],
    [{ getDb: () => ({ count: async (t) => { if (t === 'pay_actions') throw Object.assign(new Error('relation "pay_actions" does not exist'), { code: '42P01' }); return 0; } }) }, 'migration_027_missing'],
    [{ getDb: () => ({ count: async (t) => { if (t === 'pay_holds') throw Object.assign(new Error('x'), { code: 'ECONNRESET' }); return 0; } }) }, 'db_probe_failed:ECONNRESET'],
    [{ loadPrevention: async () => { throw Object.assign(new Error('bad'), { code: 'actions_schema' }); } }, 'config_invalid:actions_schema'],
    [{ loadPrevention: async () => ({ createPaymentsPrevention: () => { throw Object.assign(new Error('x'), { code: 'EBOOT' }); } }) }, 'start_failed:EBOOT']
  ])('prevention stays OFF with a code while ingestion stays on: %#', async (over, reason) => {
    const opts = prevOpts(over);
    const rt = await startPaymentsServices(opts);
    expect(rt.ingestionStatus).toEqual({ enabled: true, reason: null });
    expect(rt.preventionStatus).toEqual({ enabled: false, reason });
    expect(rt.prevention).toBeNull();
    expect(opts.log).toHaveBeenCalledWith(`[payments] prevention OFF: ${reason}`);
  });
  it('ingestion OFF -> prevention ingestion_off (no probe, no load)', async () => {
    const loadPrevention = vi.fn();
    const rt = await startPaymentsServices(prevOpts({ env: { PAYMENTS_HASH_KEY: TEST_KEY, PAYMENTS_INGESTION: 'false' }, loadPrevention }));
    expect(rt.preventionStatus).toEqual({ enabled: false, reason: 'ingestion_off' });
    expect(loadPrevention).not.toHaveBeenCalled();
  });
  it('the agent reviewer is created only when PAYMENTS_AGENT_REVIEW is exactly true; a factory failure leaves prevention on', async () => {
    const createReviewer = vi.fn(async () => ({ enqueue: vi.fn(), stop: vi.fn(async () => {}), status: () => ({}) }));
    for (const v of [undefined, 'false', 'TRUE ', '1', 'yes']) {
      setPaymentsRuntime(null);
      await startPaymentsServices(prevOpts({ env: { PAYMENTS_HASH_KEY: TEST_KEY, ...(v === undefined ? {} : { PAYMENTS_AGENT_REVIEW: v }) }, createReviewer }));
    }
    expect(createReviewer).not.toHaveBeenCalled();
    setPaymentsRuntime(null);
    const rt = await startPaymentsServices(prevOpts({ env: { PAYMENTS_HASH_KEY: TEST_KEY, PAYMENTS_AGENT_REVIEW: 'true' }, createReviewer }));
    expect(createReviewer).toHaveBeenCalledTimes(1);
    expect(rt.reviewStatus).toEqual({ enabled: true, reason: null });
    setPaymentsRuntime(null);
    const failing = await startPaymentsServices(prevOpts({ env: { PAYMENTS_HASH_KEY: TEST_KEY, PAYMENTS_AGENT_REVIEW: 'true' }, createReviewer: async () => { throw Object.assign(new Error('x'), { code: 'ENOREDIS' }); } }));
    expect(failing.preventionStatus.enabled).toBe(true);
    expect(failing.reviewStatus).toEqual({ enabled: false, reason: 'start_failed:ENOREDIS' });
  });
  it('stop stops ingestion first, then prevention (bounded)', async () => {
    const order = [];
    const prevention = fakePrevention({ stop: vi.fn(async () => { order.push('prevention'); }) });
    const opts = prevOpts({ createIngestion: () => fakeIngestion({ setPrevention: vi.fn(), stop: vi.fn(async () => { order.push('ingestion'); }) }), loadPrevention: async () => ({ createPaymentsPrevention: () => prevention }) });
    await startPaymentsServices(opts);
    expect(await stopPaymentsServices({ log: vi.fn() })).toBe('stopped');
    expect(order).toEqual(['ingestion', 'prevention']);
  });
});

describe('prevention attach ordering and cleanup (amendments A6, A18, A19)', () => {
  it('A6: setPrevention runs before ingestion.start, the rollup timer (prevention.start) only after the start succeeded', async () => {
    const order = [];
    const ing = fakeIngestion({ setPrevention: vi.fn((p) => { order.push(p ? 'setPrevention' : 'setPrevention:null'); }), start: vi.fn(async () => { order.push('start'); }) });
    const prevention = fakePrevention({ start: vi.fn(() => { order.push('prevention.start'); }) });
    const rt = await startPaymentsServices(base({ createIngestion: () => ing, loadPrevention: async () => ({ createPaymentsPrevention: () => prevention }) }));
    expect(order).toEqual(['setPrevention', 'start', 'prevention.start']);
    expect(rt.prevention).toBe(prevention);
    expect(rt.preventionStatus).toEqual({ enabled: true, reason: null });
  });
  it('A6: an ingestion start failure stops the prepared prevention (never started) and reports ingestion_off', async () => {
    const prevention = fakePrevention();
    const ing = fakeIngestion({ setPrevention: vi.fn(), start: vi.fn(async () => { throw Object.assign(new Error('x'), { code: 'KAFKA_DOWN' }); }) });
    const rt = await startPaymentsServices(base({ createIngestion: () => ing, loadPrevention: async () => ({ createPaymentsPrevention: () => prevention }) }));
    expect(rt.ingestionStatus).toEqual({ enabled: false, reason: 'start_failed:KAFKA_DOWN' });
    expect(rt.preventionStatus).toEqual({ enabled: false, reason: 'ingestion_off' });
    expect(rt.prevention).toBeNull();
    expect(prevention.start).not.toHaveBeenCalled();
    expect(prevention.stop).toHaveBeenCalledWith({ timeoutMs: 1000 });
  });
  it('a throwing prevention.start leaves prevention OFF (start_failed), detached from ingestion and stopped; ingestion stays on', async () => {
    const ing = fakeIngestion({ setPrevention: vi.fn() });
    const prevention = fakePrevention({ start: vi.fn(() => { throw Object.assign(new Error('x'), { code: 'ETIMER' }); }) });
    const opts = base({ createIngestion: () => ing, loadPrevention: async () => ({ createPaymentsPrevention: () => prevention }) });
    const rt = await startPaymentsServices(opts);
    expect(rt.ingestionStatus).toEqual({ enabled: true, reason: null });
    expect(rt.preventionStatus).toEqual({ enabled: false, reason: 'start_failed:ETIMER' });
    expect(ing.setPrevention.mock.calls.map(c => c[0])).toEqual([prevention, null]);
    expect(prevention.stop).toHaveBeenCalled();
    expect(opts.log).toHaveBeenCalledWith('[payments] prevention OFF: start_failed:ETIMER');
  });
  it('A18: a reviewer created before a failing prevention factory is stopped (no leak)', async () => {
    const reviewer = { enqueue: vi.fn(), stop: vi.fn(async () => {}), status: () => ({}) };
    const rt = await startPaymentsServices(base({
      env: { PAYMENTS_HASH_KEY: TEST_KEY, PAYMENTS_AGENT_REVIEW: 'true' }, createIngestion: () => fakeIngestion({ setPrevention: vi.fn() }), createReviewer: async () => reviewer,
      loadPrevention: async () => ({ createPaymentsPrevention: () => { throw Object.assign(new Error('x'), { code: 'EBOOT' }); } })
    }));
    expect(rt.preventionStatus).toEqual({ enabled: false, reason: 'start_failed:EBOOT' });
    expect(reviewer.stop).toHaveBeenCalledWith({ timeoutMs: 1000 });
    expect(rt.reviewStatus).toEqual({ enabled: false, reason: 'prevention_off' });
  });
  it('stop with a hung prevention stop is bounded by the shared timeout', async () => {
    const prevention = fakePrevention({ stop: () => new Promise(() => {}) });
    await startPaymentsServices(base({ createIngestion: () => fakeIngestion({ setPrevention: vi.fn() }), loadPrevention: async () => ({ createPaymentsPrevention: () => prevention }) }));
    const log = vi.fn();
    expect(await stopPaymentsServices({ timeoutMs: 30, log })).toBe('timeout');
    expect(log).toHaveBeenCalledWith('[payments] prevention stop: stop_timeout');
    expect(getPaymentsRuntime().preventionStatus).toEqual({ enabled: false, reason: 'stopped' });
  });
});

describe('A19: the gateway boot path never statically imports the prevention modules', () => {
  const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
  const STATIC = /(?:^|\n)\s*(?:import|export)\s[^;'"]*?from\s*['"]([^'"]+)['"]|(?:^|\n)\s*import\s*['"]([^'"]+)['"]/g;
  const staticImports = (src) => [...src.matchAll(STATIC)].map(m => m[1] ?? m[2]);
  const LAZY = /(?:^|\/)(executor|prevention|actions-config)(\.js)?$/;
  function staticClosure(entry) {
    const seen = new Set();
    const visit = (url) => {
      if (seen.has(url.href)) return;
      seen.add(url.href);
      let src;
      try { src = readFileSync(url, 'utf8'); } catch { return; }
      for (const s of staticImports(src)) if (s.startsWith('.')) visit(new URL(/\.(m?js|json)$/.test(s) ? s : `${s}.js`, url));
    };
    visit(new URL(entry, import.meta.url));
    return [...seen];
  }
  it('the scanner sees the static imports (not vacuous) and boot reaches prevention.js only by dynamic import', () => {
    const boot = read('../boot.js');
    expect(staticImports(boot)).toEqual(expect.arrayContaining(['./tables.js', './constants.js', './runtime.js']));
    expect(boot).toContain("import('./prevention.js')");
    expect(staticImports(boot).filter(s => LAZY.test(s))).toEqual([]);
  });
  it('no static import closure of server.js\'s payments entries (boot, api, runtime, register-pack) reaches executor / prevention / actions-config', () => {
    const server = read('../../../gateway/server.js');
    const payments = staticImports(server).filter(s => s.includes('services/payments/'));
    expect(payments.length).toBeGreaterThanOrEqual(4);
    expect(payments.filter(s => LAZY.test(s))).toEqual([]);
    const closure = payments.flatMap(s => staticClosure(`../../../gateway/${s}`));
    expect(closure.some(h => h.endsWith('/services/payments/boot.js'))).toBe(true);
    expect(closure.filter(h => LAZY.test(h.replace(/^file:\/\//, '')) && h.includes('/services/payments/'))).toEqual([]);
  });
});
