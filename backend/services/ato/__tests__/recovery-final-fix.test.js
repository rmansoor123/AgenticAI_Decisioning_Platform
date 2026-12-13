// ATO-3 final fix wave (final-review.md I1-I5, Minors 1-3): per-field all-or-nothing rollback restoring the windowStart
// value; release only to the windowStart bank; MFA superseded by the reset; a payout with no outcome is held; random,
// non-derivable case ids; a false-positive close after a partial freeze is guarded; exhaustive payout snapshot; an
// earlier case's released case hold counts as a recent release.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createHash } from 'crypto';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { sanitizeAuditEvent } from '../../../agents/core/safety/governance/audit-log.js';
import { createRecoveryService } from '../recovery/service.js';
import { IdentityStore } from '../identity-store.js';
import { holdIdFor } from '../payout-holds.js';
import { RECOVERY_CONFIG } from '../settlement.js';
import { RecoveryCaseStore } from '../recovery/case-store.js';

const NOW = Date.parse('2026-12-13T12:00:00.000Z');
const ago = (h) => new Date(NOW - h * 3600e3).toISOString();
const RUN = 'SIM-3-FF';
const S = 'SLR-FF1';
const A = { reviewerId: 'alice', active: true };
const B = { reviewerId: 'bob', active: true };
const OWNER = { token: 'btok_owner_00001', last4: '1111' };
const X1 = { token: 'btok_attacker_001', last4: '8888' };
const X2 = { token: 'btok_attacker_002', last4: '9999' };
let db, audit, notifier, clock;

const j = (id, field, before, after, h, extra = {}) => db.insert('account_change_journal', 'entry_id', id, { entryId: id, sellerId: S, field, before, after, sessionId: 'SES-ATK', actor: 'seller', sourceEventId: id.replace('JRN-', ''), compensates: null, ts: ago(h), runId: RUN, simulated: true, ...extra });
const payout = (id, h, extra = {}) => db.insert('auth_events', 'event_id', id, { eventId: id, type: 'PAYOUT_REQUESTED', sellerId: S, sessionId: 'SES-ATK', outcome: 'success', amount: 1000, ts: ago(h), runId: RUN, simulated: true, ...extra });

async function world() {
  db = fakeQueryDb({ appendOnly: [{ table: 'account_change_journal', allowDelete: (d) => d.simulated === true }] });
  await new IdentityStore({ getDb: () => db }).provision({ sellerId: S, email: 'attacker.ff1@example.test', phone: '+1-555-0999', mfa: { enabled: true, method: 'sms', enrolledAt: ago(4.2) }, bank: X2, state: 'ACTIVE', watchUntil: null, runId: RUN, simulated: true });
  await j('JRN-AEV-E1', 'email', 'owner.ff1@example.test', 'attacker.ff1@example.test', 5);
  await j('JRN-AEV-B1', 'bank', OWNER, X1, 4.5);
  await j('JRN-AEV-M1', 'mfa', { enabled: true, method: 'totp' }, { enabled: true, method: 'sms' }, 4.2);
  await j('JRN-AEV-B2', 'bank', X1, X2, 4);
  await payout('AEV-PAY-1', 3, { amount: 2500 });
  await db.insert('kill_chain_states', 'chain_id', `KC-${S}`, { chainId: `KC-${S}`, sellerId: S, stage: 'CASHOUT', startedAt: ago(6) });
}
const rows = (t) => [...(db.tables.get(t)?.values() || [])].map(r => r.data);
const identity = () => rows('seller_identities')[0];
const make = (config = RECOVERY_CONFIG, over = {}) => createRecoveryService({
  getDb: () => db, notifier, getAudit: () => audit, clock: () => clock(), log: () => {}, config,
  verifier: { verify: async () => ({ status: 'passed', reason: 'identity_verified', confirmedDeviceIds: [] }) }, ...over
});
async function toReset(svc) {
  const { caseId } = await svc.open({ sellerId: S }, A);
  await svc.freeze(caseId, A);
  await svc.reverify(caseId, A);
  await svc.reset(caseId, A);
  return caseId;
}
const caseHolds = (caseId) => rows('ato_payout_holds').filter(h => h.caseId === caseId);

