// plan K1 Task 9 (R4, R8, R9): boot never throws; hash key first (no I/O), migration 030 probe, ingress off by default,
// Kafka optional, monitor optional, single flight; the open status never carries the key id.
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { fakeQueryDb } from '../../../evaluation/shared/memory-query-db.js';
import { startKyaServices, stopKyaServices, loadIngressConfig, checkIngressConfig } from '../boot.js';
import * as services from '../services.js';
import { CODE_RE } from '../constants.js';
import { getKyaRuntime, setKyaRuntime } from '../runtime.js';
import { resolveIngressOrigin } from '../origin.js';
import { KYA_TABLES, KYA_K2_TABLES } from '../tables.js';
import { KYA_K3_TABLES } from '../k3-tables.js';
import { HIJACK_CONFIG } from '../hijack.js';
import { pageIdFor, newRequestId, verificationIdFor, checkoutIdFor } from '../ids.js';
import { KYA_PACK } from '../policies/kya-pack.js';
import { normalizePolicy } from '../../../agents/core/safety/policy-registry.js';
import { AGENT_SAFETY_POLICIES } from '../../../agents/core/safety/policies/agent-safety-pack.js';
import { createKeyedHasher } from '../../../agents/core/agent-identity/hashing.js';
import { ingressStatus } from '../ingress.js';
import { whitelist, componentStatus, CORE_STATUS_KEYS, INGRESS_STATUS_KEYS, MONITOR_STATUS_KEYS, CORE_STATUS_WITHHELD } from '../status-view.js';

const KEY = 'ab'.repeat(32);
const base = (over = {}) => ({ env: { KYA_HASH_KEY: KEY, ...over.env }, getDb: over.getDb ?? (() => fakeQueryDb()), getStreaming: async () => over.streaming ?? null, getStreamingBackendType: () => over.backend ?? 'memory', getRedis: () => null, isRedisAvailable: () => false, log: over.log ?? (() => {}), createPageScore: () => ({ pageScore: async () => { throw Object.assign(new Error('no lab in tests'), { code: 'unreachable' }); } }) });
beforeEach(() => setKyaRuntime(null));

