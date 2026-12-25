// backend/services/kya/__tests__/liability-boot.test.js — plan K4 Task 4: whatever is wrong with the liability part switches off that part alone, with a
// code; the evidence for Payments stays; K1 to K3 go on.
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { readFileSync } from 'fs';
import { fakeQueryDb } from '../../../evaluation/shared/memory-query-db.js';
import { findImports, resolveImport } from '../../../agents/core/account-security/__tests__/helpers/import-scan.js';
import { startKyaServices, stopKyaServices } from '../boot.js';
import { getKyaRuntime, setKyaRuntime } from '../runtime.js';
import { createKyaRouter } from '../api.js';
import { checkoutIdFor, verificationIdFor } from '../ids.js';
import { gate } from './helpers/k3-world.js';

const KEY = 'ab'.repeat(32);
const RUN = 'KSIM-3030_20261221T1300';
const reader = (list = []) => ({ get: async (id) => list.find(d => d.disputeId === id) ?? null, listAgentDisputes: async () => list });
const streaming = { createConsumerGroup: () => ({ poll: () => [] }), produce: async () => {} };
const boot = ({ env = {}, ...over } = {}) => startKyaServices({ env: { KYA_HASH_KEY: KEY, ...env }, getDb: () => fakeQueryDb(), getStreaming: async () => streaming, getStreamingBackendType: () => 'kafka', getRedis: () => null, isRedisAvailable: () => false, disputeReader: reader(), log: () => {}, ...over });
const broken = (table, err) => () => { const db = fakeQueryDb(); const { getById } = db; db.getById = async (t, ...a) => { if (t === table) throw err(); return getById(t, ...a); }; return db; };
const missing = (table) => broken(table, () => Object.assign(new Error(`relation "${table}" does not exist`), { code: '42P01' }));
const status = (rt) => { const layer = createKyaRouter({ getRuntime: () => rt }).stack.find(l => l.route?.path === '/status'); return new Promise((resolve) => { layer.route.stack.at(-1).handle({ query: {} }, { json: (b) => resolve(b.data) }); }); };
const others = (rt) => [rt.coreStatus.enabled, rt.verificationStatus.enabled, rt.intelligenceStatus.enabled];
const stop = async () => { await stopKyaServices({ timeoutMs: 500, log: () => {} }); setKyaRuntime(null); };
beforeEach(stop);

