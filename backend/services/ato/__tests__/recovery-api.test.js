// Plan ATO-3 rulings 4, 15, 21 / R2, R11: every mutation needs the admin token AND a per-reviewer token (the admin token
// alone is not a reviewer); unlock refuses the first reviewer; admin reads are masked; open routes stay aggregates.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import express from 'express';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { requireSafetyAdmin, requireSafetyAdminRead } from '../../trust-safety/api/admin-auth.js';
import { createAtoRecoveryRouter } from '../recovery-api.js';
import { createAtoSecurityRouter, NOTIFICATION_STATUS_KEYS, RECOVERY_STATUS_KEYS } from '../api.js';
import { createRecoveryService } from '../recovery/service.js';
import { NotificationStore } from '../notifications/store.js';
import { IdentityStore } from '../identity-store.js';
import { CASE_BOUND_EXPIRES_AT } from '../payout-holds.js';
import { AtoPrevention } from '../prevention.js';

const ADMIN = 'adm-ato3';
const TOK = { alice: 'tok-alice-0123456789abcdef', bob: 'tok-bob-0123456789abcdefgh', carol: 'tok-carol-0123456789abcdef' };
const reviewers = { resolve: async (t) => (t === TOK.alice ? { reviewerId: 'alice', active: true } : t === TOK.bob ? { reviewerId: 'bob', active: true } : null) };
const NOW = Date.parse('2026-12-13T12:00:00.000Z');
let server, base, db, svc;

beforeAll(async () => {
  db = fakeQueryDb({ appendOnly: [{ table: 'account_change_journal', allowDelete: (d) => d.simulated === true }] });
  await new IdentityStore({ getDb: () => db }).provision({ sellerId: 'SLR-API1', email: 'slr-api1@example.test', phone: '+1-555-0123', mfa: { enabled: true, method: 'sms' }, bank: { token: 'btok_api_000001', last4: '4321' }, state: 'ACTIVE', runId: 'SIM-3-API', simulated: true });
  // A frozen account whose recovery case was aborted: RECOVERING with no live case (open /status counts it, never names it).
  await new IdentityStore({ getDb: () => db }).provision({ sellerId: 'SLR-API2', email: 'slr-api2@example.test', phone: '+1-555-0124', mfa: { enabled: true, method: 'sms' }, bank: { token: 'btok_api_000002', last4: '9876' }, state: 'RECOVERING', runId: 'SIM-3-API', simulated: true });
  await db.insert('seller_notifications', 'notification_id', 'NTF-1', { notificationId: 'NTF-1', sellerId: 'SLR-API1', kind: 'account_locked', recipient: 'slr-api1@example.test', recipientRole: 'current', status: 'SENT', createdAt: new Date(NOW).toISOString(), caseId: null });
  svc = createRecoveryService({ getDb: () => db, verifier: { verify: async () => ({ status: 'passed', reason: 'identity_verified', confirmedDeviceIds: [] }) }, clock: () => NOW, log: () => {}, notifications: new NotificationStore({ getDb: () => db }) });
  const runtime = { notificationsStatus: { enabled: true, reason: null }, notifier: { status: () => ({ sent: 3, failed: 1, queued: 0, lastFailureCode: 'ECONNREFUSED', lastRecipient: 'leak@example.test' }) }, recoveryStatus: { enabled: true, reason: null, verifier: 'simulated' }, recovery: { status: () => ({ opened: 1, transitions: 2, failed: 0, lastCase: 'CASE-ATO-LEAK' }) } };
  const app = express();
  app.use(express.json());
  app.use('/r', createAtoRecoveryRouter({ getRecovery: () => svc, getReviewerStore: () => reviewers, adminRead: requireSafetyAdminRead({ getToken: () => ADMIN }), adminWrite: requireSafetyAdmin({ getToken: () => ADMIN }), now: () => NOW }));
  app.use('/s', createAtoSecurityRouter({ getDb: () => db, getRuntime: () => runtime, now: () => NOW }));
  server = app.listen(0);
  base = `http://127.0.0.1:${server.address().port}`;
});
afterAll(() => server.close());
const call = (method, path, { admin = true, reviewer = null, body } = {}) => fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(admin ? { 'x-safety-admin-token': ADMIN } : {}), ...(reviewer ? { 'x-safety-reviewer-token': reviewer } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });

