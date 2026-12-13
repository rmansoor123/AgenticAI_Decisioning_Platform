// Plan ATO-3 rulings 2-5, 9, 10, 12, 20, 21 / R2: recovery cases in the case queue; guarded steps; freeze (RECOVERING,
// sessions revoked, case-bound holds on pending payouts); re-verify (simulated verifier or analyst attestation); reset
// (password, MFA, devices except confirmed); every step audited (no PII) and notified; never blocked by audit/notify.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { sanitizeAuditEvent } from '../../../agents/core/safety/governance/audit-log.js';
import { createRecoveryService, RecoveryError } from '../recovery/service.js';
import { recoveryCaseIdFor } from '../recovery/case-store.js';
import { IdentityStore } from '../identity-store.js';
import { CASE_BOUND_EXPIRES_AT, holdIdFor } from '../payout-holds.js';
import { RECOVERY_CONFIG } from '../settlement.js';

const NOW = Date.parse('2026-12-13T12:00:00.000Z');
const ago = (h) => new Date(NOW - h * 3600e3).toISOString();
const RUN = 'SIM-3-REC';
const S = 'SLR-RC1';
const A = { reviewerId: 'alice', active: true };
const B = { reviewerId: 'bob', active: true };
const DEV = { owner: 'a'.repeat(64), other: 'b'.repeat(64), attacker: 'c'.repeat(64) };
const PII = /@example\.test|btok_|\+1-555/;
let db, audit, notifier, verifier, svc, clock;

async function world() {
  db = fakeQueryDb({ appendOnly: [{ table: 'account_change_journal', allowDelete: (d) => d.simulated === true }] });
  await new IdentityStore({ getDb: () => db }).provision({ sellerId: S, email: 'slr-rc1@example.test', phone: '+1-555-0111', mfa: { enabled: true, method: 'totp', enrolledAt: ago(900) }, bank: { token: 'btok_owner_00001', last4: '1111' }, passwordChangedAt: ago(2000), state: 'ACTIVE', lockReason: null, watchUntil: null, runId: RUN, simulated: true });
  for (const [id, status] of [['SES-1', 'ACTIVE'], ['SES-2', 'ACTIVE'], ['SES-3', 'REVOKED']]) await db.insert('auth_sessions', 'session_id', id, { sessionId: id, sellerId: S, status, createdAt: ago(5) });
  for (const [k, id] of Object.entries(DEV)) await db.insert('auth_devices', 'device_id', id, { deviceId: id, sellerId: S, loginCount: 5, trust: 'trusted', lastSeen: ago(1), label: k });
  const payout = (id, h, extra = {}) => db.insert('auth_events', 'event_id', id, { eventId: id, type: 'PAYOUT_REQUESTED', sellerId: S, sessionId: 'SES-1', outcome: 'success', amount: 1000, ts: ago(h), runId: RUN, simulated: true, ...extra });
  await payout('AEV-P-OLD', 30);           // settled (> 24 h, no hold)
  await payout('AEV-P-NEW', 2);            // pending -> case hold at freeze
  await payout('AEV-P-HELD', 3);           // has a HELD policy hold -> bound at freeze
  await payout('AEV-P-BLK', 1, { blocked: 'account_recovering' });
  await db.insert('ato_payout_holds', 'hold_id', holdIdFor('AEV-P-HELD'), { holdId: holdIdFor('AEV-P-HELD'), sellerId: S, eventId: 'AEV-P-HELD', amount: 1000, status: 'HELD', heldAt: ago(3), expiresAt: ago(-69), initialExpiresAt: ago(-69), extendedUntil: null, caseId: null, policyVersion: 1, actionId: 'ACT-HELD', runId: RUN, simulated: true });
  await db.insert('kill_chain_states', 'chain_id', `KC-${S}`, { chainId: `KC-${S}`, sellerId: S, stage: 'CASHOUT', startedAt: ago(48), hits: [] });   // window covers the 30 h old payout
}
const caseRow = (id) => db.tables.get('cases').get(id).data;
const rows = (t) => [...(db.tables.get(t)?.values() || [])].map(r => r.data);
const audits = () => audit.events.map(e => e);