beforeEach(async () => {
  await world();
  audit = { events: [], record: (e) => { audit.events.push(sanitizeAuditEvent(e)); } };
  notifier = { onRecovery: vi.fn() };
  clock = () => NOW;
});

describe('I1: per-field all-or-nothing rollback restores the windowStart value', () => {
  it('a selection with only some entries of a field is refused (400 field_selection_incomplete) before any write', async () => {
    const svc = make();
    const caseId = await toReset(svc);
    const journalBefore = rows('account_change_journal').length;
    await expect(svc.rollback(caseId, B, { entryIds: ['JRN-AEV-B1'] })).rejects.toMatchObject({ code: 'field_selection_incomplete', status: 400 });
    await expect(svc.rollback(caseId, B, { entryIds: ['JRN-AEV-B2', 'JRN-AEV-E1'] })).rejects.toMatchObject({ code: 'field_selection_incomplete', status: 400 });
    expect(rows('account_change_journal')).toHaveLength(journalBefore);
    expect(identity().bank).toEqual(X2);
  });

  it('every entry of the field restores the before of the EARLIEST in-window entry (the bank on file at windowStart)', async () => {
    const svc = make();
    const caseId = await toReset(svc);
    await svc.rollback(caseId, B, { entryIds: ['JRN-AEV-B2', 'JRN-AEV-B1'] });
    expect(identity().bank).toEqual(OWNER);
    const comps = rows('account_change_journal').filter(e => e.compensates && e.field === 'bank');
    expect(comps.map(e => [e.compensates, e.after.token]).sort()).toEqual([['JRN-AEV-B1', OWNER.token], ['JRN-AEV-B2', OWNER.token]]);
  });

  it('two bank changes, partial rollback refused, abort, new case: the held payout is released to the owner bank only', async () => {
    const svc = make();
    const caseA = await toReset(svc);
    await expect(svc.rollback(caseA, B, { entryIds: ['JRN-AEV-B1'] })).rejects.toMatchObject({ code: 'field_selection_incomplete' });
    await svc.rollback(caseA, B, { entryIds: ['JRN-AEV-E1'] });   // email only: the bank stays the attacker's
    await expect(svc.release(caseA, A)).rejects.toMatchObject({ code: 'bank_not_restored', status: 409 });
    await svc.close(caseA, A, { outcome: 'aborted', reasonCode: 'other' });
    expect(caseHolds(caseA).every(h => h.status === 'HELD')).toBe(true);
    clock = () => NOW + 60000;
    const caseB = await toReset(svc);
    await expect(svc.rollback(caseB, B, { entryIds: ['JRN-AEV-B2'] })).rejects.toMatchObject({ code: 'field_selection_incomplete' });
    await svc.rollback(caseB, B, { entryIds: ['JRN-AEV-B1', 'JRN-AEV-B2'] });
    expect(identity().bank).toEqual(OWNER);
    const rel = await svc.release(caseB, A);
    expect(rel.recovery.release.released).toBeGreaterThan(0);
    const released = rows('ato_payout_holds').filter(h => h.status === 'RELEASED');
    expect(released.length).toBeGreaterThan(0);
    expect(released.every(h => h.releasedToLast4 === OWNER.last4)).toBe(true);
    expect(rows('ato_payout_holds').some(h => [X1.last4, X2.last4].includes(h.releasedToLast4))).toBe(false);
  });

  it('an entry compensated earlier by another case (pre-fix data): the rest of the field restores the windowStart bank, never the superseded one', async () => {
    // The pre-fix path: an old case compensated only B1 (bank back to OWNER), B2 stayed uncompensated.
    await db.insert('cases', 'case_id', 'CASE-ATO-0000000000AA', { caseId: 'CASE-ATO-0000000000AA', type: 'account_security', checkpoint: 'ATO_RECOVERY', status: 'RESOLVED', sellerId: S, recovery: { step: 'CLOSED' }, createdAt: ago(3.5) });
    await j('JRN-RB-OLDCASE-B1', 'bank', X2, OWNER, 3.4, { actor: 'analyst', compensates: 'JRN-AEV-B1', caseId: 'CASE-ATO-0000000000AA', sessionId: null });
    const svc = make();
    const caseId = await toReset(svc);
    await svc.rollback(caseId, B, { entryIds: ['JRN-AEV-B2'] });
    expect(identity().bank).toEqual(OWNER);   // not X1 (B2's before)
  });

  it('release requires the bank on file to equal the windowStart bank, even when every bank entry is compensated', async () => {
    const svc = make();
    const caseId = await toReset(svc);
    await svc.rollback(caseId, B, { entryIds: ['JRN-AEV-B1', 'JRN-AEV-B2'] });
    await svc.identities.restoreField(S, 'bank', X1, ago(0));   // the bank on file drifted after the rollback
    await expect(svc.release(caseId, A)).rejects.toMatchObject({ code: 'bank_not_restored', status: 409 });
    expect(rows('ato_payout_holds').every(h => h.status === 'HELD')).toBe(true);
  });
});

