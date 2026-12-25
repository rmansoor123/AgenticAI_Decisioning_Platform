// Plan P3 Task 10: disputes start after ingestion and prevention, never stop them, report a code for every failure, boot
// without migration 028, and stop within the shared bound; the real startDisputes wires a full component.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'fs';
const { dbRef } = vi.hoisted(() => ({ dbRef: { current: null } }));
vi.mock('../../../shared/common/database-factory.js', () => ({ getDbOps: () => dbRef.current }));
import { startPaymentsServices, stopPaymentsServices } from '../boot.js';
import { setPaymentsRuntime, getPaymentsRuntime } from '../runtime.js';
import { startDisputes } from '../disputes/boot.js';
import { DISPUTES_STATUS_KEYS, DRAFTER_STATUS_KEYS } from '../status-view.js';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { TEST_KEY } from './helpers/events.js';
import { disputeEvent } from './helpers/dispute-events.js';
import { seedCheckout } from './helpers/dispute-world.js';
import { normalizeDisputeEvent } from '../../../agents/core/payment-risk/dispute-event.js';
import { isKnownReason } from '../disputes/reasons.js';
import { EVIDENCE_WEIGHTS } from '../disputes/evidence-config.js';
import { disputeIdFor } from '../disputes/ids.js';
import { createSimulatedIssuerDecider } from '../simulator/issuer-decision.js';

const fakeIngestion = () => ({ start: vi.fn(async () => {}), stop: vi.fn(async () => {}), status: () => ({ keyId: 'abcd1234' }), setPrevention: vi.fn() });
const fakePrevention = () => ({ start: vi.fn(), stop: vi.fn(async () => {}), status: () => ({}) });
const component = (over = {}) => ({ service: {}, drafter: null, status: () => ({ opened: 0 }), stop: vi.fn(async () => {}), ...over });
const opts = (over = {}) => ({
  env: { PAYMENTS_HASH_KEY: TEST_KEY }, getDb: () => ({ count: vi.fn(async () => 0) }), getStreaming: vi.fn(async () => ({ createConsumerGroup: vi.fn() })), getStreamingBackendType: () => 'kafka',
  createIngestion: vi.fn(() => fakeIngestion()), loadPrevention: async () => ({ createPaymentsPrevention: () => fakePrevention() }),
  loadDisputes: async () => ({ startDisputes: async () => ({ status: { enabled: true, reason: null }, drafterStatus: { enabled: false, reason: 'disabled_by_env' }, component: component() }) }),
  log: vi.fn(), ...over
});
beforeEach(() => setPaymentsRuntime(null));