beforeEach(async () => {
  await world();
  audit = { events: [], record: (e) => { audit.events.push(sanitizeAuditEvent(e)); } };
  notifier = { onRecovery: vi.fn() };
  verifier = { verify: vi.fn(async ({ claimantDeviceId }) => (claimantDeviceId === DEV.attacker ? { status: 'failed', reason: 'claimant_not_verified', confirmedDeviceIds: [] } : { status: 'passed', reason: 'identity_verified', confirmedDeviceIds: claimantDeviceId ? [claimantDeviceId] : [] })) };
  clock = () => NOW;
  svc = createRecoveryService({ getDb: () => db, notifier, verifier, getAudit: () => audit, clock, log: () => {} });
});

describe('open', () => {
  it('creates an account_security recovery case (OPEN), first reviewer = opener, window from the kill chain', async () => {
    const c = await svc.open({ sellerId: S }, A);
    expect(c).toMatchObject({ caseId: recoveryCaseIdFor(S, ago(0)), type: 'account_security', checkpoint: 'ATO_RECOVERY', caseKind: 'ATO_RECOVERY', status: 'OPEN', priority: 'HIGH', sellerId: S, firstReviewer: 'alice', reviewers: ['alice'], runId: RUN, simulated: true });
    expect(c.caseId).toMatch(/^CASE-ATO-[0-9A-F]{12}$/);
    expect(c.recovery).toMatchObject({ step: 'OPENED', windowStart: ago(48), windowEnd: null, priorState: 'ACTIVE', configVersion: RECOVERY_CONFIG.version });
    expect(audits()).toEqual([expect.objectContaining({ type: 'account_security.recovery_step', actor: 'alice', summary: expect.objectContaining({ action: 'open', to: 'OPENED' }) })]);
  });
  it('one open recovery case per seller; a reviewer is required; unknown identity 404', async () => {
    await svc.open({ sellerId: S }, A);
    await expect(svc.open({ sellerId: S }, B)).rejects.toMatchObject({ code: 'recovery_case_open', status: 409 });
    await expect(svc.open({ sellerId: S }, null)).rejects.toMatchObject({ code: 'reviewer_required', status: 401 });
    await expect(svc.open({ sellerId: S }, { reviewerId: 'carol', active: false })).rejects.toMatchObject({ code: 'reviewer_required' });
    await expect(svc.open({ sellerId: 'SLR-NOPE' }, A)).rejects.toMatchObject({ code: 'identity_not_found', status: 404 });
    await expect(svc.open({ sellerId: "x' OR 1=1" }, A)).rejects.toBeInstanceOf(RecoveryError);
  });
});