describe('startKyaServices', () => {
  it('no hash key -> OFF hash_key_missing before any database call', async () => {
    const db = { getById: vi.fn(), count: vi.fn(), query: vi.fn() };
    const rt = await startKyaServices({ ...base({ getDb: () => db }), env: {} });
    expect(rt.coreStatus).toEqual({ enabled: false, reason: 'hash_key_missing' });
    for (const call of Object.values(db)) expect(call).not.toHaveBeenCalled();
    expect(rt.verifier).toBeNull();
  });
  it('a malformed key is hash_key_invalid; the key never reaches a log line', async () => {
    const lines = [];
    const rt = await startKyaServices({ ...base({ log: (m) => lines.push(m) }), env: { KYA_HASH_KEY: 'xyz' } });
    expect(rt.coreStatus.reason).toBe('hash_key_invalid');
    setKyaRuntime(null);
    await startKyaServices(base({ log: (m) => lines.push(m) }));
    expect(lines.join('\n')).not.toContain(KEY);
  });
  it('migration 030 missing -> OFF migration_030_missing (the gateway keeps booting)', async () => {
    const db = { getById: async (t) => { throw Object.assign(new Error(`relation "${t}" does not exist`), { code: '42P01' }); } };
    const rt = await startKyaServices(base({ getDb: () => db }));
    expect(rt.coreStatus).toEqual({ enabled: false, reason: 'migration_030_missing' });
    expect(rt.ingressStatus.reason).toBe('core_off');
  });
  it('another DB error is db_probe_failed:<code>', async () => {
    const rt = await startKyaServices(base({ getDb: () => ({ getById: async () => { throw Object.assign(new Error('x'), { code: 'ECONNREFUSED' }); } }) }));
    expect(rt.coreStatus.reason).toBe('db_probe_failed:ECONNREFUSED');
  });
  it('core on; ingress OFF unless KYA_INGRESS_ENABLED is exactly "true"; no Kafka -> monitor kafka_unavailable', async () => {
    const rt = await startKyaServices(base());
    expect(rt.coreStatus.enabled).toBe(true);
    expect(rt.ingressStatus).toEqual({ enabled: false, reason: 'disabled_by_env' });
    expect(rt.monitorStatus.reason).toBe('kafka_unavailable');
    expect(rt.verifier).toBeTruthy();
    setKyaRuntime(null);
    expect((await startKyaServices({ ...base(), env: { KYA_HASH_KEY: KEY, KYA_INGRESS_ENABLED: 'TRUE' } })).ingressStatus.enabled).toBe(false);
    setKyaRuntime(null);
    expect((await startKyaServices({ ...base(), env: { KYA_HASH_KEY: KEY, KYA_INGRESS_ENABLED: 'true' } })).ingressStatus.enabled).toBe(true);
  });
  it('Kafka present -> the monitor starts (KYA_STREAM_MONITOR=false keeps it off); stop is bounded', async () => {
    const groups = [];
    const streaming = { createConsumerGroup: (g, t) => { groups.push(`${g}:${t}`); return { poll: () => [] }; }, produce: async () => {} };
    const rt = await startKyaServices(base({ streaming, backend: 'kafka' }));
    expect(rt.monitorStatus).toEqual({ enabled: true, reason: null });
    expect(groups).toEqual(['kya-ingestion:kya.requests', 'kya-ingestion:kya.registry', 'kya-ingestion:payments.issuer']);
    expect(await stopKyaServices({ timeoutMs: 500 })).toBe('stopped');
    setKyaRuntime(null);
    expect((await startKyaServices({ ...base({ streaming, backend: 'kafka' }), env: { KYA_HASH_KEY: KEY, KYA_STREAM_MONITOR: 'false' } })).monitorStatus.reason).toBe('disabled_by_env');
  });
  it('a bad services module is config_invalid:<code>, never a throw; a bad origin is config_invalid:origin', async () => {
    const rt = await startKyaServices({ ...base(), loadServices: async () => { throw Object.assign(new Error('x'), { code: 'ERR_MODULE_NOT_FOUND' }); } });
    expect(rt.coreStatus.reason).toBe('config_invalid:ERR_MODULE_NOT_FOUND');
    setKyaRuntime(null);
    expect((await startKyaServices({ ...base(), env: { KYA_HASH_KEY: KEY, KYA_INGRESS_ORIGIN: 'javascript:alert(1)' } })).coreStatus.reason).toBe('config_invalid:origin');
  });
  it('a second start returns the running runtime (single flight)', async () => {
    const [a, b] = await Promise.all([startKyaServices(base()), startKyaServices(base())]);
    expect(a).toBe(b);
  });
});

const KEY_ID = createKeyedHasher(KEY).keyId;
const never = () => new Promise(() => {});
const fail = (code) => { throw Object.assign(new Error(`detail ${KEY}`), { code }); };
const quietGroup = () => ({ poll: () => [] });
const kafka = (over = {}) => ({ createConsumerGroup: quietGroup, produce: async () => {}, ...over });
const kafkaBase = (streaming = kafka(), over = {}) => ({ ...base({ streaming, backend: 'kafka' }), ...over });
/** Every part that was not started is null, and each status states a code. */
const expectOff = (rt, reason) => {
  expect(rt.coreStatus).toEqual({ enabled: false, reason });
  expect(rt.coreStatus.reason).toMatch(CODE_RE);
  expect([rt.ingressStatus, rt.monitorStatus, rt.verificationStatus, rt.intelligenceStatus]).toEqual(Array(4).fill({ enabled: false, reason: 'core_off' }));
  for (const part of ['agentTrust', 'intelligence', 'verifier', 'services', 'monitor', 'publisher', 'nonceStore', 'rateLimiter']) expect(rt[part], part).toBeNull();
  expect(getKyaRuntime()).toBe(rt);
};

