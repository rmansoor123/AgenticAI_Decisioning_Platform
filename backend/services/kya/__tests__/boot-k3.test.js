// plan K3 Task 4 (rulings R14, note 9): whatever is wrong with K3 switches off K3 alone, with a code; K1 and K2 go on.
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createHash } from 'crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { pathToFileURL } from 'url';
import { fakeQueryDb } from '../../../evaluation/shared/memory-query-db.js';
import { findImports, resolveImport } from '../../../agents/core/account-security/__tests__/helpers/import-scan.js';
import { startKyaServices, stopKyaServices } from '../boot.js';
import { getKyaRuntime, setKyaRuntime } from '../runtime.js';
import { KYA_K3_TABLES } from '../k3-tables.js';
import { createKyaRouter } from '../api.js';
import { gate, k3World } from './helpers/k3-world.js';
import { metaOf } from '../model/__tests__/model-helpers.js';

const KEY = 'ab'.repeat(32);
const streaming = { createConsumerGroup: () => ({ poll: () => [] }), produce: async () => {} };
const boot = ({ env = {}, ...over } = {}) => startKyaServices({ env: { KYA_HASH_KEY: KEY, ...env }, getDb: () => fakeQueryDb(), getStreaming: async () => streaming, getStreamingBackendType: () => 'kafka', getRedis: () => null, isRedisAvailable: () => false, createPageScore: () => null, log: () => {}, ...over });
const status = async (rt) => { const layer = createKyaRouter({ getRuntime: () => rt }).stack.find(l => l.route?.path === '/status'); const h = layer.route.stack.at(-1).handle; return new Promise((resolve) => { h({ query: {} }, { json: (b) => resolve(b.data) }); }); };
const missing = (only) => () => { const db = fakeQueryDb(); const getById = db.getById.bind(db); db.getById = async (t, ...a) => { if (t === only) throw Object.assign(new Error(`relation "${t}" does not exist`), { code: '42P01' }); return getById(t, ...a); }; return db; };
beforeEach(async () => { await stopKyaServices({ timeoutMs: 500, log: () => {} }); setKyaRuntime(null); });

/** K1 and K2 run; K3 is off for `reason`. */
async function expectOnlyK3Off(rt, reason) {
  expect([rt.coreStatus.enabled, rt.monitorStatus.enabled, rt.verificationStatus.enabled]).toEqual([true, true, true]);
  expect(rt.intelligenceStatus).toEqual({ enabled: false, reason });
  expect(rt.intelligence).toBeNull();
  expect([(await status(rt)).reputation, (await status(rt)).farms, (await status(rt)).model]).toEqual([null, null, null]);
}