describe('I4: an MFA rollback after reset never undoes the reset', () => {
  it('the compensation is recorded with code mfa_superseded_by_reset and MFA stays reset', async () => {
    const svc = make();
    const caseId = await toReset(svc);
    const c = await svc.rollback(caseId, B, { entryIds: ['JRN-AEV-M1', 'JRN-AEV-E1'] });
    const comp = rows('account_change_journal').find(e => e.compensates === 'JRN-AEV-M1');
    expect(comp).toMatchObject({ actor: 'analyst', field: 'mfa', code: 'mfa_superseded_by_reset', after: { enabled: false, method: null } });
    expect(identity()).toMatchObject({ passwordResetRequired: true, mfa: { enabled: false, method: null, resetAt: expect.any(String) } });
    expect(identity().email).toBe('owner.ff1@example.test');
    expect(c.recovery.history.at(-1).codes).toContain('mfa_superseded_by_reset');
  });
});

describe('I3: freeze treats a payout with no outcome as a live request', () => {
  it('outcome missing or null is held and counted; an explicit failure is not', async () => {
    await payout('AEV-PAY-NOOUT', 2, { outcome: undefined });
    await payout('AEV-PAY-NULL', 2, { outcome: null });
    await payout('AEV-PAY-FAIL', 2, { outcome: 'failure' });
    const svc = make();
    const { caseId } = await svc.open({ sellerId: S }, A);
    const c = await svc.freeze(caseId, A);
    const snap = Object.fromEntries(c.recovery.freeze.payouts.map(p => [p.eventId, p.status]));
    expect(snap).toMatchObject({ 'AEV-PAY-NOOUT': 'held', 'AEV-PAY-NULL': 'held' });
    expect(snap['AEV-PAY-FAIL']).toBeUndefined();
    expect(caseHolds(caseId).map(h => h.eventId).sort()).toEqual(['AEV-PAY-1', 'AEV-PAY-NOOUT', 'AEV-PAY-NULL']);
  });
});

describe('I5: recovery case ids are random, not derivable from the seller id and the open time', () => {
  it('keeps the CASE-ATO-<12 hex> shape; never the hash of (sellerId, createdAt); two opens at the same instant differ', async () => {
    const svc = make();
    const c1 = await svc.open({ sellerId: S }, A);
    expect(c1.caseId).toMatch(/^CASE-ATO-[0-9A-F]{12}$/);
    const derived = `CASE-ATO-${createHash('sha256').update(`recovery:${S}:${c1.createdAt}`).digest('hex').slice(0, 12).toUpperCase()}`;
    expect(c1.caseId).not.toBe(derived);
    await svc.close(c1.caseId, A, { outcome: 'aborted', reasonCode: 'other' });
    const c2 = await svc.open({ sellerId: S }, A);   // same clock
    expect(c2.createdAt).toBe(c1.createdAt);
    expect(c2.caseId).not.toBe(c1.caseId);
  });
});

