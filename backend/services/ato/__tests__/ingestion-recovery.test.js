// Plan ATO-3 rulings 12, 13: while an analyst holds the account in RECOVERING, sensitive changes, password-reset
// completions and payout requests are recorded and scored but never applied; logins get revoked sessions. Notifications
// fire after the commit marker, never block, and an executor sends step_up_issued only for an applied challenge.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { IpReputationStore } from '../../../agents/core/account-security/ip-reputation.js';
import { createAtoIngestion } from '../ingestion.js';
import { ATO_WEIGHTS_V1 } from '../scoring.js';
import { IdentityStore } from '../identity-store.js';
import { ActionExecutor } from '../executor.js';
import { BLOCKED_WHILE_RECOVERING } from '../constants.js';

const RUN = 'SIM-3-ING';
const raw = (n, over = {}) => ({ schemaVersion: 1, eventId: `AEV-R-${String(n).padStart(6, '0')}`, type: 'LOGIN_SUCCESS', sellerId: 'SLR-R1', sessionId: 'SES-R-1', deviceFingerprint: `fp:${RUN}:0`, ip: '198.19.0.7', geo: { city: 'Amsterdam', country: 'NL' }, userAgent: 'Mozilla/5.0 test', outcome: 'success', mfaMethod: null, channel: 'web', change: null, amount: null, ts: '2026-12-11T23:50:00.000Z', simulated: true, runId: RUN, ...over });
const identity = { sellerId: 'SLR-R1', country: 'NL', email: 'slr-r1@example.test', phone: '+1-555-0102', mfa: { enabled: true, method: 'sms', enrolledAt: null }, bank: { token: 'btok_owner_00001', last4: '1111' }, passwordChangedAt: '2026-10-01T00:00:00.000Z', state: 'ACTIVE', lockReason: null, watchUntil: null, runId: RUN, simulated: true };
const rows = (db, t) => [...(db.tables.get(t)?.values() || [])].map(r => r.data);
let db, ing, notifier, prevention;

beforeEach(async () => {
  db = fakeQueryDb({ appendOnly: [{ table: 'account_change_journal', allowDelete: (d) => d.simulated === true }] });
  ing = createAtoIngestion({ weights: ATO_WEIGHTS_V1, getDb: () => db, getThresholds: () => ({ AUTO_APPROVE_MAX_RISK: 30, AUTO_REJECT_MIN_RISK: 80 }), log: () => {}, clock: () => Date.parse('2026-12-12T00:00:00.000Z') });
  notifier = { onAuthEvent: vi.fn() };
  prevention = { handle: vi.fn(async () => null) };
  ing.setNotifier(notifier);
  ing.setPrevention(prevention);
  await new IpReputationStore({ getDb: () => db }).save({ ip: '198.19.0.7', asn: 'AS64503', networkType: 'residential', abuseScore: 0, source: 'simulated', runIds: [RUN], runId: RUN, simulated: true });
});
const provision = (over = {}) => new IdentityStore({ getDb: () => db }).provision({ ...identity, ...over });

describe('ingestion while RECOVERING', () => {
  it('blocks every sensitive type: no journal entry, no identity change, the event is stored, scored and marked', async () => {
    await provision({ state: 'RECOVERING' });
    await ing.ingest(raw(1));
    const changes = [
      ['EMAIL_CHANGED', { field: 'email', after: 'attacker.x@example.test' }],
      ['PHONE_CHANGED', { field: 'phone', after: '+1-555-0999' }],
      ['MFA_RESET', { field: 'mfa', after: { method: 'totp' } }],
      ['BANK_CHANGED', { field: 'bank', after: { token: 'btok_attacker_0001', last4: '9999' } }]
    ];
    let n = 2;
    for (const [type, change] of changes) expect((await ing.ingest(raw(n++, { type, change, ts: `2026-12-11T23:5${n}:00.000Z` }))).status).toBe('ingested');
    await ing.ingest(raw(n++, { type: 'PASSWORD_RESET_COMPLETED', ts: '2026-12-11T23:58:00.000Z' }));
    await ing.ingest(raw(n++, { type: 'PAYOUT_REQUESTED', amount: 900, ts: '2026-12-11T23:59:00.000Z' }));
    expect(rows(db, 'account_change_journal')).toEqual([]);
    expect(rows(db, 'seller_identities')[0]).toMatchObject({ email: identity.email, phone: identity.phone, bank: identity.bank, mfa: { method: 'sms' }, passwordChangedAt: identity.passwordChangedAt });
    const events = rows(db, 'auth_events');
    for (const t of BLOCKED_WHILE_RECOVERING) expect(events.find(e => e.type === t)).toMatchObject({ blocked: 'account_recovering', score: expect.objectContaining({ band: expect.any(String) }) });
    expect(events.find(e => e.type === 'LOGIN_SUCCESS').blocked).toBeUndefined();
  });

  it('a login while RECOVERING creates a REVOKED session; ACTIVE accounts are unchanged (control)', async () => {
    await provision({ state: 'RECOVERING' });
    await ing.ingest(raw(1));
    expect(rows(db, 'auth_sessions')[0]).toMatchObject({ status: 'REVOKED', revokedReason: 'account_recovering' });
    db.tables.clear();
    await new IpReputationStore({ getDb: () => db }).save({ ip: '198.19.0.7', asn: 'AS64503', networkType: 'residential', abuseScore: 0, source: 'simulated', runIds: [RUN], runId: RUN, simulated: true });
    await provision();
    await ing.ingest(raw(1));
    await ing.ingest(raw(2, { type: 'EMAIL_CHANGED', change: { field: 'email', after: 'new.r1@example.test' }, ts: '2026-12-11T23:55:00.000Z' }));
    expect(rows(db, 'auth_sessions')[0].status).toBe('ACTIVE');
    expect(rows(db, 'account_change_journal')).toHaveLength(1);
    expect(rows(db, 'auth_events').every(e => e.blocked === undefined)).toBe(true);
  });
});

