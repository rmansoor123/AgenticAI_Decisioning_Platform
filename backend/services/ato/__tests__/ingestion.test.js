import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { deviceIdFor } from '../../../agents/core/account-security/devices.js';
import { IpReputationStore } from '../../../agents/core/account-security/ip-reputation.js';
import { createAtoIngestion } from '../ingestion.js';
import { ATO_WEIGHTS_V1 } from '../scoring.js';   // these tests pin ATO-1 (v1) numbers
import { IdentityStore } from '../identity-store.js';

const RUN = 'SIM-1-TEST';
const FP = `fp:${RUN}:SLR-T1:0`;
const raw = (n, over = {}) => ({ schemaVersion: 1, eventId: `AEV-T-${String(n).padStart(6, '0')}`, type: 'LOGIN_SUCCESS', sellerId: 'SLR-T1', sessionId: 'SES-T-1', deviceFingerprint: FP, ip: '198.19.0.7', geo: { city: 'Amsterdam', country: 'NL' }, userAgent: 'Mozilla/5.0\u0007 test', outcome: 'success', mfaMethod: null, channel: 'web', change: null, amount: null, ts: '2026-12-10T10:00:00.000Z', simulated: true, runId: RUN, ...over });
const identity = { sellerId: 'SLR-T1', country: 'NL', email: 'slr-t1@example.test', phone: '+1-555-0101', mfa: { enabled: false, method: null, enrolledAt: null }, bank: { token: 'btok_initial_0001', last4: '1111' }, passwordChangedAt: '2026-10-01T00:00:00.000Z', state: 'ACTIVE', lockReason: null, watchUntil: null, runId: RUN, simulated: true, createdAt: '2026-11-26T00:00:00.000Z' };
const rows = (db, t) => [...(db.tables.get(t)?.values() || [])].map(r => r.data);

let db, ing, log;
beforeEach(async () => {
  db = fakeQueryDb({ appendOnly: [{ table: 'account_change_journal', allowDelete: (d) => d.simulated === true }] });
  log = vi.fn();
  ing = createAtoIngestion({ weights: ATO_WEIGHTS_V1, getDb: () => db, getThresholds: () => ({ AUTO_APPROVE_MAX_RISK: 30, AUTO_REJECT_MIN_RISK: 66 }), log, clock: () => Date.parse('2026-12-12T00:00:00.000Z') });
  await new IdentityStore({ getDb: () => db }).provision({ ...identity });
  await new IpReputationStore({ getDb: () => db }).save({ ip: '198.19.0.7', asn: 'AS64503', networkType: 'hosting', abuseScore: 70, source: 'simulated', runIds: [RUN], runId: RUN, simulated: true });
});