describe('Minor 1: a false-positive close after a partial freeze is guarded like one after freeze', () => {
  it('freeze failed after binding holds (case OPENED, account RECOVERING): the close needs a second reviewer, then releases and unlocks', async () => {
    await db.insert('ato_payout_holds', 'hold_id', holdIdFor('AEV-PAY-1'), { holdId: holdIdFor('AEV-PAY-1'), sellerId: S, eventId: 'AEV-PAY-1', amount: 2500, status: 'HELD', heldAt: ago(3), expiresAt: ago(-69), initialExpiresAt: ago(-69), extendedUntil: null, caseId: null, runId: RUN, simulated: true });
    const svc = make();
    const { caseId } = await svc.open({ sellerId: S }, A);
    svc.events.listAll = async () => { throw Object.assign(new Error('db down'), { code: 'db_down' }); };
    svc.events.list = svc.events.listAll;
    await expect(svc.freeze(caseId, A)).rejects.toMatchObject({ code: 'db_down' });
    expect((await svc._load(caseId)).recovery.step).toBe('OPENED');
    expect(identity().state).toBe('RECOVERING');
    expect(caseHolds(caseId).filter(h => h.status === 'HELD')).toHaveLength(1);
    await expect(svc.close(caseId, A, { outcome: 'false_positive', reasonCode: 'no_takeover_found' })).rejects.toMatchObject({ code: 'second_reviewer_required', status: 403 });
    expect(caseHolds(caseId).every(h => h.status === 'HELD')).toBe(true);
    const c = await svc.close(caseId, B, { outcome: 'false_positive', reasonCode: 'no_takeover_found' });
    expect(c.recovery.history.at(-1)).toMatchObject({ action: 'close_false_positive', secondReviewer: true });
    expect(caseHolds(caseId).every(h => h.status === 'RELEASED')).toBe(true);
    expect(identity().state).toBe('ACTIVE');
  });
});

describe('Minor 2: the freeze payout snapshot is exhaustive', () => {
  it('more pending payouts than maxPayoutsPerCase are all held', async () => {
    for (let i = 0; i < 5; i++) await payout(`AEV-PAY-X${i}`, 1 + i * 0.1);
    const svc = make({ ...RECOVERY_CONFIG, maxPayoutsPerCase: 2 });
    const { caseId } = await svc.open({ sellerId: S }, A);
    const c = await svc.freeze(caseId, A);
    expect(c.recovery.freeze.payouts).toHaveLength(6);
    expect(caseHolds(caseId)).toHaveLength(6);
  });
});

describe('Minor 3: an earlier case\'s released case hold counts as a recent release', () => {
  it('a payout released by a false-positive close less than the settlement delay ago is pending (held), not settled', async () => {
    await payout('AEV-PAY-20H', 20);
    const svc = make();
    const first = await svc.open({ sellerId: S, windowStart: ago(30) }, A);
    await svc.freeze(first.caseId, A);
    expect(caseHolds(first.caseId).map(h => h.eventId)).toContain('AEV-PAY-20H');
    await svc.close(first.caseId, B, { outcome: 'false_positive', reasonCode: 'owner_confirmed_activity' });
    clock = () => NOW + 5 * 3600e3;   // the payout is now 25 h old by request time, released 5 h ago
    const second = await svc.open({ sellerId: S, windowStart: ago(30) }, A);
    const c = await svc.freeze(second.caseId, A);
    expect(c.recovery.freeze.payouts.find(p => p.eventId === 'AEV-PAY-20H').status).toBe('held');
    expect(caseHolds(second.caseId).map(h => h.eventId)).toContain('AEV-PAY-20H');
  });
});

describe('Minor 7: RecoveryCaseStore.list filters by status in the WHERE clause', () => {
  it('an older OPEN case is found behind many newer RESOLVED ones', async () => {
    await db.insert('cases', 'case_id', 'CASE-ATO-OPEN00000000', { caseId: 'CASE-ATO-OPEN00000000', type: 'account_security', checkpoint: 'ATO_RECOVERY', status: 'OPEN', sellerId: S, createdAt: ago(10) });
    for (let i = 0; i < 12; i++) {
      const id = `CASE-ATO-RES${String(i).padStart(9, '0')}`;
      await db.insert('cases', 'case_id', id, { caseId: id, type: 'account_security', checkpoint: 'ATO_RECOVERY', status: 'RESOLVED', sellerId: S, createdAt: ago(1 + i / 100) });
    }
    const open = await new RecoveryCaseStore({ getDb: () => db }).list({ sinceIso: ago(48), status: 'OPEN', limit: 2 });
    expect(open.map(c => c.caseId)).toEqual(['CASE-ATO-OPEN00000000']);
  });
});