describe('disputes boot', () => {
  it('starts after ingestion and prevention and logs the drafter state', async () => {
    const o = opts();
    const rt = await startPaymentsServices(o);
    expect(rt.disputesStatus).toEqual({ enabled: true, reason: null });
    expect(rt.drafterStatus).toEqual({ enabled: false, reason: 'disabled_by_env' });
    expect(rt.disputes).toBeTruthy();
    expect(o.log).toHaveBeenCalledWith('[payments] disputes on (Kafka payments.disputes, group payments-disputes; drafter off)');
  });
  it.each([
    [{ env: { PAYMENTS_HASH_KEY: TEST_KEY, PAYMENTS_DISPUTES: 'false' } }, 'disabled_by_env'],
    [{ getDb: () => ({ count: async (t) => { if (t === 'pay_disputes') throw Object.assign(new Error('relation "pay_disputes" does not exist'), { code: '42P01' }); return 0; } }) }, 'migration_028_missing'],
    [{ getDb: () => ({ count: async (t) => { if (t === 'financial_ledger') throw Object.assign(new Error('relation "financial_ledger" does not exist'), { code: '42P01' }); return 0; } }) }, 'migration_028_missing'],
    [{ getDb: () => ({ count: async (t) => { if (t === 'pay_losses') throw Object.assign(new Error('x'), { code: 'ECONNRESET' }); return 0; } }) }, 'db_probe_failed:ECONNRESET'],
    [{ loadDisputes: async () => { throw Object.assign(new Error('bad'), { code: 'reason_table_invalid' }); } }, 'config_invalid:reason_table_invalid'],
    [{ loadDisputes: async () => ({ startDisputes: async () => { throw Object.assign(new Error('x'), { code: 'KAFKA_DOWN' }); } }) }, 'start_failed:KAFKA_DOWN']
  ])('stays OFF with a code while ingestion and prevention stay on: %#', async (over, reason) => {
    const o = opts(over);
    const rt = await startPaymentsServices(o);
    expect(rt.ingestionStatus).toEqual({ enabled: true, reason: null });
    expect(rt.preventionStatus).toEqual({ enabled: true, reason: null });
    expect(rt.disputesStatus).toEqual({ enabled: false, reason });
    expect(rt.disputes).toBeNull();
    expect(o.log).toHaveBeenCalledWith(`[payments] disputes OFF: ${reason}`);
  });
  it('ingestion OFF -> disputes ingestion_off (nothing loaded)', async () => {
    const loadDisputes = vi.fn();
    const rt = await startPaymentsServices(opts({ env: { PAYMENTS_HASH_KEY: TEST_KEY, PAYMENTS_INGESTION: 'false' }, loadDisputes }));
    expect(rt.disputesStatus).toEqual({ enabled: false, reason: 'ingestion_off' });
    expect(loadDisputes).not.toHaveBeenCalled();
  });
  it('the decider factory reaches startDisputes; stop stops the component within the shared bound', async () => {
    const createIssuerDecider = vi.fn(() => ({ decide: () => null }));
    const comp = component();
    const startD = vi.fn(async () => ({ status: { enabled: true, reason: null }, drafterStatus: { enabled: false, reason: 'disabled_by_env' }, component: comp }));
    await startPaymentsServices(opts({ createIssuerDecider, loadDisputes: async () => ({ startDisputes: startD }) }));
    expect(startD.mock.calls[0][0].createIssuerDecider).toBe(createIssuerDecider);
    expect(await stopPaymentsServices({ log: vi.fn() })).toBe('stopped');
    expect(comp.stop).toHaveBeenCalledWith({ timeoutMs: 1000 });
    expect(getPaymentsRuntime().disputesStatus).toEqual({ enabled: false, reason: 'stopped' });
  });
  it('the agent evidence port reaches startDisputes only when the gateway gives one, and startDisputes hands it to the evidence builder', async () => {
    const agentEvidence = async () => null;
    const startD = vi.fn(async () => ({ status: { enabled: true, reason: null }, drafterStatus: { enabled: false, reason: 'disabled_by_env' }, component: component() }));
    await startPaymentsServices(opts({ agentEvidence, loadDisputes: async () => ({ startDisputes: startD }) }));
    expect(startD.mock.calls[0][0].agentEvidence).toBe(agentEvidence);
    setPaymentsRuntime(null);
    await startPaymentsServices(opts({ loadDisputes: async () => ({ startDisputes: startD }) }));
    expect(startD.mock.calls[1][0]).not.toHaveProperty('agentEvidence');
    const db = fakeQueryDb();
    const streaming = { createConsumerGroup: () => ({ addConsumer: vi.fn(), removeConsumer: vi.fn(), poll: vi.fn(async () => []) }) };
    for (const port of [agentEvidence, undefined]) {
      const { component: c } = await startDisputes({ env: {}, getDb: () => db, streaming, agentEvidence: port, log: vi.fn() });
      expect(c.service.evidence.agentEvidence).toBe(port ?? null);
      await c.stop({ timeoutMs: 1000 });
    }
  });
  it('a hung disputes stop is bounded', async () => {
    await startPaymentsServices(opts({ loadDisputes: async () => ({ startDisputes: async () => ({ status: { enabled: true, reason: null }, drafterStatus: { enabled: false, reason: 'disabled_by_env' }, component: component({ stop: () => new Promise(() => {}) }) }) }) }));
    const log = vi.fn();
    expect(await stopPaymentsServices({ timeoutMs: 30, log })).toBe('timeout');
    expect(log).toHaveBeenCalledWith('[payments] disputes stop: stop_timeout');
  });
});