describe('freeze', () => {
  it('RECOVERING, every active session revoked, HELD holds bound, pending payouts case-held, settled/blocked not held', async () => {
    const { caseId } = await svc.open({ sellerId: S }, A);
    const c = await svc.freeze(caseId, A);
    expect(c).toMatchObject({ status: 'IN_REVIEW', recovery: { step: 'FROZEN', windowEnd: ago(0) } });
    expect(rows('seller_identities')[0]).toMatchObject({ state: 'RECOVERING', lockReason: 'recovery', recoveryCaseId: caseId });
    expect(rows('auth_sessions').map(s => [s.sessionId, s.status]).sort()).toEqual([['SES-1', 'REVOKED'], ['SES-2', 'REVOKED'], ['SES-3', 'REVOKED']]);
    expect(rows('auth_sessions').filter(s => s.revokedReason === 'recovery_freeze')).toHaveLength(2);
    const holds = rows('ato_payout_holds');
    expect(holds.map(h => [h.eventId, h.caseBound, h.expiresAt === CASE_BOUND_EXPIRES_AT, h.caseId]).sort()).toEqual([['AEV-P-HELD', true, true, caseId], ['AEV-P-NEW', true, true, caseId]]);
    expect(Object.fromEntries(c.recovery.freeze.payouts.map(p => [p.eventId, p.status]))).toEqual({ 'AEV-P-OLD': 'settled', 'AEV-P-NEW': 'held', 'AEV-P-HELD': 'held', 'AEV-P-BLK': 'blocked' });
    expect(c.recovery.freeze).toMatchObject({ revoked: 2, holdsBound: 1, holdsCreated: 1 });
    expect(notifier.onRecovery).toHaveBeenCalledWith(expect.objectContaining({ kind: 'account_locked', caseId, caseRef: caseId, sourceRef: `${caseId}:freeze` }));
    const freezeAudit = audits().find(e => e.summary.action === 'freeze');
    expect(freezeAudit.summary).toMatchObject({ from: 'OPENED', to: 'FROZEN', caseStatus: 'IN_REVIEW', revokedCount: 2, holdsBound: 1, holdsCreated: 1 });
    expect(JSON.stringify(audits())).not.toMatch(PII);
    expect(audits().filter(e => e.type === 'account_security.payout_hold_changed')).toHaveLength(1);   // the created case hold
  });

  it('steps cannot be skipped (reset before reverify -> 409) and a resolved step cannot repeat', async () => {
    const { caseId } = await svc.open({ sellerId: S }, A);
    await expect(svc.reset(caseId, A)).rejects.toMatchObject({ code: 'invalid_transition', status: 409 });
    await svc.freeze(caseId, A);
    await expect(svc.freeze(caseId, A)).rejects.toMatchObject({ code: 'invalid_transition' });
  });
});

describe('reverify', () => {
  it('an attacker claimant fails (stays FROZEN, owner notified); the owner passes and the device is confirmed', async () => {
    const { caseId } = await svc.open({ sellerId: S }, A);
    await svc.freeze(caseId, A);
    const failed = await svc.reverify(caseId, A, { claimantDevice: DEV.attacker.slice(0, 12) });
    expect(failed.recovery).toMatchObject({ step: 'FROZEN', reverify: { attempts: 1, outcome: 'failed', method: 'simulated_verifier', reason: 'claimant_not_verified' } });
    expect(notifier.onRecovery).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'recovery_step', step: 'reverify_failed', sourceRef: `${caseId}:reverify:1` }));
    const passed = await svc.reverify(caseId, A, { claimantDevice: DEV.owner.slice(0, 12) });
    expect(passed.recovery).toMatchObject({ step: 'REVERIFIED', reverify: { attempts: 2, outcome: 'passed', confirmedDeviceIds: [DEV.owner] } });
    expect(verifier.verify).toHaveBeenLastCalledWith({ caseId, accountId: S, attempt: 2, claimantDeviceId: DEV.owner, identity: { simulated: true, runId: RUN } });
  });

  it('attempts are bounded; an ambiguous or unknown device prefix is refused', async () => {
    const svc2 = createRecoveryService({ getDb: () => db, verifier: { verify: async () => ({ status: 'failed', reason: 'claimant_not_verified' }) }, getAudit: () => audit, clock, log: () => {}, config: { ...RECOVERY_CONFIG, maxReverifyAttempts: 2 } });
    const { caseId } = await svc2.open({ sellerId: S }, A);
    await svc2.freeze(caseId, A);
    await svc2.reverify(caseId, A);
    await svc2.reverify(caseId, A);
    await expect(svc2.reverify(caseId, A)).rejects.toMatchObject({ code: 'reverify_attempts_exhausted', status: 409 });
    const svc3 = createRecoveryService({ getDb: () => db, verifier, getAudit: () => audit, clock, log: () => {} });
    await expect(svc3.reverify(caseId, A, { claimantDevice: 'zzzz' })).rejects.toMatchObject({ code: 'invalid_device' });
  });

  it('no verifier (live traffic): analyst attestation with a known reason code is required', async () => {
    const live = createRecoveryService({ getDb: () => db, verifier: null, getAudit: () => audit, clock, log: () => {} });
    const { caseId } = await live.open({ sellerId: S }, A);
    await live.freeze(caseId, A);
    await expect(live.reverify(caseId, A)).rejects.toMatchObject({ code: 'attestation_required', status: 409 });
    await expect(live.reverify(caseId, A, { attestation: { reasonCode: 'trust_me' } })).rejects.toMatchObject({ code: 'attestation_required' });
    const c = await live.reverify(caseId, A, { attestation: { reasonCode: 'id_document_checked' }, claimantDevice: DEV.owner.slice(0, 12) });
    expect(c.recovery.reverify).toMatchObject({ outcome: 'passed', method: 'analyst_attestation', reason: 'id_document_checked', confirmedDeviceIds: [DEV.owner] });
  });
});