describe('liability at boot', () => {
  it('on: the sweep is planned, not run, and the log and the status say so', async () => {
    const lines = []; const rt = await boot({ log: (m) => lines.push(m) });
    expect(rt.liabilityStatus).toEqual({ enabled: true, reason: null });
    expect(rt.liability.service).toMatchObject({ running: true, stats: { sweeps: 0 } });
    expect(lines.at(-1)).toContain('liability on');
    expect((await status(rt)).liability).toMatchObject({ enabled: true, proposed: 0, sweepFailed: 0 });
  });
  it.each([
    ['disabled_by_env', { env: { KYA_LIABILITY: 'False' } }], ['dispute_reader_missing', { disputeReader: null }], ['dispute_reader_missing', { disputeReader: { get: async () => null } }],
    ['migration_033_missing', { getDb: missing('kya_liability') }], ['db_probe_failed:ECONNREFUSED', { getDb: broken('kya_liability', () => Object.assign(new Error('SECRET'), { code: 'ECONNREFUSED' })) }]
  ])('%s: it alone is off, and the evidence is there', async (reason, over) => {
    const lines = []; const rt = await boot({ ...over, log: (m) => lines.push(m) });
    expect(others(rt)).toEqual([true, true, true]);
    expect([rt.liabilityStatus, rt.liability.service]).toEqual([{ enabled: false, reason }, null]);
    expect(typeof rt.liability.evidence.forRepresentment).toBe('function');
    expect(lines.at(-1)).toContain(`liability OFF: ${reason}`); expect(lines.join()).not.toContain('SECRET');
    expect((await status(rt)).liability.enabled).toBe(false);
  });
  it('switched off, it does not ask for its table', async () => {
    const db = fakeQueryDb(); await boot({ env: { KYA_LIABILITY: 'false' }, getDb: () => db });
    expect(db.calls.filter(c => c.table === 'kya_liability')).toEqual([]);
  });
  it('a module or a rules file that cannot be read: config_invalid:<code>, no evidence, the rest runs', async () => {
    const rt = await boot({ loadLiability: async () => { throw new SyntaxError('SECRET in JSON'); } });
    expect(others(rt)).toEqual([true, true, true]);
    expect([rt.liability, rt.liabilityStatus]).toEqual([null, { enabled: false, reason: 'config_invalid:SyntaxError' }]);
    await stop(); vi.resetModules();
    vi.doMock('fs', async (original) => {
      const fs = await original();
      const read = (f, ...a) => { if (/liability-rules\.json/.test(String(f))) throw Object.assign(new Error('gone'), { code: 'ENOENT' }); return fs.readFileSync(f, ...a); };
      return { ...fs, readFileSync: read, default: { ...fs, readFileSync: read } };
    });
    try {
      const fresh = await import('../boot.js');
      const off = await fresh.startKyaServices({ env: { KYA_HASH_KEY: KEY }, getDb: () => fakeQueryDb(), getStreaming: async () => streaming, getStreamingBackendType: () => 'kafka', getRedis: () => null, isRedisAvailable: () => false, disputeReader: reader(), log: () => {} });
      expect(others(off)).toEqual([true, true, true]);
      expect(off.liabilityStatus.reason).toBe('config_invalid:ENOENT');
      await fresh.stopKyaServices({ timeoutMs: 500, log: () => {} });
    } finally { vi.doUnmock('fs'); vi.resetModules(); }
  });
  it.each([['not JSON', '{', 'config_invalid:SyntaxError'], ['not valid', '{"version":"kya-liability-review-v1","twoReviewersFor":["nobody"]}', 'config_invalid:liability_review_invalid'], ['missing', null, 'config_invalid:ENOENT']])('N2: the review setting is %s: the cases are off, the agent evidence for Payments stays', async (_n, content, reason) => {
    vi.resetModules();
    vi.doMock('fs', async (original) => {
      const fs = await original();
      const read = (f, ...a) => { if (!/kya-liability-review-v1\.json/.test(String(f))) return fs.readFileSync(f, ...a); if (content === null) throw Object.assign(new Error('gone'), { code: 'ENOENT' }); return content; };
      return { ...fs, readFileSync: read, default: { ...fs, readFileSync: read } };
    });
    try {
      const fresh = await import('../boot.js');
      const rt = await fresh.startKyaServices({ env: { KYA_HASH_KEY: KEY }, getDb: () => fakeQueryDb(), getStreaming: async () => streaming, getStreamingBackendType: () => 'kafka', getRedis: () => null, isRedisAvailable: () => false, disputeReader: reader(), log: () => {} });
      expect(others(rt)).toEqual([true, true, true]); expect([rt.liabilityStatus, rt.liability?.service]).toEqual([{ enabled: false, reason }, null]);
      const requestId = 'KRQ-AAAAAAAAAAAAAAAA'; expect(await rt.liability.evidence.forRepresentment({ requestRef: requestId, checkoutId: checkoutIdFor(requestId), purchase: {} })).toBeTypeOf('object');
      await fresh.stopKyaServices({ timeoutMs: 500, log: () => {} });
    } finally { vi.doUnmock('fs'); vi.resetModules(); }
  });
  it('nothing the gateway or K1 imports statically reaches the service or the rules', () => {
    const seen = new Set();
    const walk = (f) => { if (seen.has(f) || !f.endsWith('.js')) return; seen.add(f); for (const s of findImports(readFileSync(f, 'utf8').replace(/\bimport\([^)]*\)/g, ''))) { const to = resolveImport(f, s); if (to) walk(to); } };
    for (const f of ['boot.js', 'services.js', 'api.js', 'ingress.js', 'analyst-api.js']) walk(new URL(`../${f}`, import.meta.url).pathname);
    expect([...seen].some(f => f.endsWith('liability/views.js'))).toBe(true);
    expect([...seen].filter(f => /liability\/(service|boot|agent-evidence|reserve-ledger)|agent-identity\/liability/.test(f))).toEqual([]);
  });
  it('with KYA off it is core_off', async () => {
    const rt = await boot({ env: { KYA_HASH_KEY: '' } });
    expect([rt.liability, rt.liabilityStatus]).toEqual([null, { enabled: false, reason: 'core_off' }]);
  });
  it('without migration 031 there is no verification to read, and the evidence can still be given', async () => {
    const without031 = () => { const db = fakeQueryDb(); const fail = (fn) => async (t, ...a) => { if (['kya_verifications', 'kya_pages', 'kya_actions'].includes(t)) throw Object.assign(new Error(`relation "${t}" does not exist`), { code: '42P01' }); return fn(t, ...a); }; return { ...db, getById: fail(db.getById), query: fail(db.query) }; };
    const rt = await boot({ getDb: without031 });
    expect([rt.verificationStatus.reason, rt.liabilityStatus.enabled]).toEqual(['migration_031_missing', true]);
    const requestId = 'KRQ-AAAAAAAAAAAAAAAA';
    expect(await rt.liability.evidence.forRepresentment({ requestRef: requestId, checkoutId: checkoutIdFor(requestId), purchase: {} })).toBeTypeOf('object');
  });
  it('the evidence reads the verification of the checkout from KYA\'s own store', async () => {
    const db = fakeQueryDb(); const asked = []; const { getById } = db; db.getById = async (t, pk, id) => { if (t === 'kya_verifications') asked.push(id); return getById(t, pk, id); };
    const rt = await boot({ getDb: () => db }); asked.length = 0;
    const requestId = 'KRQ-AAAAAAAAAAAAAAAA';
    await rt.services.stores.requests.put({ requestId, ts: '2026-12-24T12:00:00.000Z', totalMs: 1, verdict: 'verified', codes: [] });
    await rt.liability.evidence.forRepresentment({ requestRef: requestId, checkoutId: checkoutIdFor(requestId), purchase: {} });
    expect(asked).toEqual([verificationIdFor(requestId)]);
  });
  it('U8: a start on a database with a kept run, and a sweep, write nothing about it', async () => {
    const db = fakeQueryDb(); const dispute = { disputeId: 'PDS-aaaaaaaaaaaaaaaaaaaa', checkoutId: 'CHK-1', runId: RUN, simulated: true, state: 'lost', purchase: {} };
    const rt = await boot({ getDb: () => db, disputeReader: reader([dispute]) });
    await rt.liability.service.sweep();
    expect(rt.liability.service.status()).toMatchObject({ sweeps: 1, sweepFailed: 0, proposed: 0 });
    expect(db.calls.filter(c => ['insert', 'update', 'delete'].includes(c.op))).toEqual([]);
  });
});