describe('startDisputes (real wiring, fakes for Kafka and the db)', () => {
  it('builds a full component; drafter off by default; every status key is whitelisted', async () => {
    const db = fakeQueryDb();
    const group = { addConsumer: vi.fn(), removeConsumer: vi.fn(), poll: vi.fn(async () => []) };
    const r = await startDisputes({ env: {}, getDb: () => db, streaming: { createConsumerGroup: () => group }, createIssuerDecider: () => ({ decide: () => null }), log: () => {} });
    expect(r.status).toEqual({ enabled: true, reason: null });
    expect(r.drafterStatus).toEqual({ enabled: false, reason: 'disabled_by_env' });
    expect(r.component.drafter).toBeNull();
    expect(r.component.service.decider).toBeTruthy();
    const keys = Object.keys(r.component.status());
    expect(keys.filter(k => !(k in DISPUTES_STATUS_KEYS))).toEqual([]);
    expect(Object.keys(DRAFTER_STATUS_KEYS)).toContain('chargedUsd');
    await r.component.stop({ timeoutMs: 1000 });
    expect(group.removeConsumer).toHaveBeenCalled();
  });
});

describe('startDisputes single instances (A17, A19)', () => {
  const group = () => ({ addConsumer: vi.fn(), removeConsumer: vi.fn(), poll: vi.fn(async () => []) });
  it('A17: boot builds ONE LossService; the dispute service uses that same instance and the component exposes it', async () => {
    const r = await startDisputes({ env: {}, getDb: () => fakeQueryDb(), streaming: { createConsumerGroup: group }, createIssuerDecider: () => ({ decide: () => null }), log: () => {} });
    expect(r.component.losses).toBeTruthy();
    expect(r.component.service.losses).toBe(r.component.losses);
    expect(r.component.losses.ledger).toBe(r.component.ledger);
    await r.component.stop({ timeoutMs: 1000 });
  });
  it('A19: the decider is built with the service weights object, so submission.strength equals outcome.strength', async () => {
    const db = fakeQueryDb();
    dbRef.current = db;
    const clock = { t: Date.parse('2026-12-20T12:00:30.000Z') };
    const factory = vi.fn((o) => createSimulatedIssuerDecider(o));
    const r = await startDisputes({ env: {}, getDb: () => db, streaming: { createConsumerGroup: group }, createIssuerDecider: factory, clock: () => clock.t, log: () => {} });
    const svc = r.component.service;
    expect(factory.mock.calls[0][0].weights).toBe(EVIDENCE_WEIGHTS);
    expect(svc.weights).toBe(EVIDENCE_WEIGHTS);
    expect(r.component.service.evidence.weights).toBe(EVIDENCE_WEIGHTS);
    await seedCheckout(db);
    await svc.intake(normalizeDisputeEvent(disputeEvent(), { isKnownReason }).event);
    const D = disputeIdFor('PDR-TEST-000001');
    await svc.approvePacket({ disputeId: D, packetVersion: 1, reviewer: { reviewerId: 'ana' } });
    clock.t = Date.parse('2026-12-20T12:02:00.000Z');
    await svc.submit({ disputeId: D, packetVersion: 1, reviewer: { reviewerId: 'bob' } });
    clock.t = Date.parse('2026-12-20T12:07:00.000Z');
    await svc.sweep();
    const d = db.tables.get('pay_disputes').get(D).data;
    expect(['won', 'lost']).toContain(d.state);
    expect(d.outcome.decidedBy).toBe('simulated_issuer');
    expect(d.submission.strength).toBeGreaterThan(0);
    expect(d.outcome.strength).toBe(d.submission.strength);
    await r.component.stop({ timeoutMs: 1000 });
  });
});

describe('gateway wiring (text only; the gateway is never started)', () => {
  const src = readFileSync(new URL('../../../gateway/server.js', import.meta.url), 'utf8');
  it('imports the simulated issuer decider and injects it into startPaymentsServices', () => {
    expect(src).toContain("import { createSimulatedIssuerDecider } from '../services/payments/simulator/issuer-decision.js';");
    expect(src).toMatch(/await startPaymentsServices\(\{[^}]*createIssuerDecider: createSimulatedIssuerDecider \}\);/);
  });
});