describe('AtoIngestion.ingest', () => {
  it('scores a first login (versioned, banded) and writes event, device and session; never stores the fingerprint', async () => {
    const r = await ing.ingest(raw(1));
    expect(r.status).toBe('ingested');
    expect(r.score).toMatchObject({ value: 39, band: 'grey', weightsVersion: 'ato-weights-v1', featuresVersion: 'ato-features-v2', bands: { greyFrom: 31, highFrom: 66 } });
    expect(r.score.factors.map(f => f.feature)).toEqual(['device_new', 'network_risk', 'ip_abuse', 'mfa_method']);   // 20 + 10.5 + 5 + 3.5
    const [ev] = rows(db, 'auth_events');
    expect(ev).toMatchObject({ eventId: 'AEV-T-000001', networkType: 'hosting', asn: 'AS64503', userAgent: 'Mozilla/5.0 test', runId: RUN, simulated: true, ingestedAt: '2026-12-12T00:00:00.000Z' });
    expect(rows(db, 'auth_devices')).toEqual([expect.objectContaining({ deviceId: deviceIdFor('SLR-T1', FP), loginCount: 1, trust: 'known', firstSeen: '2026-12-10T10:00:00.000Z', runId: RUN })]);
    expect(rows(db, 'auth_sessions')).toEqual([expect.objectContaining({ sessionId: 'SES-T-1', status: 'ACTIVE', riskScore: 39, riskBand: 'grey', geo: expect.objectContaining({ lat: 52.3676 }) })]);
    expect(JSON.stringify([...db.tables.entries()].map(([t, m]) => [t, [...m.values()]]))).not.toContain(FP);
  });

  it('is idempotent by event id: a re-delivered event changes nothing', async () => {
    await ing.ingest(raw(1));
    expect((await ing.ingest(raw(1))).status).toBe('duplicate');
    expect(rows(db, 'auth_devices')[0].loginCount).toBe(1);
    expect(rows(db, 'auth_events')).toHaveLength(1);
    expect(ing.status()).toMatchObject({ received: 2, ingested: 1, duplicates: 1 });
  });

  it('journals changes with before/after, updates the identity, and catches an in-session device switch', async () => {
    await ing.ingest(raw(1));
    const email = await ing.ingest(raw(2, { type: 'EMAIL_CHANGED', ts: '2026-12-10T10:05:00.000Z', change: { field: 'email', after: 'slr-t1.new@example.test' } }));
    expect(email.score).toMatchObject({ value: 38, band: 'grey' });   // untrusted device 15 + hosting 10.5 + abuse 5 + action 7 = 37.5
    const bank = await ing.ingest(raw(3, { type: 'BANK_CHANGED', deviceFingerprint: 'atk:other', ts: '2026-12-10T10:09:00.000Z', change: { field: 'bank', after: { token: 'btok_attacker_0099', last4: '9999' } } }));
    expect(bank.score).toMatchObject({ value: 77, band: 'high', critical: ['session_mismatch'] });   // 20 + 10.5 + 5 + 6 + 10 + 25 = 76.5
    const journal = rows(db, 'account_change_journal');
    expect(journal).toEqual([
      expect.objectContaining({ entryId: 'JRN-AEV-T-000002', field: 'email', before: 'slr-t1@example.test', after: 'slr-t1.new@example.test', actor: 'seller', sessionId: 'SES-T-1', runId: RUN, simulated: true }),
      expect.objectContaining({ entryId: 'JRN-AEV-T-000003', field: 'bank', before: { token: 'btok_initial_0001', last4: '1111' }, after: { token: 'btok_attacker_0099', last4: '9999' } })
    ]);
    const idt = rows(db, 'seller_identities')[0];
    expect(idt).toMatchObject({ email: 'slr-t1.new@example.test', bank: { last4: '9999' } });
    expect(rows(db, 'auth_sessions')[0]).toMatchObject({ riskScore: 77, riskBand: 'high' });
  });

  it('records non-scored types without a score and applies session lifecycle', async () => {
    await ing.ingest(raw(1));
    const mfa = await ing.ingest(raw(2, { type: 'MFA_CHALLENGE_ISSUED', sessionId: null, mfaMethod: 'push', outcome: null, ts: '2026-12-10T11:00:00.000Z' }));
    expect(mfa).toMatchObject({ status: 'ingested', score: null });
    expect(rows(db, 'auth_devices')[0].challengeCount).toBe(1);
    await ing.ingest(raw(3, { type: 'SESSION_EXPIRED', outcome: null, ts: '2026-12-10T18:00:00.000Z' }));
    expect(rows(db, 'auth_sessions')[0].status).toBe('EXPIRED');
  });

  it('rejects untagged, unknown-account and malformed events and counts them by reason', async () => {
    expect(await ing.ingest(raw(1, { simulated: false }))).toMatchObject({ status: 'rejected', reason: 'not_simulated' });
    expect(await ing.ingest(raw(2, { sellerId: 'SLR-NOBODY' }))).toMatchObject({ status: 'rejected', reason: 'unknown_identity' });
    expect(await ing.ingest('not json')).toMatchObject({ status: 'rejected', reason: 'not_an_object' });
    expect(ing.status().rejectedBy).toEqual({ not_simulated: 1, unknown_identity: 1, not_an_object: 1 });
    expect(rows(db, 'auth_events')).toHaveLength(0);
  });

  it('isolates store failures: never throws, logs only the id and an error code', async () => {
    const broken = { ...db, insert: async (t, ...a) => { if (t === 'auth_events') throw Object.assign(new Error('boom slr-t1@example.test'), { code: 'ECONNRESET' }); return db.insert(t, ...a); } };
    const ing2 = createAtoIngestion({ weights: ATO_WEIGHTS_V1, getDb: () => broken, getThresholds: () => ({}), log });
    expect(await ing2.ingest(raw(1))).toEqual({ status: 'failed', eventId: 'AEV-T-000001', reason: 'ECONNRESET' });
    expect(log).toHaveBeenCalledWith('[ato] ingest failed for AEV-T-000001: ECONNRESET');
    expect(JSON.stringify(log.mock.calls)).not.toContain('@example.test');
    expect(ing2.status()).toMatchObject({ failed: 1, lastFailureCode: 'ECONNRESET' });
  });

  it('F8: a transient failure is retried once and does not double-apply device counters', async () => {
    let failures = 1;
    const flaky = { ...db, insert: async (t, ...a) => { if (t === 'auth_events' && failures > 0) { failures--; throw Object.assign(new Error('blip'), { code: 'ECONNRESET' }); } return db.insert(t, ...a); } };
    const ing2 = createAtoIngestion({ weights: ATO_WEIGHTS_V1, getDb: () => flaky, getThresholds: () => ({}), log, clock: () => Date.parse('2026-12-12T00:00:00.000Z') });
    const r = await ing2.ingest(raw(1));
    expect(r).toMatchObject({ status: 'ingested', eventId: 'AEV-T-000001' });
    expect(r.score.value).toBe(39);   // the retry still scores as a first sighting of the device
    expect(rows(db, 'auth_devices')[0].loginCount).toBe(1);
    expect(rows(db, 'auth_events')).toHaveLength(1);
    expect(ing2.status()).toMatchObject({ received: 1, ingested: 1, failed: 0, retried: 1, lastFailureCode: null });
    expect(log).not.toHaveBeenCalled();
  });

  it('F8: a persistent failure is attempted exactly twice, then counted as failed (never a silent drop)', async () => {
    let attempts = 0;
    const broken = { ...db, insert: async (t, ...a) => { if (t === 'auth_events') { attempts++; throw Object.assign(new Error('down'), { code: 'ECONNRESET' }); } return db.insert(t, ...a); } };
    const ing2 = createAtoIngestion({ weights: ATO_WEIGHTS_V1, getDb: () => broken, getThresholds: () => ({}), log });
    expect((await ing2.ingest(raw(1))).status).toBe('failed');
    expect(attempts).toBe(2);
    expect(rows(db, 'auth_devices')[0].loginCount).toBe(1);   // the partial write of attempt 1 is not re-applied by attempt 2
    expect(ing2.status()).toMatchObject({ received: 1, failed: 1, retried: 1, ingested: 0 });
  });

  it('a later re-delivery after a failed partial write completes without double counting', async () => {
    let down = true;
    const flaky = { ...db, insert: async (t, ...a) => { if (t === 'auth_events' && down) throw Object.assign(new Error('down'), { code: 'ECONNRESET' }); return db.insert(t, ...a); } };
    const ing2 = createAtoIngestion({ weights: ATO_WEIGHTS_V1, getDb: () => flaky, getThresholds: () => ({}), log });
    const change = raw(2, { type: 'EMAIL_CHANGED', ts: '2026-12-10T10:05:00.000Z', change: { field: 'email', after: 'slr-t1.new@example.test' } });
    expect((await ing2.ingest(change)).status).toBe('failed');
    down = false;
    expect((await ing2.ingest(change)).status).toBe('ingested');
    expect(rows(db, 'account_change_journal')).toEqual([expect.objectContaining({ entryId: 'JRN-AEV-T-000002', before: 'slr-t1@example.test', after: 'slr-t1.new@example.test' })]);
    expect(rows(db, 'auth_events')).toHaveLength(1);
  });

  it.each([['newline', 'AEV-T-1\nslr-t1@example.test'], ['500 chars', 'A'.repeat(500)], ['non-string', 42]])('M5: a rejected event echoes its id only when it matches the event-id pattern (%s)', async (_n, eventId) => {
    expect(await ing.ingest(raw(1, { eventId, simulated: false }))).toEqual({ status: 'rejected', eventId: null, reason: expect.stringMatching(/^(event_id|not_simulated)$/) });
  });
  it('M5: a rejected event with a valid id echoes it', async () => {
    expect(await ing.ingest(raw(7, { simulated: false }))).toEqual({ status: 'rejected', eventId: 'AEV-T-000007', reason: 'not_simulated' });
  });

  it('accepts a JSON string message value (in-process engine) and rejects unparseable strings', async () => {
    expect((await ing.ingest(JSON.stringify(raw(1)))).status).toBe('ingested');
    expect(await ing.ingest('{"broken"')).toMatchObject({ status: 'rejected', reason: 'not_an_object' });
  });
  it('ATO-4: the stored score never carries the signals (ruling 10: sibling fields only, score shape unchanged)', async () => {
    const r = await ing.ingest(raw(1));
    expect(r.status).toBe('ingested');
    const [ev] = rows(db, 'auth_events');
    expect(ev.score).toBeTruthy();
    expect(Object.keys(ev.score)).not.toContain('signal');
    expect(Object.keys(ev.score)).not.toContain('raw');
    expect(r.score.signal).toBeUndefined();
  });
});

