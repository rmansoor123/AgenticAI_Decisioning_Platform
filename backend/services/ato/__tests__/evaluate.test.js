// /evaluate thin wrapper (R7; plan ATO-2 ruling 15): one simulated-tagged auth event for a seller with an identity,
// through Kafka (the ATO-1 pipeline); mapped types only; never throws; no PII in logs.
import { describe, it, expect, vi } from 'vitest';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { normalizeAuthEvent } from '../../../agents/core/account-security/event-schema.js';
import { IdentityStore } from '../identity-store.js';
import { createAtoIngestion } from '../ingestion.js';
import { createEvaluateRecorder, EVALUATE_TYPE_MAP } from '../evaluate.js';
import { EVALUATE_EVENT_PREFIX } from '../constants.js';

const NOW = Date.parse('2026-12-13T09:00:00.000Z');
const setup = async ({ ingestionOn = true, produce = vi.fn(async () => {}) } = {}) => {
  const db = fakeQueryDb();
  await new IdentityStore({ getDb: () => db }).provision({ sellerId: 'SLR-V1', country: 'US', email: 'slr-v1@example.test', phone: '+1-555-0102', mfa: { enabled: false, method: null, enrolledAt: null }, bank: { token: 'btok_v1_00000001', last4: '1234' }, state: 'ACTIVE', runId: 'SIM-1212-20261213T0117', simulated: true });
  const runtime = { ingestionStatus: { enabled: ingestionOn, reason: ingestionOn ? null : 'stopped' }, streaming: { produce } };
  let n = 0;
  const rec = createEvaluateRecorder({ getDb: () => db, getRuntime: () => runtime, clock: () => NOW, rand: () => `r${++n}`, log: vi.fn() });
  return { db, produce, rec };
};

describe('createEvaluateRecorder', () => {
  it('produces one auth event (key sellerId) tagged with the identity\'s run, that the ingestion validator accepts', async () => {
    const { produce, rec } = await setup();
    const r = await rec.record({ sellerId: 'SLR-V1', eventType: 'LOGIN_ATTEMPT', deviceInfo: { fingerprint: 'FP-ABC' }, location: { country: 'US' } });
    expect(r).toEqual({ status: 'produced', eventId: `${EVALUATE_EVENT_PREFIX}r1` });
    const [[topic, key, ev]] = produce.mock.calls;
    expect([topic, key]).toEqual(['auth.events', 'SLR-V1']);
    expect(ev).toEqual({ schemaVersion: 1, eventId: 'AEV-EVAL-r1', type: 'LOGIN_SUCCESS', sellerId: 'SLR-V1', sessionId: 'SES-EVAL-r2', deviceFingerprint: 'FP-ABC', ip: null, geo: { country: 'US', city: null }, userAgent: null, outcome: 'success', mfaMethod: null, channel: 'web', change: null, amount: null, ts: '2026-12-13T09:00:00.000Z', simulated: true, runId: 'SIM-1212-20261213T0117' });
    expect(normalizeAuthEvent(ev, { accountField: 'sellerId' }).ok).toBe(true);
  });
  it('maps only types that need no change payload; everything else is skipped with a reason', async () => {
    const { produce, rec } = await setup();
    expect(EVALUATE_TYPE_MAP).toMatchObject({ LOGIN: 'LOGIN_SUCCESS', SESSION_START: 'LOGIN_SUCCESS', LOGIN_FAILED: 'LOGIN_FAILED', PASSWORD_CHANGE: 'PASSWORD_RESET_COMPLETED' });
    expect((await rec.record({ sellerId: 'SLR-V1', eventType: 'password_change' }))).toMatchObject({ status: 'produced' });
    expect(produce.mock.calls[0][2]).toMatchObject({ type: 'PASSWORD_RESET_COMPLETED', sessionId: null, geo: null, deviceFingerprint: null });
    for (const t of ['BANK_CHANGE', 'EMAIL_CHANGE', 'MFA_DISABLED', 'API_KEY_CREATED', undefined]) expect(await rec.record({ sellerId: 'SLR-V1', eventType: t })).toEqual({ status: 'skipped', reason: 'unmapped_type' });
    expect(rec.stats.skippedBy.unmapped_type).toBe(5);
  });
  it('skips sellers without an identity, invalid ids, and an ingestion that is off; never reads the db then', async () => {
    const { rec } = await setup();
    expect(await rec.record({ sellerId: 'SLR-NOBODY', eventType: 'LOGIN' })).toEqual({ status: 'skipped', reason: 'no_identity' });
    expect(await rec.record({ sellerId: "x'; DROP", eventType: 'LOGIN' })).toEqual({ status: 'skipped', reason: 'invalid_seller' });
    const off = await setup({ ingestionOn: false });
    const before = off.db.calls.length;   // provisioning in setup already read the db
    expect(await off.rec.record({ sellerId: 'SLR-V1', eventType: 'LOGIN' })).toEqual({ status: 'skipped', reason: 'ingestion_off' });
    expect(off.db.calls.length).toBe(before);
  });
  it('a bad fingerprint or country is dropped, not forwarded', async () => {
    const { produce, rec } = await setup();
    await rec.record({ sellerId: 'SLR-V1', eventType: 'LOGIN', deviceInfo: { fingerprint: 'x'.repeat(500) }, location: { country: 'United States' } });
    expect(produce.mock.calls[0][2]).toMatchObject({ deviceFingerprint: null, geo: null });
  });
  it('a produce failure is reported by code only and never throws', async () => {
    const log = vi.fn();
    const db = fakeQueryDb();
    await new IdentityStore({ getDb: () => db }).provision({ sellerId: 'SLR-V1', runId: 'SIM-1-X', simulated: true, state: 'ACTIVE' });
    const rec = createEvaluateRecorder({ getDb: () => db, getRuntime: () => ({ ingestionStatus: { enabled: true }, streaming: { produce: async () => { throw Object.assign(new Error('broker kafka://u:secret@host'), { code: 'KAFKA_DOWN' }); } } }), log });
    expect(await rec.record({ sellerId: 'SLR-V1', eventType: 'LOGIN' })).toEqual({ status: 'failed', reason: 'KAFKA_DOWN' });
    expect(log).toHaveBeenCalledWith('[ato] /evaluate auth event failed: KAFKA_DOWN');
    expect(JSON.stringify(log.mock.calls)).not.toContain('secret');
  });
  it('the produced event is ingested by the ATO-1 pipeline under the identity\'s run (cleanup by run removes it)', async () => {
    const { db, produce, rec } = await setup();
    await rec.record({ sellerId: 'SLR-V1', eventType: 'LOGIN', deviceInfo: { fingerprint: 'FP-1' }, location: { country: 'US' } });
    const ing = createAtoIngestion({ getDb: () => db, getThresholds: () => ({}), log: vi.fn() });
    expect((await ing.ingest(produce.mock.calls[0][2])).status).toBe('ingested');
    expect([...db.tables.get('auth_events').values()][0].data).toMatchObject({ eventId: 'AEV-EVAL-r1', runId: 'SIM-1212-20261213T0117', simulated: true });
  });
});