describe('reset', () => {
  it('password + MFA reset (one analyst journal entry), every device except the confirmed ones loses its trust', async () => {
    const { caseId } = await svc.open({ sellerId: S }, A);
    await svc.freeze(caseId, A);
    await svc.reverify(caseId, A, { claimantDevice: DEV.owner.slice(0, 12) });
    const c = await svc.reset(caseId, B);
    expect(c.recovery).toMatchObject({ step: 'RESET', reset: { devicesReset: 2, devicesKept: 1 } });
    expect(c.reviewers).toEqual(['alice', 'bob']);
    const idt = rows('seller_identities')[0];
    expect(idt).toMatchObject({ passwordChangedAt: ago(0), passwordResetRequired: true, mfa: { enabled: false, method: null, resetAt: ago(0) } });
    expect(rows('account_change_journal')).toEqual([expect.objectContaining({ field: 'mfa', actor: 'analyst', before: { enabled: true, method: 'totp' }, after: { enabled: false, method: null }, compensates: null, caseId, runId: RUN, simulated: true })]);
    const devs = Object.fromEntries(rows('auth_devices').map(d => [d.label, [d.trust, d.loginCount]]));
    expect(devs).toEqual({ owner: ['trusted', 5], other: ['new', 0], attacker: ['new', 0] });
  });
});

describe('failure isolation', () => {
  it('a throwing audit getter or notifier never blocks a step', async () => {
    const svc4 = createRecoveryService({ getDb: () => db, notifier: { onRecovery: () => { throw new Error('smtp down'); } }, verifier, getAudit: () => { throw new Error('audit down'); }, clock, log: () => {} });
    const { caseId } = await svc4.open({ sellerId: S }, A);
    expect((await svc4.freeze(caseId, A)).recovery.step).toBe('FROZEN');
    expect(svc4.status()).toMatchObject({ auditFailed: 3, notifyFailed: 1 });   // open, the created case hold, freeze
  });
  it('the case row in the case queue carries no identity values', async () => {
    const { caseId } = await svc.open({ sellerId: S }, A);
    await svc.freeze(caseId, A);
    expect(JSON.stringify(caseRow(caseId))).not.toMatch(PII);
  });
});