describe('recovery API', () => {
  let caseId;
  it('a mutation without the admin token is 401; with the admin token alone 401 reviewerRequired; unknown reviewer 401', async () => {
    expect((await call('POST', '/r/cases', { admin: false, reviewer: TOK.alice, body: { sellerId: 'SLR-API1' } })).status).toBe(401);
    const alone = await call('POST', '/r/cases', { body: { sellerId: 'SLR-API1' } });
    expect(alone.status).toBe(401);
    expect(await alone.json()).toMatchObject({ reviewerRequired: true });
    expect((await call('POST', '/r/cases', { reviewer: TOK.carol, body: { sellerId: 'SLR-API1' } })).status).toBe(401);
    expect((await svc.listCases({ sinceIso: '2026-01-01T00:00:00.000Z' })).length).toBe(0);   // nothing was opened
  });

  it('walks the checklist over HTTP; unlock refuses the first reviewer and accepts a second one', async () => {
    const opened = await call('POST', '/r/cases', { reviewer: TOK.alice, body: { sellerId: 'SLR-API1' } });
    expect(opened.status).toBe(201);
    caseId = (await opened.json()).data.caseId;
    for (const step of ['freeze', 'reverify', 'reset']) expect((await call('POST', `/r/cases/${caseId}/${step}`, { reviewer: TOK.alice, body: {} })).status).toBe(200);
    expect((await call('POST', `/r/cases/${caseId}/rollback`, { reviewer: TOK.alice, body: { entryIds: [] } })).status).toBe(200);
    expect((await call('POST', `/r/cases/${caseId}/release`, { reviewer: TOK.alice, body: {} })).status).toBe(200);
    const same = await call('POST', `/r/cases/${caseId}/unlock`, { reviewer: TOK.alice, body: {} });
    expect(same.status).toBe(403);
    expect(await same.json()).toEqual({ success: false, error: 'second_reviewer_required' });
    const ok = await call('POST', `/r/cases/${caseId}/unlock`, { reviewer: TOK.bob, body: {} });
    expect(ok.status).toBe(200);
    expect((await ok.json()).data).toMatchObject({ status: 'RESOLVED', step: 'UNLOCKED', outcome: 'recovered' });
    expect((await call('POST', `/r/cases/${caseId}/freeze`, { reviewer: TOK.bob, body: {} })).status).toBe(409);
  });

  it('a step with the admin token alone is 401 reviewerRequired and changes nothing', async () => {
    const r = await call('POST', `/r/cases/${caseId}/close`, { body: { outcome: 'aborted', reasonCode: 'other' } });
    expect(r.status).toBe(401);
    expect(await r.json()).toMatchObject({ reviewerRequired: true });
    expect((await svc.detail(caseId)).c.recovery.step).toBe('UNLOCKED');
  });

  it('admin reads: case detail (identity masked), list, notifications with masked recipients; reads need the admin token', async () => {
    expect((await call('GET', `/r/cases/${caseId}`, { admin: false })).status).toBe(401);
    const d = (await (await call('GET', `/r/cases/${caseId}`)).json()).data;
    expect(d.case).toMatchObject({ caseId, step: 'UNLOCKED', firstReviewer: 'alice', reviewers: ['alice', 'bob'] });
    expect(d.identity).toMatchObject({ email: 's***@example.test', bank: '****4321', state: 'ACTIVE' });
    expect(JSON.stringify(d)).not.toMatch(/slr-api1@|btok_|\+1-555-0123/);
    const list = (await (await call('GET', '/r/cases?status=RESOLVED')).json()).data;
    expect(list.cases.map(c => c.caseId)).toEqual([caseId]);
    const notes = (await (await call('GET', '/r/notifications?sellerId=SLR-API1')).json()).data;
    expect(notes.notifications[0]).toMatchObject({ recipient: 's***@example.test', status: 'SENT', kind: 'account_locked' });
    expect(JSON.stringify(notes)).not.toMatch(/slr-api1@/);
    expect((await call('GET', '/r/cases/not-a-case')).status).toBe(400);
    expect((await call('GET', '/r/cases?status=WHATEVER')).status).toBe(400);
  });

  it('F-m5: the detail reads the case\'s ato_lock appeals bounded by case (never a bare seller scan with a limit)', async () => {
    const other = 'CASE-ATO-000000000000';
    await db.insert('safety_appeals', 'appeal_id', 'APL-AAAAAAAAAAAA', { appealId: 'APL-AAAAAAAAAAAA', sellerId: 'SLR-API1', caseId, targetType: 'ato_lock', targetId: caseId, status: 'open', filedAt: '2026-12-13T11:00:00.000Z', text: 'please unlock slr-api1@example.test' });
    await db.insert('safety_appeals', 'appeal_id', 'APL-BBBBBBBBBBBB', { appealId: 'APL-BBBBBBBBBBBB', sellerId: 'SLR-API1', caseId: other, targetType: 'ato_lock', targetId: other, status: 'open', filedAt: '2026-12-13T11:00:00.000Z' });
    await db.insert('safety_appeals', 'appeal_id', 'APL-CCCCCCCCCCCC', { appealId: 'APL-CCCCCCCCCCCC', sellerId: 'SLR-API1', caseId, targetType: 'listing', targetId: 'LST-1', status: 'open', filedAt: '2026-12-13T11:00:00.000Z' });
    const before = db.calls.length;
    const d = (await (await call('GET', `/r/cases/${caseId}`)).json()).data;
    expect(d.appeals).toEqual([{ appealId: 'APL-AAAAAAAAAAAA', status: 'open', filedAt: '2026-12-13T11:00:00.000Z', decidedAt: null, outcome: null }]);
    const reads = db.calls.slice(before).filter(c => c.table === 'safety_appeals');
    expect(reads.length).toBeGreaterThan(0);
    for (const r of reads) {
      expect(r.op).toBe('query');
      expect(r.where).toContain("data->>'caseId' = ?");
      expect(r.params).toContain(caseId);
    }
  });

  it('open /status carries whitelisted notification and recovery counters only; /overview has recovery counts and no ids', async () => {
    const s = (await (await fetch(`${base}/s/status`)).json()).data;
    expect(s.notifications).toMatchObject({ enabled: true, sent: 3, failed: 1, lastFailureCode: 'ECONNREFUSED' });
    expect(s.recovery).toMatchObject({ enabled: true, verifier: 'simulated', opened: 1, recoveringWithoutCase: 1 });
    for (const k of Object.keys(s.notifications)) expect(Object.hasOwn(NOTIFICATION_STATUS_KEYS, k), k).toBe(true);
    for (const k of Object.keys(s.recovery)) expect(Object.hasOwn(RECOVERY_STATUS_KEYS, k), k).toBe(true);
    expect(JSON.stringify(s)).not.toMatch(/leak@|CASE-ATO-LEAK|SLR-/);
    const o = (await (await fetch(`${base}/s/overview?hours=24`)).json()).data;
    expect(o.recovery).toMatchObject({ open: 0, inReview: 0, resolved: { recovered: 1, false_positive: 0, aborted: 0 }, fundsLostCases: 0 });
    expect(JSON.stringify(o.recovery)).not.toMatch(/SLR-|CASE-/);
  });
});