describe('a KYA fault never stops the gateway', () => {
  it('a log sink that throws does not fail the boot or the stop', async () => {
    const log = () => { throw new Error('log down'); };
    expect((await startKyaServices(base({ log }))).coreStatus.enabled).toBe(true);
    setKyaRuntime(null);
    expectOff(await startKyaServices({ ...base({ log }), env: {} }), 'hash_key_missing');
    setKyaRuntime({ monitor: { stop: never } });
    expect(await stopKyaServices({ timeoutMs: 10, log })).toBe('timeout');
  });
  it('no options at all is OFF with a code', async () => {
    vi.stubEnv('KYA_HASH_KEY', KEY);
    try { expectOff(await startKyaServices(), 'db_probe_failed:TypeError'); } finally { vi.unstubAllEnvs(); }
  });
  it('a database that does not answer is given up on', async () => {
    expectOff(await startKyaServices({ ...base({ getDb: () => ({ getById: never }) }), stepTimeoutMs: 20 }), 'db_probe_failed:kya_boot_timeout');
  });
  it('one missing 030 table among present ones is migration_030_missing; another missing table is not', async () => {
    const missing = (name, only) => () => ({ getById: async (t) => { if (t === only) throw Object.assign(new Error(`relation "${name}" does not exist`), { code: '42P01' }); return null; } });
    expectOff(await startKyaServices(base({ getDb: missing('kya_ground_truth', 'kya_ground_truth') })), 'migration_030_missing');
    setKyaRuntime(null);
    expectOff(await startKyaServices(base({ getDb: missing('sellers', 'kya_keys') })), 'db_probe_failed:42P01');
  });
  it('the probe reads at most one row of each table, by its primary key: no count and no scan', async () => {
    const db = fakeQueryDb(); const getById = vi.spyOn(db, 'getById');
    expect((await startKyaServices(base({ getDb: () => db }))).coreStatus.enabled).toBe(true);
    expect(getById.mock.calls.map(([table, pk]) => [table, pk])).toEqual([...Object.entries(KYA_TABLES), ...Object.entries(KYA_K2_TABLES), ...Object.entries(KYA_K3_TABLES)]);
    expect(db.calls.map(c => c.op)).toEqual(Object.keys({ ...KYA_TABLES, ...KYA_K2_TABLES, ...KYA_K3_TABLES }).map(() => 'getById'));
  });
  it('an error code that is not a code is not repeated', async () => {
    expectOff(await startKyaServices(base({ getDb: () => ({ getById: async () => fail('password=hunter2 x') }) })), 'db_probe_failed:error');
  });
  it('Kafka: a streaming factory that throws or hangs leaves the core on and the monitor off', async () => {
    for (const getStreaming of [async () => fail('KAFKA_DOWN'), () => fail('KAFKA_DOWN'), never]) {
      setKyaRuntime(null);
      const rt = await startKyaServices(kafkaBase(null, { getStreaming, stepTimeoutMs: 20 }));
      expect(rt.coreStatus.enabled).toBe(true);
      expect(rt.monitorStatus).toEqual({ enabled: false, reason: 'kafka_unavailable' });
    }
  });
  it('Kafka: the backend type is read after the factory resolved it', async () => {
    let type = 'memory';
    const rt = await startKyaServices({ ...base(), getStreaming: async () => { type = 'kafka'; return kafka(); }, getStreamingBackendType: () => type });
    expect(rt.monitorStatus.enabled).toBe(true);
    await stopKyaServices();
  });
  it('Redis: a client that throws, or a module that does not load, leaves signed requests unverifiable, never the boot broken', async () => {
    const cases = [
      { getRedis: () => fail('REDIS_DOWN') }, { isRedisAvailable: () => fail('REDIS_DOWN') },
      { getRedis: null, isRedisAvailable: null, loadRedis: async () => fail('ERR_MODULE_NOT_FOUND') }, { getRedis: null, isRedisAvailable: null, loadRedis: async () => ({}) }
    ];
    for (const over of cases) {
      setKyaRuntime(null);
      const rt = await startKyaServices({ ...base(), ...over });
      expect(rt.coreStatus.enabled).toBe(true);
      expect(await rt.nonceStore.claim('knc_a', 1000)).toBe('unavailable');
      expect((await rt.rateLimiter.hit('ip', 'kip_a')).backend).toBe('memory');
    }
  });
  it('bad KYB data, a throwing or incomplete composition are config_invalid:<code> and leave nothing behind', async () => {
    const cases = [
      [() => ({ buildKyaServices: () => fail('kyb_data_not_synthetic') }), 'config_invalid:kyb_data_not_synthetic'],
      [() => undefined, 'config_invalid:services_module_invalid'],
      [() => ({}), 'config_invalid:services_module_invalid'],
      [() => ({ buildKyaServices: () => ({}) }), 'config_invalid:services_module_invalid'],
      [never, 'config_invalid:kya_boot_timeout']
    ];
    for (const [loadServices, reason] of cases) { setKyaRuntime(null); expectOff(await startKyaServices({ ...base(), loadServices, stepTimeoutMs: 20 }), reason); }
  });
  it('a bad ingress config is config_invalid:ingress_config_invalid', async () => {
    const good = loadIngressConfig();
    expect(good.rateLimits).toEqual({ key: { limit: 120, windowSec: 10 }, ip: { limit: 1200, windowSec: 10 }, apply: { limit: 100, windowSec: 3600 } });
    const bad = [
      null, [], {}, { ...good, version: 'v2' }, { ...good, rateLimits: { key: good.rateLimits.key } }, { ...good, rateLimits: { ...good.rateLimits, ip: { limit: 0, windowSec: 10 } } },
      ...[0, -1, 1.5, '50', 5001, undefined].map(redisTimeoutMs => ({ ...good, redisTimeoutMs }))   // 0 or less: every claim would time out
    ];
    for (const c of bad) expect(() => checkIngressConfig(c), JSON.stringify(c)).toThrow('ingress_config_invalid');
    expectOff(await startKyaServices({ ...base(), loadConfig: () => checkIngressConfig({}) }), 'config_invalid:ingress_config_invalid');
    setKyaRuntime(null);
    expectOff(await startKyaServices({ ...base(), loadConfig: () => JSON.parse('{') }), 'config_invalid:SyntaxError');
  });
  it('a monitor that cannot be built or started is start_failed:<code>; the core stays on', async () => {
    const build = [
      { streaming: kafka({ createConsumerGroup: () => fail('GROUP_DOWN') }), over: {}, reason: 'start_failed:GROUP_DOWN' },
      { streaming: kafka(), over: { loadServices: async () => ({ ...services, createKyaMonitor: () => fail('not a code') }) }, reason: 'start_failed:error' }
    ];
    for (const { streaming, over, reason } of build) {
      setKyaRuntime(null);
      const rt = await startKyaServices(kafkaBase(streaming, over));
      expect(rt.monitorStatus).toEqual({ enabled: false, reason });
      expect([rt.coreStatus.enabled, rt.monitor]).toEqual([true, null]);
    }
  });
  it('a replay store whose status() throws loses neither the runtime nor its monitor', async () => {
    const buildKyaServices = (o) => { const built = services.buildKyaServices(o); built.nonceStore.status = () => fail('X'); return built; };
    const rt = await startKyaServices(kafkaBase(kafka(), { loadServices: async () => ({ ...services, buildKyaServices }) }));
    expect([rt.coreStatus.enabled, rt.monitorStatus.enabled]).toEqual([true, true]);
    expect(await stopKyaServices()).toBe('stopped');
  });
  it('an audit lookup that throws reads as no audit', async () => {
    const seen = [];
    await startKyaServices({ ...base(), getSafetyRuntime: () => fail('SAFETY_DOWN'), loadServices: async () => ({ ...services, buildKyaServices: (o) => { seen.push(o.getAudit()); return services.buildKyaServices(o); } }) });
    expect(seen).toEqual([null]);
  });
});