describe('F-S3: pre-rollback notifications go to the contact on file at windowStart', () => {
  const ATTACKER_MAIL = 'attacker@example.test';
  const OWNER_MAIL = 'slr-rc1@example.test';
  async function takeover() {
    await db.insert('account_change_journal', 'entry_id', 'JRN-T1', { entryId: 'JRN-T1', sellerId: S, field: 'email', before: OWNER_MAIL, after: 'mid@example.test', actor: 'seller', ts: ago(40), runId: RUN, simulated: true, compensates: null });
    await db.insert('account_change_journal', 'entry_id', 'JRN-T2', { entryId: 'JRN-T2', sellerId: S, field: 'email', before: 'mid@example.test', after: ATTACKER_MAIL, actor: 'seller', ts: ago(30), runId: RUN, simulated: true, compensates: null });
    await db.insert('account_change_journal', 'entry_id', 'JRN-OLD', { entryId: 'JRN-OLD', sellerId: S, field: 'email', before: 'ancient@example.test', after: OWNER_MAIL, actor: 'seller', ts: ago(500), runId: RUN, simulated: true, compensates: null });
    const idt = rows('seller_identities')[0];
    await db.update('seller_identities', 'seller_id', S, { ...idt, email: ATTACKER_MAIL });
  }
  it('freeze, re-verify and reset use the earliest in-window change before value, never the current address', async () => {
    await takeover();
    const { caseId } = await svc.open({ sellerId: S }, A);
    await svc.freeze(caseId, A);
    await svc.reverify(caseId, A, { claimantDevice: DEV.attacker.slice(0, 12) });
    await svc.reverify(caseId, A, { claimantDevice: DEV.owner.slice(0, 12) });
    await svc.reset(caseId, B);
    const calls = notifier.onRecovery.mock.calls.map(c => c[0]);
    expect(calls).toHaveLength(4);
    for (const c of calls) expect(c.recipient).toBe(OWNER_MAIL);
    expect(JSON.stringify(calls.map(c => c.recipient))).not.toContain('attacker');
  });
  it('no email change inside the window: the on-file (current) address is used', async () => {
    const { caseId } = await svc.open({ sellerId: S }, A);
    await svc.freeze(caseId, A);
    expect(notifier.onRecovery.mock.calls[0][0].recipient).toBe(OWNER_MAIL);
  });
  it('an unusable contact is supplied as null (recorded as missing by the notifier, never a fallback)', async () => {
    await db.insert('account_change_journal', 'entry_id', 'JRN-N', { entryId: 'JRN-N', sellerId: S, field: 'email', before: null, after: ATTACKER_MAIL, actor: 'seller', ts: ago(30), runId: RUN, simulated: true, compensates: null });
    const { caseId } = await svc.open({ sellerId: S }, A);
    await svc.freeze(caseId, A);
    const arg = notifier.onRecovery.mock.calls[0][0];
    expect(arg.recipient).toBeNull();
    expect('recipient' in arg).toBe(true);
  });
});

describe('F-m3: freeze hold set covers the seller and the case', () => {
  it('a new case after an aborted one binds the old case holds and creates no duplicate hold on the same payout', async () => {
    let t = NOW;
    const svcT = createRecoveryService({ getDb: () => db, notifier, verifier, getAudit: () => audit, clock: () => t, log: () => {} });
    const first = await svcT.open({ sellerId: S }, A);
    await svcT.freeze(first.caseId, A);
    expect(rows('ato_payout_holds')).toHaveLength(2);
    // the first case is aborted (closed) with its holds still HELD
    await db.update('cases', 'case_id', first.caseId, { ...caseRow(first.caseId), status: 'RESOLVED', recovery: { ...caseRow(first.caseId).recovery, step: 'CLOSED' } });
    const idt = rows('seller_identities')[0];
    await db.update('seller_identities', 'seller_id', S, { ...idt, state: 'ACTIVE', lockReason: null, recoveryCaseId: null });
    t = NOW + 1000;
    const second = await svcT.open({ sellerId: S }, A);
    expect(second.caseId).not.toBe(first.caseId);
    const c = await svcT.freeze(second.caseId, A);
    const holds = rows('ato_payout_holds');
    expect(holds).toHaveLength(2);
    expect(holds.every(h => h.caseId === second.caseId && h.caseBound === true && h.status === 'HELD')).toBe(true);
    expect(c.recovery.freeze).toMatchObject({ holdsBound: 2, holdsCreated: 0 });
    expect(Object.fromEntries(c.recovery.freeze.payouts.map(p => [p.eventId, p.status]))['AEV-P-NEW']).toBe('held');
  });
});