describe('open /status: RECOVERING accounts without a live recovery case', () => {
  const mount = (getDb, rt) => {
    const app = express();
    app.use('/s', createAtoSecurityRouter({ getDb, getRuntime: () => rt, now: () => NOW }));
    const srv = app.listen(0);
    return { srv, get: async () => (await (await fetch(`http://127.0.0.1:${srv.address().port}/s/status`)).json()).data };
  };
  it('a live (IN_REVIEW) case covers its account; an aborted (RESOLVED) one does not; a read error gives null, never a 500', async () => {
    const d = fakeQueryDb();
    const ids = new IdentityStore({ getDb: () => d });
    for (const s of ['SLR-R1', 'SLR-R2', 'SLR-R3']) await ids.provision({ sellerId: s, email: `${s.toLowerCase()}@example.test`, state: 'RECOVERING', runId: 'SIM-X', simulated: true });
    await ids.provision({ sellerId: 'SLR-R4', email: 'slr-r4@example.test', state: 'ACTIVE', runId: 'SIM-X', simulated: true });
    await d.insert('cases', 'case_id', 'CASE-ATO-AAAAAAAAAAAA', { caseId: 'CASE-ATO-AAAAAAAAAAAA', type: 'account_security', checkpoint: 'ATO_RECOVERY', status: 'IN_REVIEW', sellerId: 'SLR-R1', recovery: { step: 'FROZEN' } });
    await d.insert('cases', 'case_id', 'CASE-ATO-BBBBBBBBBBBB', { caseId: 'CASE-ATO-BBBBBBBBBBBB', type: 'account_security', checkpoint: 'ATO_RECOVERY', status: 'RESOLVED', sellerId: 'SLR-R2', recovery: { step: 'CLOSED', outcome: 'aborted' } });
    const rt = { recoveryStatus: { enabled: true, reason: null, verifier: 'none' }, recovery: { status: () => ({ opened: 2 }) } };
    const a = mount(() => d, rt);
    try { expect((await a.get()).recovery.recoveringWithoutCase).toBe(2); } finally { a.srv.close(); }
    const failing = { ...d, query: async () => { throw Object.assign(new Error('boom slr-r1@example.test'), { code: 'EX1' }); } };
    const b = mount(() => failing, rt);
    try {
      const s = await b.get();
      expect(s.recovery).toMatchObject({ enabled: true, opened: 2, recoveringWithoutCase: null });
      expect(JSON.stringify(s)).not.toMatch(/boom|example\.test/);
    } finally { b.srv.close(); }
  });
  it('fix 4: a failed read is cached as null for the TTL (a DB outage does not re-run the scan on every /status)', async () => {
    const d = fakeQueryDb();
    let queries = 0;
    const failing = { ...d, query: async () => { queries++; throw Object.assign(new Error('down'), { code: 'ECONNREFUSED' }); } };
    const rt = { recoveryStatus: { enabled: true, reason: null, verifier: 'none' }, recovery: { status: () => ({}) } };
    const a = mount(() => failing, rt);
    try {
      expect((await a.get()).recovery.recoveringWithoutCase).toBeNull();
      const after = queries;
      expect(after).toBeGreaterThan(0);
      expect((await a.get()).recovery.recoveringWithoutCase).toBeNull();
      expect(queries).toBe(after);
    } finally { a.srv.close(); }
  });
  it('final fix Minor 8: a hanging DB read never hangs /status: the count answers null after a short timeout', async () => {
    const d = fakeQueryDb();
    const hanging = { ...d, query: () => new Promise(() => {}) };
    const rt = { recoveryStatus: { enabled: true, reason: null, verifier: 'none' }, recovery: { status: () => ({ opened: 0 }) } };
    const a = mount(() => hanging, rt);
    try {
      const t0 = Date.now();
      const s = await a.get();
      expect(Date.now() - t0).toBeLessThan(2000);
      expect(s.recovery).toMatchObject({ enabled: true, recoveringWithoutCase: null });
    } finally { a.srv.close(); }
  }, 5000);
  it('a runtime with recovery OFF does not read the database', async () => {
    const d = fakeQueryDb();
    const a = mount(() => d, { recoveryStatus: { enabled: false, reason: 'disabled_by_env' }, recovery: null });
    try {
      expect((await a.get()).recovery).toEqual({ enabled: false, reason: 'disabled_by_env' });
      expect(d.calls.length).toBe(0);
    } finally { a.srv.close(); }
  });
});