describe('the ingress origin', () => {
  const originOf = async (env) => { setKyaRuntime(null); const rt = await startKyaServices({ ...base(), env: { KYA_HASH_KEY: KEY, ...env } }); return rt.verifier?.origin ?? rt.coreStatus.reason; };
  it('is the canonical form agents sign, by default this gateway', async () => {
    expect(await originOf({})).toBe('http://localhost:3001');
    expect(await originOf({ KYA_INGRESS_ORIGIN: '  ', PORT: '80' })).toBe('http://localhost');
    expect(await originOf({ KYA_INGRESS_ORIGIN: 'https://Agents.Example.test:443' })).toBe('https://agents.example.test');
  });
  it('one rule for boot and for the clients that sign: resolveIngressOrigin', async () => {
    for (const [env, origin] of [[{}, 'http://localhost:3001'], [{ PORT: '4000' }, 'http://localhost:4000'], [{ KYA_INGRESS_ORIGIN: 'http://LOCALHOST:3001' }, 'http://localhost:3001'], [{ KYA_INGRESS_ORIGIN: ' http://A.test:80 ' }, 'http://a.test']]) {
      expect(resolveIngressOrigin(env)).toBe(origin);
      expect(await originOf(env)).toBe(origin);
    }
    for (const KYA_INGRESS_ORIGIN of ['https://a.test/', 'a.test', 'http://a.test:99999']) expect(resolveIngressOrigin({ KYA_INGRESS_ORIGIN })).toBeNull();
  });
  it('anything else is config_invalid:origin', async () => {
    for (const KYA_INGRESS_ORIGIN of ['https://a.test/', 'https://a.test/x', 'https://u:p@a.test', 'ftp://a.test', 'a.test', 'http://a.test:99999', 'http://a.test\nx']) expect(await originOf({ KYA_INGRESS_ORIGIN }), KYA_INGRESS_ORIGIN).toBe('config_invalid:origin');
    expect(await originOf({ PORT: 'x' })).toBe('config_invalid:origin');
  });
});