describe('what startLiability hands to the service', () => {
  const NEW = 'KSIM-41_20261224T1201';
  const FACTS = { found: true, codes: ['over_per_purchase_cap'], signatureVerified: true, mandateSignature: 'valid', scope: 'out_of_scope', keyCompromise: 'none', hijackSignal: false, reservation: 'none', compared: { amount: 'same', currency: 'same', counterparty: 'not_compared', account: 'same' }, conflicts: [], totalRace: false };
  /** The booted service with one confirmed case; only the evidence is a stand-in. */
  async function confirmedCase(over = {}) {
    const db = fakeQueryDb(); const audit = []; const disputes = [];
    const rt = await boot({ getDb: () => db, disputeReader: reader(disputes), getSafetyRuntime: () => ({ audit: { record: async (e) => { audit.push(e); } } }), ...over });
    const { service } = rt.liability; service.evidence = { forLiability: async () => ({ facts: FACTS, refs: { operatorId: 'KOP-AAAAAAAAAAAAAAAA', requestId: 'KRQ-AAAAAAAAAAAAAAAA' } }) };
    await service.noteEarlierRuns();   // what start() asked for
    disputes.push({ disputeId: 'PDS-aaaaaaaaaaaaaaaaaaaa', checkoutId: 'CHK-1', runId: NEW, simulated: true, state: 'lost', purchase: {} });
    await service.sweep();
    const [row] = await service.store.listWhere('status', 'proposed');
    if (row) await service.confirm({ liabilityId: row.liabilityId, version: 1, party: 'operator', reasonCode: 'evidence_reviewed', reviewer: { reviewerId: 'ana' } });
    return { db, audit, row };
  }
  it('the request log: a run that begins after the start gets its cases', async () => { expect((await confirmedCase()).row).toMatchObject({ runId: NEW }); });
  it('the risk events: a confirmation writes one', async () => {
    const { db } = await confirmedCase(); expect([...(db.tables.get('risk_events')?.values() ?? [])].map(r => r.data.eventType)).toEqual(['LIABILITY_ASSIGNED']);
  });
  it('the audit log, read when it is needed', async () => { expect((await confirmedCase()).audit.map(e => e.type)).toEqual(['kya.liability_confirmed']); });
  it('the clock: cases and postings are dated by the one of the boot', async () => {
    const at = '2031-02-03T04:05:06.000Z'; const { db } = await confirmedCase({ clock: () => Date.parse(at) });
    const [row] = [...db.tables.get('kya_liability').values()].map(r => r.data); expect([row.createdAt, row.confirmed.at]).toEqual([at, at]);
    expect(new Date(getKyaRuntime().liability.service.ledger.clock()).toISOString()).toBe(at);
  });
  it('the clock of the risk events: their hourly limit follows it', async () => {
    const { startLiability } = await import('../liability/boot.js'); const { RISK_EVENTS_MAX_PER_HOUR } = await import('../risk-events.js'); const rt = await boot(); let now = Date.parse('2031-02-03T04:05:06.000Z'); const db = fakeQueryDb();
    const { liability } = await startLiability({ getDb: () => db, services: rt.services, disputeReader: reader(), clock: () => now }); let n = 0;
    const assign = () => liability.service.riskEvents.liabilityAssigned({ liabilityId: `KLB-${++n}`, version: 1, confirmed: { party: 'operator', at: 'x' }, proposal: {}, runId: null, simulated: true });
    for (let i = 0; i < RISK_EVENTS_MAX_PER_HOUR; i++) await assign();
    expect(await assign()).toBe('capped'); now += 3600e3 + 1; expect(await assign()).toBe('written');
  });
  it('the log: a failing sweep is said by its code', async () => {
    const { startLiability } = await import('../liability/boot.js'); const rt = await boot(); const lines = [];
    const { liability } = await startLiability({ getDb: () => fakeQueryDb(), services: rt.services, disputeReader: { get: async () => null, listAgentDisputes: async () => { throw new Error('SECRET'); } }, log: (m) => lines.push(m) });
    await liability.service.sweep(); expect(lines).toEqual(['[kya] liability sweep failed: code=Error']);
  });
});