describe('notifier hook and watchUntil', () => {
  it('runs after the commit marker with the identity as it was before the event and the new-device flag', async () => {
    await provision({ watchUntil: '2026-12-20T00:00:00.000Z' });
    await ing.ingest(raw(1));
    await ing.ingest(raw(2, { type: 'EMAIL_CHANGED', change: { field: 'email', after: 'new.r1@example.test' }, ts: '2026-12-11T23:55:00.000Z' }));
    expect(notifier.onAuthEvent).toHaveBeenCalledTimes(2);
    const [[first, a], [second, b]] = notifier.onAuthEvent.mock.calls;
    expect(first).toMatchObject({ eventId: 'AEV-R-000001', ingestedAt: expect.any(String) });
    expect(a).toEqual({ identityBefore: expect.objectContaining({ email: 'slr-r1@example.test' }), deviceNew: true });
    expect(second.type).toBe('EMAIL_CHANGED');
    expect(b.identityBefore.email).toBe('slr-r1@example.test');   // the previous address, for the "previous contact" copy
    expect(b.deviceNew).toBe(false);
    expect(prevention.handle).toHaveBeenCalledWith(expect.objectContaining({ eventId: 'AEV-R-000001' }), expect.objectContaining({ watchUntil: '2026-12-20T00:00:00.000Z' }));
  });

  it('a throwing notifier never fails the ingest (counted, code-only log)', async () => {
    await provision();
    notifier.onAuthEvent.mockImplementation(() => { throw new Error('slr-r1@example.test leaked'); });
    expect((await ing.ingest(raw(1))).status).toBe('ingested');
    expect(ing.status().notifyFailed).toBe(1);
  });

  it('a retried first attempt still reports the device as new (firstEventId)', async () => {
    await provision();
    await ing.ingest(raw(1));
    expect(rows(db, 'auth_devices')[0].firstEventId).toBe('AEV-R-000001');
  });
});

describe('new device means the first successful login from it', () => {
  const flags = () => notifier.onAuthEvent.mock.calls.map(([e, o]) => [e.type, o.deviceNew]);
  it('a failed login / MFA challenge before the first success does not consume the flag; a second success is not new', async () => {
    await provision();
    await ing.ingest(raw(1, { type: 'LOGIN_FAILED', outcome: 'failure', ts: '2026-12-11T23:50:00.000Z' }));
    await ing.ingest(raw(2, { type: 'MFA_CHALLENGE_ISSUED', outcome: null, ts: '2026-12-11T23:51:00.000Z' }));
    await ing.ingest(raw(3, { ts: '2026-12-11T23:52:00.000Z' }));
    await ing.ingest(raw(4, { sessionId: 'SES-R-2', ts: '2026-12-11T23:53:00.000Z' }));
    expect(flags()).toEqual([['LOGIN_FAILED', false], ['MFA_CHALLENGE_ISSUED', false], ['LOGIN_SUCCESS', true], ['LOGIN_SUCCESS', false]]);
  });
  it('a retry after events.insert fails once still reports the first success as new', async () => {
    await provision();
    const insert = ing.stores.events.insert.bind(ing.stores.events);
    let failed = false;
    ing.stores.events.insert = async (ev) => { if (!failed) { failed = true; throw new Error('boom'); } return insert(ev); };
    expect((await ing.ingest(raw(1))).status).toBe('ingested');
    expect(ing.status().retried).toBe(1);
    expect(notifier.onAuthEvent).toHaveBeenCalledTimes(1);
    expect(notifier.onAuthEvent.mock.calls[0][1].deviceNew).toBe(true);
  });
});