describe('the hash key and its id stay inside', () => {
  it('neither is in a log line or an open status, whatever fails', async () => {
    const lines = []; const log = (m) => lines.push(m); const views = [];
    const runs = [kafkaBase(kafka(), { log }), base({ log }), base({ log, getDb: () => ({ getById: async () => fail('X') }) }), { ...base({ log }), loadServices: async () => fail('Y') }, { ...base({ log }), env: { KYA_HASH_KEY: `${KEY}0` } }];
    for (const opts of runs) {
      setKyaRuntime(null);
      const rt = await startKyaServices(opts);
      views.push(whitelist(rt.coreStatus, CORE_STATUS_KEYS), componentStatus(rt.ingressStatus, { status: ingressStatus }, INGRESS_STATUS_KEYS), componentStatus(rt.monitorStatus, rt.monitor, MONITOR_STATUS_KEYS));
      await stopKyaServices({ log });
    }
    expect(lines).toHaveLength(runs.length);
    for (const text of [lines.join('\n'), JSON.stringify(views)]) { expect(text).not.toContain(KEY); expect(text).not.toContain(KEY_ID); expect(text).not.toContain('detail'); }
    expect(CORE_STATUS_WITHHELD).toEqual(['keyId']);
  });
});

describe('stopKyaServices', () => {
  it('nothing started, or stopped before: idle', async () => {
    expect(await stopKyaServices()).toBe('idle');
    const rt = await startKyaServices(kafkaBase());
    expect(await stopKyaServices()).toBe('stopped');
    expect([rt.monitor, rt.monitorStatus]).toEqual([null, { enabled: false, reason: 'stopped' }]);
    expect(await stopKyaServices()).toBe('idle');
  });
  it('two stops at once share one result', async () => {
    let release; const stop = vi.fn(() => new Promise(r => { release = r; }));
    setKyaRuntime({ monitor: { stop } });
    const both = Promise.all([stopKyaServices(), stopKyaServices()]);
    await vi.waitFor(() => expect(stop).toHaveBeenCalled());
    release();
    expect(await both).toEqual(['stopped', 'stopped']);
    expect(stop).toHaveBeenCalledTimes(1);
  });
  it('a stop that throws, rejects or hangs never rejects and is bounded', async () => {
    for (const [stop, result] of [[() => fail('X'), 'failed'], [async () => fail('X'), 'failed'], [never, 'timeout']]) {
      setKyaRuntime({ monitor: { stop } });
      expect(await stopKyaServices({ timeoutMs: 20, log: () => {} })).toBe(result);
    }
  });
  it('a stop during the start leaves no monitor running', async () => {
    let resolve; const createConsumerGroup = vi.fn(quietGroup);
    const starting = startKyaServices(kafkaBase(null, { getStreaming: () => new Promise(r => { resolve = r; }) }));
    await vi.waitFor(() => expect(resolve).toBeTypeOf('function'));
    const stopping = stopKyaServices({ timeoutMs: 1000 });
    resolve(kafka({ createConsumerGroup }));
    expect(await stopping).toBe('idle');
    expect((await starting).monitorStatus).toEqual({ enabled: false, reason: 'stopped' });
    expect(createConsumerGroup).not.toHaveBeenCalled();
  });
  it('a stop that gives up waiting for the start still keeps the monitor from starting', async () => {
    let resolve; const createConsumerGroup = vi.fn(quietGroup);
    const starting = startKyaServices(kafkaBase(null, { getStreaming: () => new Promise(r => { resolve = r; }) }));
    await vi.waitFor(() => expect(resolve).toBeTypeOf('function'));
    expect(await stopKyaServices({ timeoutMs: 10, log: () => {} })).toBe('timeout');
    resolve(kafka({ createConsumerGroup }));
    await starting;
    expect(createConsumerGroup).not.toHaveBeenCalled();
  });
});