describe('the stop', () => {
  it('begins no further case, waits for the one in progress within the limit, then says so by a code', async () => {
    for (const [finishes, expected] of [[true, []], [false, ['[kya] last liability case not confirmed: liability_sweep_pending']]]) {
      const g = gate(); const lines = []; let asked = 0;
      setKyaRuntime({ monitor: null, liabilityStatus: { enabled: true, reason: null }, liability: { evidence: {}, service: { stop: () => { asked++; return g.promise; } } } });
      const stopping = stopKyaServices({ timeoutMs: 60, log: (m) => lines.push(m) });
      expect(asked).toBe(1); expect(getKyaRuntime().liabilityStatus).toEqual({ enabled: false, reason: 'stopped' });
      if (finishes) setTimeout(g.open, 10);
      await stopping;
      expect(lines).toEqual(expected);
    }
  });
  it('a stop during the start: the sweep is not begun', async () => {
    const g = gate(); const starting = boot({ loadLiability: async () => { await g.promise; return import('../liability/boot.js'); } });
    await new Promise(r => setTimeout(r, 5));
    const stopping = stopKyaServices({ timeoutMs: 500, log: () => {} }); g.open();
    const rt = await starting; await stopping;
    expect(rt.liability?.service?.running ?? false).toBe(false);
  });
  it('a reader that never answers does not hold a case for ever', async () => {
    vi.useFakeTimers();
    try {
      const { startLiability } = await import('../liability/boot.js'); const rt = await boot();
      const { liability } = await startLiability({ getDb: () => fakeQueryDb(), services: rt.services, disputeReader: { get: () => new Promise(() => {}), listAgentDisputes: async () => [] } });
      const asked = expect(liability.service.disputes.get('PDS-1')).rejects.toMatchObject({ code: 'kya_store_timeout' });
      await vi.advanceTimersByTimeAsync(60000); await asked;
    } finally { vi.useRealTimers(); }
  });
});
