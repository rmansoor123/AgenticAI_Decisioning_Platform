// Plan ATO-3 ruling 5 / R2: freeze holds are case-bound (never expire at 72 h while the case lives), released by case;
// the 72 h scan never sees them; the hold-audit helper keeps the ATO-2 entries byte-identical; the timeline shows them.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import express from 'express';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { requireSafetyAdminRead } from '../../trust-safety/api/admin-auth.js';
import { PayoutHoldStore, CASE_BOUND_EXPIRES_AT, caseHoldIdFor, holdChangeAuditEvent, holdIdFor } from '../payout-holds.js';
import { IdentityStore } from '../identity-store.js';
import { createAtoSecurityRouter } from '../api.js';

const NOW = Date.parse('2026-12-13T12:00:00.000Z');
const ago = (h) => new Date(NOW - h * 3600e3).toISOString();
const CASE = 'CASE-ATO-0123456789AB';
const seedCase = (db, over = {}) => db.insert('cases', 'case_id', CASE, { caseId: CASE, type: 'account_security', checkpoint: 'ATO_RECOVERY', sellerId: 'SLR-H1', status: 'IN_REVIEW', ...over });

describe('case-bound holds', () => {
  it('createCaseHold is idempotent, HELD, case-bound with the sentinel expiry, never in the 72 h expiry scan', async () => {
    const db = fakeQueryDb();
    await seedCase(db);
    const store = new PayoutHoldStore({ getDb: () => db, clock: () => NOW });
    const a = await store.createCaseHold({ caseId: CASE, sellerId: 'SLR-H1', eventId: 'AEV-P1', amount: 500, atIso: ago(0), runId: 'SIM-3-H', simulated: true });
    expect(a.created).toBe(true);
    expect(a.hold).toMatchObject({ holdId: caseHoldIdFor(CASE, 'AEV-P1'), status: 'HELD', caseBound: true, caseId: CASE, expiresAt: CASE_BOUND_EXPIRES_AT, reasonCodes: ['recovery_freeze'], runId: 'SIM-3-H', simulated: true });
    expect((await store.createCaseHold({ caseId: CASE, sellerId: 'SLR-H1', eventId: 'AEV-P1', amount: 500, atIso: ago(0) })).created).toBe(false);
    expect(await store.expireDue('2030-01-01T00:00:00.000Z')).toEqual([]);
  });

  it('bindToCase adopts a HELD policy hold (72 h) so it no longer expires; refuses a foreign or wrong-type case', async () => {
    const db = fakeQueryDb();
    await seedCase(db);
    const store = new PayoutHoldStore({ getDb: () => db, clock: () => NOW });
    const { hold } = await store.create({ sellerId: 'SLR-H1', eventId: 'AEV-P2', amount: 700, ts: ago(1) });
    const bound = await store.bindToCase(hold.holdId, { caseId: CASE, atIso: ago(0) });
    expect(bound).toMatchObject({ caseBound: true, caseId: CASE, expiresAt: CASE_BOUND_EXPIRES_AT, initialExpiresAt: hold.expiresAt });
    expect(await store.expireDue('2030-01-01T00:00:00.000Z')).toEqual([]);
    await expect(store.extend(hold.holdId, '2027-01-01T00:00:00.000Z', { caseId: CASE })).rejects.toMatchObject({ reason: 'extend' });
    await db.insert('cases', 'case_id', 'CASE-ATO-AAAAAAAAAAAA', { caseId: 'CASE-ATO-AAAAAAAAAAAA', type: 'account_security', sellerId: 'SLR-OTHER' });
    const { hold: h2 } = await store.create({ sellerId: 'SLR-H1', eventId: 'AEV-P3', amount: 1, ts: ago(1) });
    await expect(store.bindToCase(h2.holdId, { caseId: 'CASE-ATO-AAAAAAAAAAAA', atIso: ago(0) })).rejects.toMatchObject({ reason: 'case_seller_mismatch' });
    await expect(store.bindToCase(h2.holdId, { caseId: 'CASE-12345678', atIso: ago(0) })).rejects.toMatchObject({ reason: 'case_id_format' });
  });

  it('releaseByCase releases only that case\'s HELD holds, recording the restored payout account last4', async () => {
    const db = fakeQueryDb();
    await seedCase(db);
    const store = new PayoutHoldStore({ getDb: () => db, clock: () => NOW });
    await store.createCaseHold({ caseId: CASE, sellerId: 'SLR-H1', eventId: 'AEV-P4', amount: 100, atIso: ago(0) });
    await store.create({ sellerId: 'SLR-H1', eventId: 'AEV-P5', amount: 200, ts: ago(1) });   // not bound
    const released = await store.releaseByCase(CASE, { reason: 'recovery_release', atIso: ago(0), releasedToLast4: '1111' });
    expect(released.map(h => [h.eventId, h.status, h.releaseReason, h.releasedToLast4])).toEqual([['AEV-P4', 'RELEASED', 'recovery_release', '1111']]);
    expect((await store.get(holdIdFor('AEV-P5'))).status).toBe('HELD');
    expect(await store.releaseByCase(CASE, { reason: 'recovery_release', atIso: ago(0) })).toEqual([]);
    expect((await store.listHeldBySeller('SLR-H1')).map(h => h.eventId)).toEqual(['AEV-P5']);
  });

  it('listCaseBoundBySeller bounds its query on the sentinel expiry (no unbounded seller scan)', async () => {
    const db = fakeQueryDb();
    await seedCase(db);
    const store = new PayoutHoldStore({ getDb: () => db, clock: () => NOW });
    await store.createCaseHold({ caseId: CASE, sellerId: 'SLR-H1', eventId: 'AEV-P6', amount: 1, atIso: ago(24 * 45) });
    db.calls.length = 0;
    expect((await store.listCaseBoundBySeller('SLR-H1')).map(h => h.eventId)).toEqual(['AEV-P6']);
    expect(db.calls.find(c => c.op === 'query')).toMatchObject({ where: "data->>'sellerId' = ? AND data->>'expiresAt' >= ?", params: ['SLR-H1', CASE_BOUND_EXPIRES_AT] });
  });

  it('holdChangeAuditEvent: ATO-2 entries unchanged; case-bound entries add caseBound and the case ref', () => {
    const policyHold = { holdId: 'HLD-1', sellerId: 'SLR-H1', status: 'EXPIRED', releaseReason: 'expired', policyVersion: 1, actionId: 'ACT-1', caseId: 'CASE-ATO-0123456789AB' };
    expect(holdChangeAuditEvent(policyHold, { actor: 'ato-prevention' })).toEqual({ type: 'account_security.payout_hold_changed', actor: 'ato-prevention', subject: { kind: 'account', id: 'SLR-H1' }, summary: { holdStatus: 'EXPIRED', releaseReason: 'expired', policyVersion: 1 }, refs: ['ACT-1', 'HLD-1'] });
    expect(holdChangeAuditEvent({ ...policyHold, actionId: null, caseBound: true, status: 'RELEASED', releaseReason: 'recovery_release' }, { actor: 'alice' })).toMatchObject({ summary: { caseBound: true }, refs: ['HLD-1', CASE] });
  });
});