describe('reviewer identity', () => {
  it('the admin token alone is never a reviewer: no actor means reviewer_required and nothing changes', async () => {
    const { caseId } = await svc.open({ sellerId: S }, A);
    await expect(svc.freeze(caseId, null)).rejects.toMatchObject({ code: 'reviewer_required', status: 401 });
    await expect(svc.freeze(caseId, { reviewerId: 'admin', active: false })).rejects.toMatchObject({ code: 'reviewer_required' });
    expect(caseRow(caseId).recovery.step).toBe('OPENED');
    expect(rows('seller_identities')[0].state).toBe('ACTIVE');
  });
});

describe('per-case lock', () => {
  it('two concurrent freezes: one succeeds, the other is an invalid transition', async () => {
    const { caseId } = await svc.open({ sellerId: S }, A);
    const results = await Promise.allSettled([svc.freeze(caseId, A), svc.freeze(caseId, A)]);
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.find(r => r.status === 'rejected').reason).toMatchObject({ code: 'invalid_transition' });
    expect(rows('ato_payout_holds')).toHaveLength(2);
  });
});

describe('review fixes (round 1)', () => {
  const OWNER_MAIL = 'slr-rc1@example.test';
  it('flooding the journal with later non-email changes cannot push the takeover out: the owner address still wins', async () => {
    await db.insert('account_change_journal', 'entry_id', 'JRN-E1', { entryId: 'JRN-E1', sellerId: S, field: 'email', before: OWNER_MAIL, after: 'attacker@example.test', actor: 'seller', ts: ago(30), runId: RUN, simulated: true, compensates: null });
    for (let i = 0; i < 2100; i++) {
      const id = `JRN-F${i}`;
      await db.insert('account_change_journal', 'entry_id', id, { entryId: id, sellerId: S, field: i % 2 ? 'phone' : 'mfa', before: i % 2 ? '+1-555-0100' : { enabled: false, method: null }, after: i % 2 ? '+1-555-0101' : { enabled: true, method: 'totp' }, actor: 'seller', ts: new Date(NOW - 20 * 3600e3 + i).toISOString(), runId: RUN, simulated: true, compensates: null });
    }
    const idt = rows('seller_identities')[0];
    await db.update('seller_identities', 'seller_id', S, { ...idt, email: 'attacker@example.test' });
    const { caseId } = await svc.open({ sellerId: S }, A);
    await svc.freeze(caseId, A);
    expect(notifier.onRecovery.mock.calls[0][0].recipient).toBe(OWNER_MAIL);
  });
  it('a journal read failure never blocks a step and never falls back to the current address', async () => {
    const { caseId } = await svc.open({ sellerId: S }, A);
    svc.journal.earliest = async () => { throw new Error('db down'); };
    const c = await svc.freeze(caseId, A);
    expect(c.recovery.step).toBe('FROZEN');
    const arg = notifier.onRecovery.mock.calls[0][0];
    expect(arg.recipient).toBeNull();
  });
  it('a retried freeze reports totals including rows applied by the failed first attempt', async () => {
    const { caseId } = await svc.open({ sellerId: S }, A);
    const orig = svc.cases.save.bind(svc.cases);
    svc.cases.save = async () => { throw new Error('save down'); };
    await expect(svc.freeze(caseId, A)).rejects.toThrow();
    svc.cases.save = orig;
    const c = await svc.freeze(caseId, A);
    expect(c.recovery.freeze).toMatchObject({ revoked: 2, holdsBound: 1, holdsCreated: 1 });
  });
  it('devicesKept counts kept devices that exist, not confirmed ids', async () => {
    const { caseId } = await svc.open({ sellerId: S }, A);
    await svc.freeze(caseId, A);
    await svc.reverify(caseId, A, { claimantDevice: DEV.owner.slice(0, 12) });
    const stale = 'd'.repeat(64);
    const cur = caseRow(caseId);
    await db.update('cases', 'case_id', caseId, { ...cur, recovery: { ...cur.recovery, reverify: { ...cur.recovery.reverify, confirmedDeviceIds: [DEV.owner, stale] } } });
    const c = await svc.reset(caseId, B);
    expect(c.recovery.reset).toMatchObject({ devicesReset: 2, devicesKept: 1 });
  });
});