describe('orphaned case-hold backstop (wired into the prevention hold sweeper)', () => {
  const T = '2026-12-13T12:00:00.000Z';
  const hold = (id, caseId, sellerId) => ({ holdId: id, sellerId, eventId: `E-${id}`, amount: 10, status: 'HELD', heldAt: '2026-12-10T00:00:00.000Z', expiresAt: CASE_BOUND_EXPIRES_AT, caseBound: true, caseId });
  const setup = async () => {
    const d = fakeQueryDb();
    await d.insert('ato_payout_holds', 'hold_id', 'HLD-1', hold('HLD-1', 'CASE-ATO-111111111111', 'SLR-B1'));   // case gone, account ACTIVE: released
    await d.insert('ato_payout_holds', 'hold_id', 'HLD-2', hold('HLD-2', 'CASE-ATO-222222222222', 'SLR-B2'));   // case aborted, account RECOVERING: kept
    await d.insert('ato_payout_holds', 'hold_id', 'HLD-3', hold('HLD-3', 'CASE-ATO-333333333333', 'SLR-B3'));   // live case: kept
    await d.insert('cases', 'case_id', 'CASE-ATO-222222222222', { caseId: 'CASE-ATO-222222222222', type: 'account_security', checkpoint: 'ATO_RECOVERY', status: 'RESOLVED', sellerId: 'SLR-B2', recovery: { step: 'CLOSED' } });
    await d.insert('cases', 'case_id', 'CASE-ATO-333333333333', { caseId: 'CASE-ATO-333333333333', type: 'account_security', checkpoint: 'ATO_RECOVERY', status: 'IN_REVIEW', sellerId: 'SLR-B3', recovery: { step: 'FROZEN' } });
    const ids = new IdentityStore({ getDb: () => d });
    await ids.provision({ sellerId: 'SLR-B1', state: 'ACTIVE', runId: 'SIM-B', simulated: true });
    await ids.provision({ sellerId: 'SLR-B2', state: 'RECOVERING', runId: 'SIM-B', simulated: true });
    await ids.provision({ sellerId: 'SLR-B3', state: 'RECOVERING', runId: 'SIM-B', simulated: true });
    return d;
  };
  const statusOf = async (d, id) => (await d.getById('ato_payout_holds', 'hold_id', id)).data.status;

  it('releases only holds whose case is gone or terminal and whose account is not RECOVERING; each release audited, never awaited', async () => {
    const d = await setup();
    const record = vi.fn(() => new Promise(() => {}));   // a hanging audit never blocks the sweep
    const rec = createRecoveryService({ getDb: () => d, clock: () => Date.parse(T), log: () => {}, getAudit: () => ({ record }) });
    const released = await rec.releaseOrphanedHolds();
    expect(released.map(h => h.holdId)).toEqual(['HLD-1']);
    expect(await statusOf(d, 'HLD-1')).toBe('RELEASED');
    expect((await d.getById('ato_payout_holds', 'hold_id', 'HLD-1')).data.releaseReason).toBe('case_closed_backstop');
    expect(await statusOf(d, 'HLD-2')).toBe('HELD');
    expect(await statusOf(d, 'HLD-3')).toBe('HELD');
    expect(record).toHaveBeenCalledTimes(1);
    expect(record.mock.calls[0][0]).toMatchObject({ type: 'account_security.payout_hold_changed', subject: { kind: 'account', id: 'SLR-B1' }, summary: { holdStatus: 'RELEASED', releaseReason: 'case_closed_backstop', caseBound: true } });
    expect(rec.status().backstopReleased).toBe(1);
  });

  it('a throwing case reader releases nothing (a read error is never "case absent")', async () => {
    const d = await setup();
    const failing = { ...d, getById: async (t, pk, id) => { if (t === 'cases') throw Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }); return d.getById(t, pk, id); } };
    const rec = createRecoveryService({ getDb: () => failing, clock: () => Date.parse(T), log: () => {} });
    await expect(rec.releaseOrphanedHolds()).rejects.toMatchObject({ code: 'ETIMEDOUT' });
    for (const id of ['HLD-1', 'HLD-2', 'HLD-3']) expect(await statusOf(d, id)).toBe('HELD');
  });

  it('a throwing identity reader releases nothing (a read error is never "not recovering")', async () => {
    const d = await setup();
    const failing = { ...d, getById: async (t, pk, id) => { if (t === 'seller_identities') throw Object.assign(new Error('down'), { code: 'ECONNRESET' }); return d.getById(t, pk, id); } };
    const rec = createRecoveryService({ getDb: () => failing, clock: () => Date.parse(T), log: () => {} });
    await expect(rec.releaseOrphanedHolds()).rejects.toMatchObject({ code: 'ECONNRESET' });
    for (const id of ['HLD-1', 'HLD-2', 'HLD-3']) expect(await statusOf(d, id)).toBe('HELD');
  });

  it('fix 1: a failure after one release (a phase-2 re-read throws) still audits and counts the hold already released', async () => {
    const d = await setup();
    await d.insert('ato_payout_holds', 'hold_id', 'HLD-4', hold('HLD-4', 'CASE-ATO-444444444444', 'SLR-B1'));   // a second orphan
    let holdReads = 0;
    const failing = { ...d, getById: async (t, pk, id) => {
      if (t === 'ato_payout_holds' && ++holdReads === 2) throw Object.assign(new Error('blip'), { code: 'ECONNRESET' });
      return d.getById(t, pk, id);
    } };
    const record = vi.fn();
    const rec = createRecoveryService({ getDb: () => failing, clock: () => Date.parse(T), log: () => {}, getAudit: () => ({ record }) });
    await expect(rec.releaseOrphanedHolds()).rejects.toMatchObject({ code: 'ECONNRESET' });
    const released = [];
    for (const id of ['HLD-1', 'HLD-4']) if (await statusOf(d, id) === 'RELEASED') released.push(id);
    expect(released).toHaveLength(1);
    expect(record).toHaveBeenCalledTimes(1);
    expect(record.mock.calls[0][0].refs).toContain(released[0]);
    expect(rec.status().backstopReleased).toBe(1);
  });

  it('fix 1: a hold released by a concurrent close after the decisions is neither re-released nor audited again', async () => {
    const d = await setup();
    const racing = { ...d, getById: async (t, pk, id) => {
      if (t === 'seller_identities' && id === 'SLR-B1') {   // the close of HLD-1's case lands between decision and release
        const h = (await d.getById('ato_payout_holds', 'hold_id', 'HLD-1')).data;
        await d.insert('ato_payout_holds', 'hold_id', 'HLD-1', { ...h, status: 'RELEASED', releaseReason: 'recovery_false_positive', releasedAt: T });
      }
      return d.getById(t, pk, id);
    } };
    const record = vi.fn();
    const rec = createRecoveryService({ getDb: () => racing, clock: () => Date.parse(T), log: () => {}, getAudit: () => ({ record }) });
    expect(await rec.releaseOrphanedHolds()).toEqual([]);
    expect((await d.getById('ato_payout_holds', 'hold_id', 'HLD-1')).data.releaseReason).toBe('recovery_false_positive');
    expect(record).not.toHaveBeenCalled();
    expect(rec.status().backstopReleased).toBe(0);
  });

  it('fix 1: the backstop takes the per-case lock, so it waits for a step running on that case', async () => {
    const d = await setup();
    const rec = createRecoveryService({ getDb: () => d, clock: () => Date.parse(T), log: () => {} });
    let release;
    const blocker = rec._lock('CASE-ATO-111111111111', () => new Promise(r => { release = r; }));
    const sweep = rec.releaseOrphanedHolds();
    await new Promise(r => setTimeout(r, 20));
    expect(await statusOf(d, 'HLD-1')).toBe('HELD');   // still waiting on the case lock
    release();
    await blocker;
    expect((await sweep).map(h => h.holdId)).toEqual(['HLD-1']);
  });

  it('the prevention sweeper runs the backstop in its own pass; a backstop failure is counted and never skips expiry', async () => {
    const holds = { expireDue: vi.fn(async () => []) };
    const p = new AtoPrevention({ tracker: {}, executor: { auditHoldChange: vi.fn() }, holds, log: () => {} });
    const backstop = vi.fn(async () => { throw Object.assign(new Error('x'), { code: 'EBACK' }); });
    p.setHoldBackstop(backstop);
    await p.sweep();
    expect(backstop).toHaveBeenCalledTimes(1);
    expect(holds.expireDue).toHaveBeenCalledTimes(1);
    expect(p.status().sweepFailed).toBe(1);
  });
});