describe('device rows from before firstLoginEventId existed', () => {
  const seed = async (over) => {
    await ing.ingest(raw(1, { type: 'LOGIN_FAILED', outcome: 'failure', ts: '2026-12-11T23:50:00.000Z' }));
    const { firstLoginEventId, ...legacy } = rows(db, 'auth_devices')[0];
    await ing.stores.devices.save({ ...legacy, ...over });
    notifier.onAuthEvent.mockClear();
  };
  const loginFlag = () => notifier.onAuthEvent.mock.calls.map(([e, o]) => [e.type, o.deviceNew]);
  it('a known legacy device (logins > 0, no firstLoginEventId) is not new: no false new-sign-in after deploy', async () => {
    await provision();
    await seed({ loginCount: 3 });
    await ing.ingest(raw(2, { ts: '2026-12-11T23:52:00.000Z' }));
    expect(loginFlag()).toEqual([['LOGIN_SUCCESS', false]]);
    await ing.ingest(raw(3, { sessionId: 'SES-R-2', ts: '2026-12-11T23:53:00.000Z' }));
    expect(loginFlag()).toEqual([['LOGIN_SUCCESS', false], ['LOGIN_SUCCESS', false]]);
  });
  it('a legacy row with no successful login yet (created by a failed login) is still new on its first success', async () => {
    await provision();
    await seed({ loginCount: 0 });
    await ing.ingest(raw(2, { ts: '2026-12-11T23:52:00.000Z' }));
    expect(loginFlag()).toEqual([['LOGIN_SUCCESS', true]]);
  });
});

describe('identity read failure', () => {
  it('applies nothing, notifies nobody and counts the failure', async () => {
    await provision();
    ing.identities.get = async () => { throw Object.assign(new Error('db down'), { code: 'db_down' }); };
    expect(await ing.ingest(raw(1))).toMatchObject({ status: 'failed' });
    expect(ing.status()).toMatchObject({ failed: 1, retried: 1, lastFailureCode: 'db_down' });
    expect(rows(db, 'auth_events')).toEqual([]);
    expect(rows(db, 'auth_devices')).toEqual([]);
    expect(rows(db, 'auth_sessions')).toEqual([]);
    expect(notifier.onAuthEvent).not.toHaveBeenCalled();
  });
});

describe('executor step-up notification', () => {
  const event = { eventId: 'AEV-X', type: 'LOGIN_SUCCESS', sellerId: 'SLR-R1', sessionId: 'SES-X', ts: '2026-12-12T00:00:00.000Z', runId: RUN, simulated: true };
  const decision = { score: 60, effectiveBand: 'grey', chain: { stage: 'ACCESS', score: 20 }, reasonCodes: ['event_grey'], weightsVersion: 'w' };
  const rule = { policyId: 'TS-ATO-STEP-UP', action: 'STEP_UP' };
  const make = (mode, notifier2) => new ActionExecutor({
    getDb: () => db, getRegistry: () => ({ get: () => ({ policyId: rule.policyId, mode, version: 1 }) }), getControls: () => ({ isKillSwitchOn: () => false }),
    identities: new IdentityStore({ getDb: () => db }),
    stepUp: { issue: async () => ({ challenge: { challengeId: 'CHL-1', issuedAt: event.ts, runId: RUN, simulated: true }, created: true }) },
    notifier: notifier2, log: () => {}
  });
  it('only an applied (block) step-up notifies; shadow never does; a throwing notifier never fails the action', async () => {
    await provision();
    const n = { onStepUpIssued: vi.fn() };
    expect((await make('shadow', n).execute({ rule, event, decision })).outcome).toBe('would_have');
    expect(n.onStepUpIssued).not.toHaveBeenCalled();
    expect((await make('block', n).execute({ rule, event: { ...event, eventId: 'AEV-Y', sessionId: 'SES-Y' }, decision })).outcome).toBe('applied');
    expect(n.onStepUpIssued).toHaveBeenCalledWith({ challenge: expect.objectContaining({ challengeId: 'CHL-1' }), identity: expect.objectContaining({ sellerId: 'SLR-R1' }) });
    const bad = { onStepUpIssued: () => { throw new Error('x'); } };
    const ex = make('block', bad);
    expect((await ex.execute({ rule, event: { ...event, eventId: 'AEV-Z', sessionId: 'SES-Z' }, decision })).outcome).toBe('applied');
    expect(ex.status().notifyFailed).toBe(1);
  });
});