describe('Minor 9: the detail view degrades only for its own missing tables', () => {
  it('isMissingTableNamed matches the named tables only', async () => {
    const { isMissingTableNamed } = await import('../tables.js');
    const names = ['seller_notifications', 'safety_appeals'];
    expect(isMissingTableNamed(Object.assign(new Error('relation "safety_appeals" does not exist'), { code: '42P01' }), names)).toBe(true);
    expect(isMissingTableNamed(new Error('no such table: seller_notifications'), names)).toBe(true);
    expect(isMissingTableNamed(Object.assign(new Error('relation "cases" does not exist'), { code: '42P01' }), names)).toBe(false);
    expect(isMissingTableNamed(new Error('column "x" does not exist'), names)).toBe(false);
  });
});

describe('re-review N1: payouts requested shortly before windowStart that settle inside the window', () => {
  // window at -6 h, bank change at -5 h (attacker), payout requested at -7 h
  async function probe(config) {
    db.tables.get('account_change_journal').clear();
    db.tables.get('auth_events').clear();
    await j('JRN-AEV-BW', 'bank', OWNER, X1, 5);
    await payout('AEV-PAY-PRE', 7, { amount: 900 });
    const svc = make(config);
    const { caseId } = await svc.open({ sellerId: S, windowStart: ago(6) }, A);
    const frozen = await svc.freeze(caseId, A);
    return { svc, caseId, frozen };
  }
  it('pending at freeze (settles after the bank change): held by the case', async () => {
    const { caseId, frozen } = await probe(RECOVERY_CONFIG);   // 24 h settlement: settles at +17 h
    expect(frozen.recovery.freeze.payouts.find(p => p.eventId === 'AEV-PAY-PRE')).toMatchObject({ status: 'held' });
    expect(caseHolds(caseId).map(h => h.eventId)).toContain('AEV-PAY-PRE');
  });
  it('settled after the in-window bank change: counted as funds_lost on the bank rollback', async () => {
    const { svc, caseId } = await probe({ ...RECOVERY_CONFIG, settlementDelayMs: 3 * 3600e3 });   // settles at -4 h
    await svc.reverify(caseId, A);
    await svc.reset(caseId, A);
    const c = await svc.rollback(caseId, B, { entryIds: ['JRN-AEV-BW'] });
    expect(c.recovery.fundsLost).toMatchObject({ amountUsd: 900, payoutEventIds: ['AEV-PAY-PRE'] });
  });
  it('settled before windowStart: not in the snapshot, not held, not lost', async () => {
    const { caseId, frozen } = await probe({ ...RECOVERY_CONFIG, settlementDelayMs: 30 * 60e3 });   // settles at -6.5 h
    expect(frozen.recovery.freeze.payouts.map(p => p.eventId)).not.toContain('AEV-PAY-PRE');
    expect(caseHolds(caseId).map(h => h.eventId)).not.toContain('AEV-PAY-PRE');
  });
});

describe('re-review N2: a rollback retried after a partial failure agrees with the UI', () => {
  it('the case\'s own already-compensated entries are not required in the retry selection (and are re-applied)', async () => {
    const svc = make();
    const caseId = await toReset(svc);
    const append = svc.journal.append.bind(svc.journal);
    svc.journal.append = async (e) => { if (e.compensates === 'JRN-AEV-B1') throw Object.assign(new Error('db down'), { code: 'db_down' }); return append(e); };
    await expect(svc.rollback(caseId, B, { entryIds: ['JRN-AEV-B1', 'JRN-AEV-B2'] })).rejects.toMatchObject({ code: 'db_down' });
    expect(rows('account_change_journal').some(e => e.compensates === 'JRN-AEV-B2' && e.caseId === caseId)).toBe(true);
    svc.journal.append = append;
    const c = await svc.rollback(caseId, B, { entryIds: ['JRN-AEV-B1'] });   // the UI disables the compensated B2
    expect(c.recovery.step).toBe('ROLLED_BACK');
    expect(c.recovery.rollback.entryIds.sort()).toEqual(['JRN-AEV-B1', 'JRN-AEV-B2']);
    expect(identity().bank).toEqual(OWNER);
    await expect(svc.release(caseId, A)).resolves.toMatchObject({ recovery: { step: 'RELEASED' } });
  });
});