describe('verification (K2)', () => {
  const RUN = 'KSIM-3047_20261221T1200';
  const missing031 = () => { const db = fakeQueryDb(); const get = db.getById; db.getById = async (t, ...a) => { if (Object.hasOwn(KYA_K2_TABLES, t)) throw Object.assign(new Error(`relation "${t}" does not exist`), { code: '42P01' }); return get(t, ...a); }; return db; };
  const start = (over = {}) => { setKyaRuntime(null); return startKyaServices(kafkaBase(over.streaming ?? kafka(), { env: { KYA_HASH_KEY: KEY, ...over.env }, ...(over.db ? { getDb: () => over.db } : {}), ...over.opts })); };
  const at = () => new Date().toISOString();
  /** A streaming double: `push` gives an event to the consumer of a topic. */
  const bus = () => { const q = {}; return { push: (t, value) => (q[t] ??= []).push({ value }), ...kafka({ createConsumerGroup: (_g, t) => ({ poll: () => (q[t] ?? []).splice(0) }) }) }; };

  it('on with Kafka, the tables and a monitor', async () => {
    const lines = []; const rt = await start({ opts: { log: (m) => lines.push(m) } });
    expect(rt.verificationStatus).toEqual({ enabled: true, reason: null });
    expect([rt.services.verification, rt.services.settlement].every(Boolean)).toBe(true);
    expect(rt.services.settlement.mandates).toBe(rt.services.mandates);   // one lock for reserving and settling
    expect(rt.monitor.verification).toBe(rt.services.verification);
    expect(lines[0]).toContain('verification on');
    expect(await stopKyaServices()).toBe('stopped');
    expect(rt.verificationStatus).toEqual({ enabled: false, reason: 'stopped' });
  });
  it.each([
    ['migration_031_missing', () => ({ db: missing031() }), true], ['disabled_by_env', () => ({ env: { KYA_VERIFICATION: 'FALSE' } }), true],
    ['monitor_off', () => ({ env: { KYA_STREAM_MONITOR: 'false' } }), false], ['monitor_off', () => ({ opts: { getStreamingBackendType: () => 'memory' } }), false],
    ['db_probe_failed:ECONNREFUSED', () => { const db = missing031(); const get = db.getById; db.getById = (t, ...a) => get(t, ...a).catch(() => fail('ECONNREFUSED')); return { db }; }, true],
    ['start_failed:BAD', () => ({ opts: { loadServices: async () => ({ ...services, buildKyaVerification: () => fail('BAD') }) } }), true]
  ])('%s: only the verification is off', async (reason, over, monitorOn) => {
    const topics = []; const streaming = kafka({ createConsumerGroup: (_g, t) => { topics.push(t); return quietGroup(); } });
    const rt = await start({ streaming, ...over() });
    expect(rt.verificationStatus).toEqual({ enabled: false, reason });
    expect([rt.coreStatus.enabled, Boolean(rt.verifier), rt.monitorStatus.enabled]).toEqual([true, true, monitorOn]);
    expect(topics).toEqual(monitorOn ? ['kya.requests', 'kya.registry'] : []);
    expect(rt.services.verification ?? null).toBeNull();
    expect(await rt.agentTrust.resolve({ requestRef: newRequestId() })).toBeNull();
    await stopKyaServices();
  });
  it('KYA_VERIFICATION=false probes no 031 table', async () => {
    const db = missing031(); const get = vi.spyOn(db, 'getById');
    await start({ db, env: { KYA_VERIFICATION: 'false' } });
    expect(get.mock.calls.map(c => c[0])).toEqual(Object.keys(KYA_TABLES));
    await stopKyaServices();
  });
  it('without 031 the monitor answers and counts as before', async () => {
    const run = async (over) => {
      const db = over.db ?? fakeQueryDb(); const streaming = bus();
      const row = { requestId: newRequestId(), ts: at(), route: 'checkout', verdict: 'invalid', codes: ['mandate_not_found'], runId: RUN, simulated: true };
      const rt = await start({ streaming, ...over, db });
      await rt.services.stores.requests.put(row);
      streaming.push('kya.requests', { v: 1, requestId: row.requestId, verdict: 'invalid', codes: ['mandate_not_found'], route: 'checkout' });
      streaming.push('payments.issuer', { checkoutId: checkoutIdFor(row.requestId) });
      await vi.waitFor(() => expect(rt.monitor.status().received).toBe(1), { timeout: 3000 });
      const { monitor } = rt; await stopKyaServices();
      return { ...monitor.status(), lastEventAt: null };
    };
    expect(await run({ db: missing031() })).toEqual(await run({ env: { KYA_VERIFICATION: 'false' } }));
    expect(await run({})).toEqual(await run({ env: { KYA_VERIFICATION: 'false' } }));
  });
  it('the whole path as booted: a page scan reaches the cascade of the safety runtime, read when needed; the checkout is verified and resolved', async () => {
    let safety = null; const run = vi.fn(async ({ policies: [p] }) => ({ perPolicy: { [p.policyId]: { score: 0.9, certain: false, layerScores: { rules: 0.9 } } }, degraded: [], partial: false, costUsd: 0 }));
    const policies = [...KYA_PACK.policies, ...AGENT_SAFETY_POLICIES].map(p => normalizePolicy(p));
    const records = []; const streaming = bus();
    const rt = await start({ streaming, db: fakeQueryDb(), opts: { getSafetyRuntime: () => safety } });
    safety = { cascade: { run }, registry: { get: (id) => policies.find(p => p.policyId === id) ?? null }, controls: { isKillSwitchOn: () => false }, audit: { record: async (e) => { records.push(e); } } };
    const { stores } = rt.services; const tags = { runId: RUN, simulated: true };
    const pageId = pageIdFor('p'); const browse = newRequestId(); const buy = newRequestId();
    await stores.pages.put({ pageId, counterparty: 'SLR-X', text: 'words', ...tags });
    const agentId = 'KAG-AAAAAAAAAAAAAAAA'; const mandateId = 'KMD-AAAAAAAAAAAAAAAA'; const reservationId = 'KRS-AAAAAAAAAAAAAAAA';
    await stores.mandates.put({ mandateId, scope: { currency: 'USD', cumulativeCapCents: 1000 }, spentCents: 100, reservations: { [reservationId]: { amountCents: 100, counterparty: 'SLR-X', category: 'electronics', requestId: buy } }, ...tags });
    const row = async (requestId, route, codes, over) => { await stores.requests.put({ requestId, ts: at(), route, verdict: 'verified', codes, agentId, ...tags, ...over }); streaming.push('kya.requests', { v: 1, requestId, verdict: 'verified', codes, route }); };
    await row(browse, 'browse', ['browse_recorded'], { pageIds: [pageId] });
    await vi.waitFor(() => expect(run).toHaveBeenCalledOnce(), { timeout: 3000 });
    await row(buy, 'checkout', ['reservation_ok'], { mandateId, reservationId });
    await vi.waitFor(async () => expect(await stores.verifications.get(verificationIdFor(buy))).toMatchObject({ result: 'verified', decision: 'submit', hijack: { level: 3, pagesFlagged: 1, degraded: true } }), { timeout: 3000 });
    expect(await rt.agentTrust.resolve({ requestRef: buy, checkoutId: checkoutIdFor(buy), amountCents: 100, runId: RUN })).toMatchObject({ result: 'verified', hijackLevel: 3 });
    streaming.push('payments.issuer', { checkoutId: checkoutIdFor(buy), decision: 'declined', runId: RUN, simulated: true });
    await vi.waitFor(async () => expect((await stores.mandates.get(mandateId)).spentCents).toBe(0), { timeout: 3000 });
    expect(records).toEqual([]);
    await stopKyaServices();
    expect(records.map(r => r.type)).toEqual(['kya.would_have_rollup']);   // the pending counts are written at stop
  });
  it('the page classifier: a page that was read is scored in the background, and the checkout before it assessed again; KYA_STEER_CLASSIFIER=false asks nobody', async () => {
    const { modelId, headSha256 } = HIJACK_CONFIG.steerModel;
    for (const [flag, on] of [[undefined, true], ['False', false]]) {
      const pageScore = vi.fn(async (pages) => ({ modelId, headSha256, results: pages.map(p => ({ id: p.id, score: 0.99, windows: 1, truncated: false })) }));
      const createPageScore = vi.fn(() => ({ pageScore })); const streaming = bus();
      const rt = await start({ streaming, db: fakeQueryDb(), env: flag ? { KYA_STEER_CLASSIFIER: flag } : {}, opts: { createPageScore } });
      const { stores, steer, scanner, verification } = rt.services; const pageId = pageIdFor('p'); const browse = newRequestId();
      expect([rt.monitor.steer, steer.status().state, Boolean(scanner.steer), Boolean(verification.later), createPageScore.mock.calls.length]).toEqual([steer, on ? 'never_seen' : 'off', on, on, on ? 1 : 0]);
      if (on) expect([verification.later.steer, verification.later.withLock, verification.hijack.steer]).toEqual([steer, rt.services.settlement.withLock, scanner.steer]);
      await stores.pages.put({ pageId, counterparty: 'SLR-X', text: 'words', runId: RUN, simulated: true });
      await stores.requests.put({ requestId: browse, ts: at(), route: 'browse', verdict: 'verified', codes: ['browse_recorded'], pageIds: [pageId], runId: RUN, simulated: true });
      const scan = vi.spyOn(scanner, 'scan');
      streaming.push('kya.requests', { v: 1, requestId: browse, verdict: 'verified', codes: ['browse_recorded'], route: 'browse' });
      await vi.waitFor(() => expect(scan).toHaveBeenCalled(), { timeout: 20000 });
      if (on) await vi.waitFor(async () => expect((await stores.pages.get(pageId)).steer).toMatchObject({ flagged: true }), { timeout: 20000 });
      await stopKyaServices();
      expect(pageScore).toHaveBeenCalledTimes(on ? 1 : 0);
      if (on) expect(steer.stopped).toBe(true);
      else expect(await stores.pages.get(pageId)).not.toHaveProperty('steer');
    }
  });
  describe('the last would-have counts at stop', () => {
    /** A started runtime with one count pending; `record` is the audit write. */
    const withPending = async (record) => {
      const rt = await start({ opts: { getSafetyRuntime: () => ({ audit: { record } }) } });
      rt.services.verification.executor._count('TS-KYA-REFUSE');
    };
    it('the stop waits until they are stored', async () => {
      let stored = false;
      await withPending(() => new Promise(r => { setTimeout(() => { stored = true; r(); }, 50); }));
      expect(await stopKyaServices()).toBe('stopped');
      expect(stored).toBe(true);
    });
    it('also for counts whose write had already started', async () => {
      let stored = false;
      await withPending(() => new Promise(r => { setTimeout(() => { stored = true; r(); }, 50); }));
      getKyaRuntime().services.verification.executor.flushRollup();
      await stopKyaServices();
      expect(stored).toBe(true);
    });
    it('a write that never ends costs no more than the one stop limit, and is logged as a code', async () => {
      const lines = [];
      await withPending(never);
      const t0 = performance.now();
      expect(await stopKyaServices({ timeoutMs: 100, log: (m) => lines.push(m) })).toBe('stopped');
      expect(performance.now() - t0).toBeGreaterThanOrEqual(90);
      expect(lines).toEqual(['[kya] last would-have counts not confirmed: rollup_timeout']);
    });
    it('after a monitor that used up the limit they are sent, not waited for', async () => {
      const record = vi.fn(never);
      await withPending(record);
      getKyaRuntime().monitor.stop = never;
      expect(await stopKyaServices({ timeoutMs: 30, log: () => {} })).toBe('timeout');
      expect(record).toHaveBeenCalledTimes(1);
    });
  });
});