describe('F-m6 (other direction): a recovery step keeps notes added while it ran', () => {
  it('RecoveryCaseStore.save re-reads notes, so a concurrent case-queue note survives the step\'s full-row write', async () => {
    const { RecoveryCaseStore } = await import('../recovery/case-store.js');
    const d = fakeQueryDb();
    const store = new RecoveryCaseStore({ getDb: () => d });
    const c = { caseId: 'CASE-ATO-CCCCCCCCCCCC', type: 'account_security', checkpoint: 'ATO_RECOVERY', status: 'OPEN', sellerId: 'SLR-N1', recovery: { step: 'OPENED' }, createdAt: '2026-12-13T00:00:00.000Z' };
    await store.create(c);
    const loaded = await store.get(c.caseId);
    const cur = (await d.getById('cases', 'case_id', c.caseId)).data;
    await d.update('cases', 'case_id', c.caseId, { ...cur, notes: [{ author: 'bob', text: 'called', timestamp: '2026-12-13T00:30:00.000Z' }] });
    await store.save({ ...loaded, status: 'IN_REVIEW', recovery: { step: 'FROZEN' } });
    const row = (await d.getById('cases', 'case_id', c.caseId)).data;
    expect(row.recovery.step).toBe('FROZEN');
    expect(row.notes.map(n => n.text)).toEqual(['called']);
  });
});