describe('AtoIngestion consumer loop (Kafka stubbed)', () => {
  it('consumes auth.events on group ato-ingestion, in order, and reports status', async () => {
    const queue = [raw(1), raw(2, { type: 'LOGIN_FAILED', sessionId: null, outcome: 'failure', ts: '2026-12-10T10:01:00.000Z' })].map(value => ({ value }));
    const group = { addConsumer: vi.fn(), poll: vi.fn((_id, n) => queue.splice(0, n)) };
    const streaming = { createConsumerGroup: vi.fn(() => group) };
    await ing.start({ streaming });
    expect(streaming.createConsumerGroup).toHaveBeenCalledWith('ato-ingestion', 'auth.events');
    expect(group.addConsumer).toHaveBeenCalled();
    expect(await ing._poll()).toBe(2);
    expect(rows(db, 'auth_events').map(e => e.type)).toEqual(['LOGIN_SUCCESS', 'LOGIN_FAILED']);
    expect(ing.status()).toMatchObject({ consuming: true, ingested: 2, topic: 'auth.events', groupId: 'ato-ingestion' });
    expect(ing.status().latencyMs.samples).toBe(2);
    await ing.stop();
    expect(ing.status().consuming).toBe(false);
  });
  it('F2: consumerReady reflects the Kafka consumer (a failed background consumer is visible, not reported as consuming)', async () => {
    const kafkaGroup = { addConsumer: vi.fn(), poll: vi.fn(() => []), _kafkaConsumer: null };
    expect(ing.status()).toMatchObject({ consuming: false, consumerReady: false });
    await ing.start({ streaming: { createConsumerGroup: () => kafkaGroup } });
    expect(ing.status()).toMatchObject({ consuming: false, consumerReady: false });
    kafkaGroup._kafkaConsumer = {};
    expect(ing.status()).toMatchObject({ consuming: true, consumerReady: true });
    await ing.stop();
    expect(ing.status()).toMatchObject({ consuming: false, consumerReady: false });   // stopped: the group handle is released
  });
  it('F2: an in-process consumer group (no Kafka consumer property) is ready once created', async () => {
    await ing.start({ streaming: { createConsumerGroup: () => ({ addConsumer: vi.fn(), poll: vi.fn(() => []) }) } });
    expect(ing.status()).toMatchObject({ consuming: true, consumerReady: true });
    await ing.stop();
  });
  it('M2/M3: a failing poll backs off exponentially (250 ms -> 10 s), logs once per step with the code only, and resets on success', async () => {
    vi.useFakeTimers();
    try {
      let fail = true;
      const group = { addConsumer: vi.fn(), poll: vi.fn(async () => { if (fail) throw Object.assign(new Error('kafka down for slr-t1@example.test'), { code: 'KAFKA_DOWN' }); return []; }) };
      const ing3 = createAtoIngestion({ weights: ATO_WEIGHTS_V1, getDb: () => db, getThresholds: () => ({}), log, pollMs: 250 });
      await ing3.start({ streaming: { createConsumerGroup: () => group } });
      const steps = [250, 500, 1000, 2000, 4000, 8000, 10000, 10000, 10000];
      let delay = 250;
      for (const [i, expected] of steps.entries()) {
        await vi.advanceTimersByTimeAsync(delay - 1);
        expect(group.poll).toHaveBeenCalledTimes(i);          // not polled before the backoff elapsed
        await vi.advanceTimersByTimeAsync(1);
        expect(group.poll).toHaveBeenCalledTimes(i + 1);
        expect(ing3.status().pollBackoffMs).toBe(expected);
        delay = expected;
      }
      expect(log).toHaveBeenCalledTimes(7);                    // one line per backoff step; repeats at the 10 s cap are silent
      expect(new Set(log.mock.calls.map(c => c[0]))).toEqual(new Set(['[ato] ingestion poll failed: KAFKA_DOWN']));
      expect(JSON.stringify(log.mock.calls)).not.toContain('@');
      expect(ing3.status()).toMatchObject({ lastPollErrorCode: 'KAFKA_DOWN' });
      fail = false;
      await vi.advanceTimersByTimeAsync(10000);
      expect(ing3.status()).toMatchObject({ pollBackoffMs: 0, lastPollErrorCode: null });
      const calls = group.poll.mock.calls.length;
      await vi.advanceTimersByTimeAsync(250);                   // back to the normal cadence
      expect(group.poll).toHaveBeenCalledTimes(calls + 1);
      fail = true;
      await vi.advanceTimersByTimeAsync(250);
      expect(ing3.status().pollBackoffMs).toBe(250);           // backoff restarts from the first step
      expect(log).toHaveBeenCalledTimes(8);
      await ing3.stop();
    } finally {
      vi.useRealTimers();
    }
  });
  it('M2: stop() waits for an in-flight poll, releases the consumer, and nothing polls afterwards', async () => {
    vi.useFakeTimers();
    try {
      let release;
      const group = { addConsumer: vi.fn(), removeConsumer: vi.fn(), poll: vi.fn(() => new Promise(r => { release = r; })) };
      const ing3 = createAtoIngestion({ weights: ATO_WEIGHTS_V1, getDb: () => db, getThresholds: () => ({}), log, pollMs: 250 });
      await ing3.start({ streaming: { createConsumerGroup: () => group } });
      await vi.advanceTimersByTimeAsync(250);
      expect(group.poll).toHaveBeenCalledTimes(1);
      let stopped = false;
      const p = ing3.stop().then(() => { stopped = true; });
      expect(ing3.status()).toMatchObject({ consuming: false });
      await vi.advanceTimersByTimeAsync(0);
      expect(stopped).toBe(false);                             // still waiting on the in-flight poll
      expect(group.removeConsumer).not.toHaveBeenCalled();
      release([{ value: raw(1) }]);
      await p;
      expect(stopped).toBe(true);
      expect(rows(db, 'auth_events')).toHaveLength(1);          // the in-flight batch completed
      expect(group.removeConsumer).toHaveBeenCalledWith(group.addConsumer.mock.calls[0][0]);
      expect(ing3.status()).toMatchObject({ consuming: false, consumerReady: false });
      expect(await ing3._poll()).toBe(0);
      await vi.advanceTimersByTimeAsync(5000);
      expect(group.poll).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
  it('refuses to start without a streaming engine', async () => {
    await expect(ing.start({ streaming: null })).rejects.toMatchObject({ code: 'streaming_unavailable' });
  });
});