describe('timeline shows a case-bound hold placed more than 30 days ago (R10c)', () => {
  let server, base;
  beforeAll(async () => {
    const db = fakeQueryDb();
    await seedCase(db);
    await new IdentityStore({ getDb: () => db }).provision({ sellerId: 'SLR-H1', email: 'slr-h1@example.test', phone: '+1-555-0100', mfa: { enabled: false, method: null }, bank: { token: 'btok_h1_0000001', last4: '1111' }, state: 'RECOVERING', runId: 'SIM-3-H', simulated: true });
    await new PayoutHoldStore({ getDb: () => db, clock: () => NOW }).createCaseHold({ caseId: CASE, sellerId: 'SLR-H1', eventId: 'AEV-OLD', amount: 9, atIso: ago(24 * 40) });
    const app = express();
    app.use('/s', createAtoSecurityRouter({ getDb: () => db, getRuntime: () => null, adminRead: requireSafetyAdminRead({ getToken: () => 't' }), now: () => NOW }));
    server = app.listen(0);
    base = `http://127.0.0.1:${server.address().port}/s`;
  });
  afterAll(() => server.close());
  it('merges case-bound holds into the 30-day window, with expiresAt null and caseBound true', async () => {
    const body = await (await fetch(`${base}/sellers/SLR-H1/timeline`, { headers: { 'x-safety-admin-token': 't' } })).json();
    expect(body.data.holds).toEqual([expect.objectContaining({ holdId: caseHoldIdFor(CASE, 'AEV-OLD'), caseBound: true, expiresAt: null, caseId: CASE })]);
  });
});