describe('K3 at boot', () => {
  it('on: observer and reputation run, the first tick is not at boot, and the log says so', async () => {
    const lines = []; const rt = await boot({ log: (m) => lines.push(m) });
    expect(rt.intelligenceStatus).toEqual({ enabled: true, reason: null });
    expect(rt.intelligence.reputation).toMatchObject({ running: true, stats: { ticks: 0 } });
    expect(lines.at(-1)).toContain('intelligence on');
    expect(await status(rt)).toMatchObject({ intelligence: { enabled: true, reason: null, observed: 0, pending: 0 }, reputation: { ticks: 0, failed: 0 } });
  });
  it('the farm job runs with it, also without Neo4j; with it the driver is the shared one and no session is opened at boot', async () => {
    const rt = await boot({ loadNeo4j: () => { throw new Error('not asked for'); } });
    expect(rt.intelligence.farms).toMatchObject({ running: true, stats: { ticks: 0 } });
    expect((await status(rt)).farms).toMatchObject({ ticks: 0, graphEnabled: false, graphReason: 'graph_backend_not_neo4j' });
    for (const [loadNeo4j, enabled, reason] of [[async () => ({ getNeo4jDriver: () => { throw new Error('a session at boot'); } }), true, null], [async () => { throw new Error('x'); }, false, 'graph_module_unavailable']]) {
      await stopKyaServices({ timeoutMs: 500, log: () => {} }); setKyaRuntime(null);
      const on = await boot({ env: { GRAPH_BACKEND: 'neo4j' }, loadNeo4j });
      expect((await status(on)).farms).toMatchObject({ failed: 0, graphEnabled: enabled, graphReason: reason });
    }
  });
  it('the model: without its file or its address only the status says so; with both it is on, and the policy is read from the safety runtime at call time', async () => {
    const model = async (env) => { await stopKyaServices({ timeoutMs: 500, log: () => {} }); setKyaRuntime(null); const lines = []; const rt = await boot({ env, log: (m) => lines.push(m) }); return { rt, line: lines.at(-1), shown: (await status(rt)).model }; };
    const off = await model({});
    expect([off.rt.intelligenceStatus.enabled, off.rt.intelligence.observer.scorer, off.shown]).toEqual([true, null, { enabled: false, reason: 'triton_url_missing' }]);
    expect(off.line).toContain('model OFF: triton_url_missing');
    const dir = mkdtempSync(path.join(tmpdir(), 'kya-boot-model-')); mkdirSync(path.join(dir, '1'));
    writeFileSync(path.join(dir, '1/model.onnx'), 'onnx'); writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ ...metaOf(), sha256: createHash('sha256').update('onnx').digest('hex') }));
    let mode = 'shadow'; let build;
    await stopKyaServices({ timeoutMs: 500, log: () => {} }); setKyaRuntime(null);
    const rt = await boot({ env: { TRITON_URL: 'http://localhost:8010' }, getSafetyRuntime: () => ({ registry: { get: () => ({ mode }) }, controls: { isKillSwitchOn: () => false } }),
      loadIntelligence: async () => { const m = await import('../behaviour/compose.js'); return { buildKyaIntelligence: (o) => { build = o; return m.buildKyaIntelligence({ ...o, modelOptions: { dir: pathToFileURL(`${dir}/`) } }); } }; } });
    expect(build.env.TRITON_URL).toBe('http://localhost:8010');
    expect((await status(rt)).model).toMatchObject({ enabled: true, reason: null, version: 'kya-risk-v1', scored: 0, breaker: 'closed' });
    expect(rt.intelligence.observer.policyMode()).toBe('shadow');
    mode = 'flag'; expect(rt.intelligence.observer.policyMode()).toBe('flag');
    rmSync(dir, { recursive: true });
  });
  it('a Neo4j module that never loads holds up the boot no longer than a step', async () => {
    const startedAt = performance.now(); const rt = await boot({ env: { GRAPH_BACKEND: 'neo4j' }, loadNeo4j: () => new Promise(() => {}), stepTimeoutMs: 150 });
    expect(performance.now() - startedAt).toBeLessThan(2000);
    expect((await status(rt)).farms).toMatchObject({ graphEnabled: false, graphReason: 'graph_module_unavailable' });
  });
  it('a core that has seen no checkout waits for traffic, and the open status says so', async () => {
    const rt = await boot(); rt.intelligence.observer.countersAvailable = () => true;
    expect((await status(rt)).intelligence).toMatchObject({ available: false, unavailableReason: 'waiting_for_traffic', lateEvents: 0 });
  });
  it('the status shows KYA\'s own graph codes and no driver code', async () => {
    const rt = await boot(); const shown = async (code) => { rt.intelligence.farms.stats.graphFailureCode = code; return (await status(rt)).farms.graphFailureCode; };
    for (const code of ['neo4j_unavailable', 'neo4j_timeout', 'neo4j_error', 'graph_nodes_left', 'graph_row_invalid']) expect(await shown(code)).toBe(code);
    expect(await shown('Neo.ClientError.Security.Unauthorized')).toBe('dependency_error');
  });
  it('KYA_INTELLIGENCE=false: disabled_by_env, and its tables are not asked for', async () => {
    const db = fakeQueryDb(); const rt = await boot({ env: { KYA_INTELLIGENCE: 'False' }, getDb: () => db });
    await expectOnlyK3Off(rt, 'disabled_by_env');
    expect((await status(rt)).intelligence).toEqual({ enabled: false, reason: 'disabled_by_env' });
    expect(db.calls.filter(c => Object.hasOwn(KYA_K3_TABLES, c.table))).toEqual([]);
  });
  it.each(Object.keys(KYA_K3_TABLES))('without %s: migration_032_missing', async (table) => { await expectOnlyK3Off(await boot({ getDb: missing(table) }), 'migration_032_missing'); });
  it('without the verification, or without its monitor: verification_off', async () => {
    for (const [over, reason] of [[{ env: { KYA_VERIFICATION: 'false' } }, 'disabled_by_env'], [{ getDb: missing('kya_pages') }, 'migration_031_missing'], [{ env: { KYA_STREAM_MONITOR: 'false' } }, 'monitor_off']]) {
      const rt = await boot(over);
      expect(rt.verificationStatus).toEqual({ enabled: false, reason });
      expect([rt.intelligence, rt.intelligenceStatus]).toEqual([null, { enabled: false, reason: 'verification_off' }]);
      await stopKyaServices({ timeoutMs: 500, log: () => {} }); setKyaRuntime(null);
    }
  });
  it('a broken K3 module or definition: config_invalid:<code>', async () => {
    await expectOnlyK3Off(await boot({ loadIntelligence: async () => { throw new SyntaxError('SECRET in JSON'); } }), 'config_invalid:SyntaxError');
    await stopKyaServices({ timeoutMs: 500, log: () => {} }); setKyaRuntime(null);
    await expectOnlyK3Off(await boot({ loadIntelligence: async () => ({ buildKyaIntelligence: () => { throw Object.assign(new Error('x'), { code: 'behaviour_config_invalid' }); } }) }), 'config_invalid:behaviour_config_invalid');
  });
  it('without Redis it runs, says that the counters are not available, and K2 answers', async () => {
    expect((await status(await boot())).intelligence).toMatchObject({ enabled: true, available: false });
    const w = await k3World({ redis: { getRedis: () => null, isRedisAvailable: () => false } });
    expect(await w.ask(await w.make())).toMatchObject({ result: 'verified' });
    expect(w.observer.status()).toMatchObject({ unavailable: 1, lastFailureCode: 'counters_unavailable', codes: { counters_unavailable: 1 } });
  });
});

describe('the K3 definition files (R14)', () => {
  it('cannot be read: K1 and K2 start, K3 is off with a code', async () => {
    vi.resetModules();
    vi.doMock('fs', async (original) => {
      const fs = await original();
      const read = (f, ...a) => { if (/behaviour-features\.json|kya-(behaviour|farm|reputation)-v\d\.json/.test(String(f))) throw Object.assign(new Error('gone'), { code: 'ENOENT' }); return fs.readFileSync(f, ...a); };
      return { ...fs, readFileSync: read, default: { ...fs, readFileSync: read } };
    });
    try {
      const fresh = await import('../boot.js');
      const rt = await fresh.startKyaServices({ env: { KYA_HASH_KEY: KEY }, getDb: () => fakeQueryDb(), getStreaming: async () => streaming, getStreamingBackendType: () => 'kafka', getRedis: () => null, isRedisAvailable: () => false, createPageScore: () => null, log: () => {} });
      await expectOnlyK3Off(rt, 'config_invalid:ENOENT');
      await fresh.stopKyaServices({ timeoutMs: 500, log: () => {} });
      await expect(import('../../../agents/core/agent-identity/behaviour-features.js')).rejects.toThrow('gone');   // the mock does what it says
    } finally { vi.doUnmock('fs'); vi.resetModules(); }
  });
  it('hang below behaviour/ only: nothing the gateway or K1 imports statically reaches them', () => {
    const seen = new Set();
    const walk = (f) => { if (seen.has(f) || !f.endsWith('.js')) return; seen.add(f); for (const s of findImports(readFileSync(f, 'utf8').replace(/\bimport\([^)]*\)/g, ''))) { const to = resolveImport(f, s); if (to) walk(to); } };
    for (const f of ['boot.js', 'services.js', 'api.js', 'ingress.js', 'analyst-api.js']) walk(new URL(`../${f}`, import.meta.url).pathname);
    expect(seen.size).toBeGreaterThan(25);
    expect([...seen].filter(f => /kya\/behaviour\/|behaviour-features|farm-detect/.test(f))).toEqual([]);
  });
});

describe('the stop', () => {
  it('waits for the open rows in what is left of the limit, then gives up with a code', async () => {
    for (const [finishes, expected] of [[true, []], [false, ['[kya] last behaviour rows not confirmed: behaviour_rows_pending']]]) {
      const g = gate(); const calls = []; const lines = [];
      setKyaRuntime({ monitor: null, intelligenceStatus: { enabled: true, reason: null }, intelligence: { observer: { stop: () => { calls.push('observer'); return g.promise; } }, reputation: { stop: async () => { calls.push('reputation'); } }, farms: { stop: async () => { calls.push('farms'); } } } });
      const startedAt = performance.now(); const stop = stopKyaServices({ timeoutMs: 60, log: (m) => lines.push(m) });
      expect(calls).toEqual(['observer', 'reputation', 'farms']);   // at once, before anything is waited for
      expect(getKyaRuntime().intelligenceStatus).toEqual({ enabled: false, reason: 'stopped' });
      if (finishes) setTimeout(g.open, 10);
      await stop;
      expect(performance.now() - startedAt).toBeLessThan(1000);
      expect(lines).toEqual(expected);
    }
  });
  it('stops the tick for good', async () => {
    const rt = await boot(); await stopKyaServices({ timeoutMs: 500, log: () => {} });
    for (const job of ['reputation', 'farms']) expect(rt.intelligence[job]).toMatchObject({ running: false, stopping: true });
    expect(rt.intelligenceStatus.reason).toBe('stopped');
  });
});
