// backend/services/kya/__tests__/liability-api.test.js — plan K4 Task 4: the liability routes over HTTP. Both tokens for every action, strict
// bodies, the reviewer of the token only, no value of a purchase or a hash in any answer, and what each kind of "off" says.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import express from 'express';
const dbRef = vi.hoisted(() => ({ current: null }));
vi.mock('../../../shared/common/database-factory.js', () => ({ getDbOps: () => dbRef.current }));
const { liabilityWorld, OUTSIDE, OP, ANA, BEN, CAZ, NOW } = await import('./helpers/liability-world.js');
const { requireSafetyAdmin, requireSafetyAdminRead } = await import('../../trust-safety/api/admin-auth.js');
const { createKyaRouter } = await import('../api.js');
const { createKyaAnalystRouter } = await import('../analyst-api.js');
const { liabilityIdFor } = await import('../liability/service.js');

const ADMIN = 'kya-test-admin-token';
const TOKENS = { 'reviewer-token-aaaaaaaaaaaa': ANA, 'reviewer-token-bbbbbbbbbbbb': BEN, 'reviewer-token-cccccccccccc': CAZ };
const [T_ANA, T_BEN, T_CAZ] = Object.keys(TOKENS);
const PRIVATE = /BYR-|SLR-|kpr_|krv_|"x":|SECRET/;
let w; let runtime; let base; let server; let logs;

beforeEach(async () => {
  w = liabilityWorld({ dbRef }); await w.operator(); logs = [];
  runtime = { coreStatus: { enabled: true, reason: null }, services: { stores: w.stores }, liability: { evidence: null, service: w.svc }, liabilityStatus: { enabled: true, reason: null } };
  const app = express(); app.use(express.json());
  app.use('/api/kya', createKyaAnalystRouter({ getRuntime: () => runtime, getReviewerStore: () => ({ resolve: async (t) => TOKENS[t] ?? null }), adminWrite: requireSafetyAdmin({ getToken: () => ADMIN }), log: (m) => logs.push(m) }));
  app.use('/api/kya', createKyaRouter({ getRuntime: () => runtime, adminRead: requireSafetyAdminRead({ getToken: () => ADMIN }), now: () => w.now, log: (m) => logs.push(m) }));
  server = app.listen(0, '127.0.0.1'); await new Promise(r => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}/api/kya`;
});
afterEach(() => new Promise(r => server.close(r)));

/** Every answer of these routes is checked for what may never be in one. */
async function answer(res) { const text = await res.text(); expect(text).not.toMatch(PRIVATE); return { status: res.status, body: JSON.parse(text) }; }
const get = async (path, { admin = ADMIN } = {}) => answer(await fetch(base + path, { headers: admin ? { 'x-safety-admin-token': admin } : {} }));
const post = async (path, body, token = T_ANA, { admin = ADMIN } = {}) => answer(await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...(admin ? { 'x-safety-admin-token': admin } : {}), ...(token ? { 'x-safety-reviewer-token': token } : {}) }, body: JSON.stringify(body) }));
const idOf = (d) => liabilityIdFor(d.disputeId);
const version = async (d) => (await w.row(d)).version;

const ACTIONS = (id) => [
  [`/liability/${id}/confirm`, { version: 1, party: 'operator', reasonCode: 'evidence_reviewed' }], [`/liability/${id}/recover`, { version: 2 }], [`/liability/${id}/reverse`, { version: 2, reasonCode: 'appeal_upheld' }],
  [`/liability/${id}/reopen`, { version: 2, reasonCode: 'new_evidence' }], [`/operators/${OP}/reserve-deposits`, { amountUsd: 100, depositRef: 'deposit-0001' }]
];

describe('who may do it', () => {
  it('reads need the admin token, actions both tokens; without them nothing is written', async () => {
    const d = w.dispute(1); await w.svc.sweep(); const writes = w.writes();
    for (const path of ['/liability', '/liability/summary', `/liability/${idOf(d)}`]) for (const admin of [null, 'wrong']) expect((await get(path, { admin })).status, path).toBe(401);
    for (const [path, body] of ACTIONS(idOf(d))) {
      expect((await post(path, body, T_ANA, { admin: null })).status, path).toBe(401);
      for (const token of [null, 'reviewer-token-unknown00']) expect((await post(path, body, token)).status, path).toBe(401);
    }
    expect(w.writes()).toBe(writes);
  });
  it('a body with a missing, wrong or further field is refused before anything is read: no reviewer and no amount to recover can be named', async () => {
    const d = w.dispute(1); await w.svc.sweep(); const writes = w.writes();
    for (const [path, body] of ACTIONS(idOf(d))) {
      const bad = [[], {}, { ...body, reviewerId: 'ben' }, { ...body, reviewer: BEN }, { ...body, amountCents: 1 }, ...Object.keys(body).flatMap(k => [null, [body[k]], {}, ''].map(v => ({ ...body, [k]: v })))];
      if ('version' in body) bad.push({ ...body, version: '1' }, { ...body, version: 0 }, { ...body, version: 1.5 });
      for (const b of bad) expect([path, b, (await post(path, b)).status]).toEqual([path, b, 400]);
    }
    expect((await post('/liability/KLB-short/recover', { version: 1 })).body).toEqual({ success: false, error: 'invalid_id' });
    expect((await post('/operators/KOP-x/reserve-deposits', { amountUsd: 1, depositRef: 'deposit-0001' })).body.error).toBe('invalid_id');
    expect(w.writes()).toBe(writes);
  });
});

describe('one case from proposal to reversal', () => {
  it('over HTTP: each step by the reviewer of its token, with the version the reviewer saw', async () => {
    const d = w.dispute(1); await w.svc.sweep(); const id = idOf(d); const at = `/liability/${id}`;
    expect((await post(`/operators/${OP}/reserve-deposits`, { amountUsd: 100, depositRef: 'deposit-0001' })).body.data).toEqual({ status: 'posted', balanceCents: 10000 });
    expect((await post(`${at}/recover`, { version: 1 }, T_BEN)).body).toEqual({ success: false, error: 'not_recoverable' });
    expect(await post(`${at}/confirm`, { version: 9, party: 'operator', reasonCode: 'evidence_reviewed' })).toEqual({ status: 409, body: { success: false, error: 'version_conflict' } });
    expect((await post(`${at}/confirm`, { version: 1, party: 'operator', reasonCode: 'evidence_reviewed' })).body.data).toEqual({ status: 'confirmed', pendingSecondReview: false, version: 2 });
    expect(await post(`${at}/recover`, { version: 2 }, T_ANA)).toEqual({ status: 409, body: { success: false, error: 'second_reviewer_required' } });
    expect((await post(`${at}/recover`, { version: 2 }, T_BEN)).body.data).toMatchObject({ status: 'recovered', amountCents: 4999 });
    expect((await get(at)).body.data).toMatchObject({ status: 'recovered', reserve: { balanceCents: 5001 }, confirmed: { party: 'operator', reviewerId: 'ana' }, recovery: { status: 'posted', reviewerId: 'ben', amountCents: 4999, seq: 1 } });
    expect((await post(`${at}/reverse`, { version: await version(d), reasonCode: 'appeal_upheld' }, T_CAZ)).body.data.status).toBe('reversed');
    expect((await get('/liability/summary')).body.data).toMatchObject({ grossCents: 4999, recoveredCents: 4999, reversedCents: 4999, netCents: 4999, byParty: { operator: { cases: 1, lossCents: 4999 } } });
    expect((await post(`${at}/reopen`, { version: await version(d), reasonCode: 'recovery_reversed' })).body.data).toMatchObject({ status: 'proposed' });
    expect((await get(at)).body.data).toMatchObject({ status: 'proposed', reopened: true, confirmed: null });
  });
  it('an override waits for the second reviewer, and the answer says so', async () => {
    const d = w.dispute(1); await w.svc.sweep(); const path = `/liability/${idOf(d)}/confirm`;
    expect((await w.row(d)).proposal.party).toBe('operator');
    const body = { version: 1, party: 'platform', reasonCode: 'override_documented' };
    expect((await post(path, body)).body.data).toEqual({ status: 'proposed', pendingSecondReview: true, version: 2 });
    expect((await get(`/liability/${idOf(d)}`)).body.data).toMatchObject({ version: 2, pendingApproval: { party: 'platform', reviewerId: 'ana' } });
    expect(await post(path, body, T_BEN)).toEqual({ status: 409, body: { success: false, error: 'version_conflict' } });   // the screen from before the first approval
    expect((await post(path, { ...body, version: 2 })).body.error).toBe('second_reviewer_required');
    expect((await post(path, { ...body, version: 2 }, T_BEN)).body.data.status).toBe('confirmed');
  });
  it('a reserve that is too small, a used reference and an unknown case or operator are answered with their codes', async () => {
    const d = w.dispute(1); await w.svc.sweep(); await w.confirm(d);
    expect(await post(`/liability/${idOf(d)}/recover`, { version: 2 }, T_BEN)).toEqual({ status: 422, body: { success: false, error: 'reserve_insufficient' } });
    const deposit = (amountUsd, op = OP) => post(`/operators/${op}/reserve-deposits`, { amountUsd, depositRef: 'deposit-0001' });
    await deposit(10);
    expect(await deposit(11)).toEqual({ status: 409, body: { success: false, error: 'posting_conflict' } });
    expect((await deposit(0.001)).status).toBe(422);
    expect((await deposit(10, 'KOP-BBBBBBBBBBBBBBBB')).status).toBe(404);
    for (const [status, r] of [[404, await get('/liability/KLB-ABCDEFGHIJKLMNOP')], [404, await post('/liability/KLB-ABCDEFGHIJKLMNOP/recover', { version: 1 })], [400, await get('/liability/nothing')]]) expect(r.status).toBe(status);
  });
});

describe('what is shown', () => {
  it('the detail: finding, dispute, money and both limits; nothing of the purchase; reading writes nothing', async () => {
    const d = w.dispute(1); await w.svc.sweep(); const writes = w.writes();
    const { data } = (await get(`/liability/${idOf(d)}`)).body;
    expect(data).toMatchObject({ disputeId: d.disputeId, evidence: 'same', proposal: { party: 'operator' }, dispute: { state: 'lost', settled: true, amountCents: 4999, loss: { amountCents: 4999, posted: true } }, reserve: { balanceCents: 0 }, history: [{ action: 'proposed', by: 'system' }] });
    expect(data).not.toHaveProperty('runId'); expect(data.dispute).not.toHaveProperty('purchase');
    expect(data.proposal.text.length).toBeGreaterThan(10);
    expect(data.limits.map(l => l.code)).toEqual(['proposal_is_not_a_decision', 'reputation_counts_every_lost_dispute', 'reviewer_ids_are_not_people', 'account_holder_needs_two_reviewers']);
    w.facts[d.disputeId] = { ...OUTSIDE, hijackSignal: true, codes: [], scope: 'in_scope' };
    expect((await get(`/liability/${idOf(d)}`)).body.data).toMatchObject({ evidence: 'changed', proposal: { party: 'operator' } });
    w.facts[d.disputeId] = new Error('SECRET');
    expect((await get(`/liability/${idOf(d)}`)).body.data.evidence).toBe('not_read');
    w.disputes.length = 0;
    expect((await get(`/liability/${idOf(d)}`)).body.data).toMatchObject({ evidence: 'not_read', dispute: null });
    expect(w.writes()).toBe(writes);
  });
  it('a later page check: an open case is suggested again, a decided one stays and shows the present answer beside it', async () => {
    const AT = '2026-12-24T11:00:00.000Z'; const KEY = { ...OUTSIDE, codes: [], scope: 'in_scope', keyCompromise: 'confirmed', reservation: 'settled', compared: { ...OUTSIDE.compared, counterparty: 'same' }, hijackSignal: null, hijackGap: 'incomplete' };
    const open = w.dispute(1); const decided = w.dispute(2); const found = { ...KEY, hijackSignal: true, hijackGap: null, laterCheckAt: AT };
    for (const d of [open, decided]) w.facts[d.disputeId] = KEY;
    await w.svc.sweep(); await w.confirm(decided); const { confirmed, proposal } = await w.row(decided);
    const detail = async (d) => (await get(`/liability/${idOf(d)}`)).body.data;
    expect(await detail(decided)).toMatchObject({ evidence: 'same', present: null });
    for (const d of [open, decided]) w.facts[d.disputeId] = found;
    expect((await detail(open)).present.limits.map(l => l.text).join()).toContain('Only the later check found them, on 2026-12-24 at 11:00 UTC');   // before the sweep reaches it
    await w.svc.sweep();
    expect(await w.row(open)).toMatchObject({ status: 'proposed', version: 2, proposal: { party: 'operator' } }); expect(await detail(open)).toMatchObject({ evidence: 'same', present: null });
    expect(await w.row(decided)).toMatchObject({ status: 'confirmed', confirmed, proposal, attention: 'inputs_changed' });
    const shown = await detail(decided);
    expect(shown).toMatchObject({ evidence: 'changed', confirmedParty: 'operator', present: { party: 'operator', rule: 'key_compromised' } });
    expect(shown.proposal.limits.map(l => l.code)).not.toContain('manipulation_trace_found'); expect(shown.present.limits.map(l => l.code)).toContain('manipulation_trace_found');
    w.facts[decided.disputeId] = new Error('SECRET'); expect(await detail(decided)).toMatchObject({ evidence: 'not_read', present: null });
  });
  it('a later page check after the money was taken: the case cannot be reopened, but the recovery can be reversed', async () => {
    const d = w.dispute(1); await w.svc.sweep(); await w.deposit(100); await w.confirm(d); await w.recover(d);
    w.facts[d.disputeId] = { ...OUTSIDE, keyCompromise: 'suspected' }; await w.svc.sweep();
    expect(await w.row(d)).toMatchObject({ status: 'recovered', attention: 'inputs_changed' });
    await expect(w.svc.reopen({ ...(await w.at(d)), reasonCode: 'new_evidence', reviewer: { reviewerId: 'caz' } })).rejects.toMatchObject({ code: 'not_reopenable' });
    await w.reverse(d); expect(await w.row(d)).toMatchObject({ status: 'reversed', attention: null });
    await w.svc.reopen({ ...(await w.at(d)), reasonCode: 'recovery_reversed', reviewer: { reviewerId: 'caz' } }); expect((await w.row(d)).status).toBe('proposed');
  });
  it('a later check that is still open is said, outside what the digests are made of; not known when it cannot be read', async () => {
    const d = w.dispute(1); await w.svc.sweep(); const before = await w.row(d); const seen = async () => (await get(`/liability/${idOf(d)}`)).body.data;
    for (const [answer, shown] of [[async () => true, true], [async () => false, false], [async () => { throw new Error('SECRET'); }, null]]) { w.svc.evidence.laterCheckOpen = answer; expect(await seen()).toMatchObject({ laterCheckOpen: shown, evidence: 'same' }); }
    await w.svc.sweep(); expect(await w.row(d)).toEqual(before);
  });
  it('a started recovery: whether its debit is in the ledger, null when that cannot be read, and the operator it is taken from', async () => {
    const detail = async (x) => (await get(`/liability/${idOf(x)}`)).body.data;
    const d = w.dispute(1); await w.svc.sweep(); await w.deposit(100); expect((await detail(d)).debitPosted).toBe(false); await w.confirm(d);
    const stop = async (when) => { dbRef.current = { ...w.db, insert: async (t, pk, id, r) => { if (t === 'financial_ledger' && when(id)) throw new Error('db down'); return w.db.insert(t, pk, id, r); } }; await expect(w.recover(d)).rejects.toThrow('db down'); dbRef.current = w.db; };
    await stop(() => true); expect(await detail(d)).toMatchObject({ debitPosted: false, recovery: { status: 'pending', operatorId: OP } });
    await stop(id => id.endsWith('C')); expect((await detail(d)).debitPosted).toBe(true);
    const writes = w.writes(); dbRef.current = { ...w.db, getById: async (t, ...a) => { if (t === 'financial_ledger') throw new Error('SECRET'); return w.db.getById(t, ...a); } };
    expect((await detail(d)).debitPosted).toBeNull(); dbRef.current = w.db; expect(w.writes()).toBe(writes);
    await w.recover(d); expect(await detail(d)).toMatchObject({ status: 'recovered', debitPosted: true });
  });
  it('a reserve that is not answered in time is null too, and the rest of the case is shown', async () => {
    const d = w.dispute(1); await w.svc.sweep(); w.svc.ledger.balanceCents = async () => { throw Object.assign(new Error('SECRET'), { code: 'kya_store_timeout' }); };
    expect(await get(`/liability/${idOf(d)}`)).toMatchObject({ status: 200, body: { data: { reserve: { balanceCents: null }, evidence: 'same', dispute: { state: 'lost' } } } });
  });
  it('the list row carries the flag, and the open status the risk events that were left out', async () => {
    const [d, e] = [w.dispute(1), w.dispute(2)]; await w.svc.sweep(); await w.deposit(); w.svc.riskEvents = { liabilityAssigned: async () => 'capped' }; await w.confirm(d); await w.recover(d); d.state = 'won'; await w.svc.sweep();
    expect(Object.fromEntries((await get('/liability')).body.data.cases.map(c => [c.liabilityId, c.attention]))).toEqual({ [idOf(d)]: 'recovery_basis_gone', [idOf(e)]: null });
    expect((await get('/status', { admin: null })).body.data.liability).toMatchObject({ riskEventsCapped: 1, riskEventsFailed: 0 });
  });
  it('a reserve that cannot be summed is null, never 0', async () => {
    const d = w.dispute(1); await w.svc.sweep(); await w.deposit(10);
    const debit = w.rows('financial_ledger').find(r => r.accountType === 'OPERATOR_RESERVE'); debit.amount = 'x';
    expect((await get(`/liability/${idOf(d)}`)).body.data.reserve).toEqual({ balanceCents: null });
  });
  it('the list: newest first, by status and flag, in pages that miss and repeat nothing', async () => {
    for (let i = 0; i < 7; i++) { w.now = NOW + Math.floor(i / 2) * 1000; w.dispute(i); await w.svc.sweep(); }
    const all = (await get('/liability')).body.data;
    expect([all.total, all.nextCursor]).toEqual([7, null]);
    const times = all.cases.map(c => c.createdAt); expect(times).toEqual([...times].sort().reverse());
    const seen = []; let cursor = '';
    do { const { data } = (await get(`/liability?limit=2${cursor && `&cursor=${encodeURIComponent(cursor)}`}`)).body; seen.push(...data.cases); cursor = data.nextCursor; } while (cursor);
    expect(seen).toEqual(all.cases);
    const d = w.disputes[0]; await w.deposit(); await w.confirm(d); await w.recover(d); d.state = 'won'; await w.svc.sweep();
    for (const [q, ids] of [['status=recovered', [idOf(d)]], ['attention=true', [idOf(d)]], ['status=confirmed', []], ['status=proposed&attention=true', []]]) expect((await get(`/liability?${q}`)).body.data.cases.map(c => c.liabilityId), q).toEqual(ids);
    expect((await get('/liability?attention=false')).body.data.total).toBe(6);
    for (const q of ['status=x', 'attention=1', 'cursor=x', 'cursor=2026-12-24T12:00:00.000Z_x', 'limit=101', 'status=a&status=b']) expect((await get(`/liability?${q}`)).status, q).toBe(400);
  });
  it('the sums count what Payments booked, each dispute once; a second recovery keeps the first', async () => {
    const [a, , c] = [w.dispute(1), w.dispute(2, { state: 'won', loss: null }), w.dispute(3)]; await w.svc.sweep(); await w.deposit();
    await w.confirm(a); await w.recover(a); await w.reverse(a);
    await w.svc.reopen({ ...(await w.at(a)), reasonCode: 'recovery_reversed', reviewer: ANA }); await w.confirm(a, ANA); await w.confirm(a, BEN); await w.recover(a, CAZ);
    await w.confirm(c);
    expect((await get('/liability/summary')).body.data).toMatchObject({ disputes: 3, cases: { total: 3, simulated: 3, proposed: 1, confirmed: 1, recovered: 1, reversed: 0 }, grossCents: 9998, recoveredCents: 9998, reversedCents: 4999, netCents: 4999, byParty: { operator: { cases: 2, lossCents: 9998 } } });
  });
});

describe('the sums and displays, one by one', () => {
  const summary = async () => (await get('/liability/summary')).body.data;
  const detail = async (d) => (await get(`/liability/${idOf(d)}`)).body.data;
  const both = async (d, party) => { for (const r of [ANA, BEN]) await w.svc.confirm({ ...(await w.at(d)), party, reasonCode: 'override_documented', reviewer: r }); };
  it('every sum of a mixed book, each number different from its neighbours', async () => {
    const amount = (n) => ({ amountCents: n, loss: { lossId: `PLS-${n}`, amountCents: n, posted: true } });
    const [a, b, c, e] = [w.dispute(1, amount(1000)), w.dispute(2, { ...amount(200), state: 'accepted' }), w.dispute(3, amount(30)), w.dispute(4, { ...amount(5), simulated: false })];
    w.dispute(5, { ...amount(7), state: 'submitted' }); w.dispute(6, { ...amount(9), loss: { lossId: 'x', amountCents: 9, posted: false } });
    w.facts[e.disputeId] = { ...OUTSIDE, keyCompromise: 'suspected' };   // nobody is proposed
    await w.svc.sweep(); await w.deposit();
    await w.confirm(a); await w.recover(a); await w.confirm(b); await w.recover(b); await w.reverse(b); await both(c, 'platform');
    a.state = 'won'; await w.svc.sweep(); a.state = 'lost';
    const rules = await Promise.all([a, b, c, e].map(async x => (await w.row(x)).proposal.rule)); expect(rules[3]).not.toBe(rules[0]);
    expect(await summary()).toEqual({
      disputes: 6, cases: { total: 6, simulated: 5, proposed: 3, confirmed: 1, recovered: 1, reversed: 1 }, attention: 1, waitingForSecondReviewer: 0, reservesBelowZero: { operators: 0, cases: 0 },
      grossCents: 1235, recoveredCents: 1200, reversedCents: 200, netCents: 235,
      byParty: { operator: { cases: 2, lossCents: 1200 }, platform: { cases: 1, lossCents: 30 } },
      byProposedParty: { operator: { cases: 5, lossCents: 1230 }, nobody: { cases: 1, lossCents: 5 } },
      byRule: { [rules[0]]: { cases: 5, lossCents: 1230 }, [rules[3]]: { cases: 1, lossCents: 5 } }, limits: expect.any(Array)
    });
  });
  it('a recovery that was given up, or is only planned, is no money taken', async () => {
    const d = w.dispute(1); await w.svc.sweep(); await w.deposit(); await w.confirm(d);
    const { insert } = w.db; dbRef.current = { ...w.db, insert: async (t, ...x) => { if (t === 'financial_ledger') throw new Error('down'); return insert(t, ...x); } };
    await expect(w.recover(d)).rejects.toThrow(); dbRef.current = w.db;
    expect(await summary()).toMatchObject({ recoveredCents: 0, reversedCents: 0, netCents: 4999 });
    await w.svc.reopen({ ...(await w.at(d)), reasonCode: 'new_evidence', reviewer: ANA }); await both(d, 'operator'); await w.recover(d, CAZ);
    expect(await summary()).toMatchObject({ recoveredCents: 4999, reversedCents: 0, netCents: 0 });
    expect((await detail(d)).recovery).toMatchObject({ seq: 2, completedBy: 'caz', earlier: [{ seq: 1, amountCents: 4999, outcome: 'abandoned' }] });
  });
  it('a reserve below zero: in the summary by operator and case, in the status, on the case', async () => {
    const [a, b] = [w.dispute(1), w.dispute(2)]; await w.svc.sweep(); await w.deposit(); for (const d of [a, b]) { await w.confirm(d); await w.recover(d); }
    for (const r of w.rows('financial_ledger')) if (r.transactionType === 'OPERATOR_RESERVE_DEPOSIT') r.amount = 1;
    await w.svc.sweep();
    expect(await summary()).toMatchObject({ reservesBelowZero: { operators: 1, cases: 2 }, attention: 2 });
    expect((await get('/status', { admin: null })).body.data.liability).toMatchObject({ reserveNegative: 1 });
    expect(await detail(a)).toMatchObject({ reserve: { balanceCents: -9898 }, attentionCodes: ['reserve_negative'] });
  });
  it('the detail of a reversed override: who proposed, confirmed, took and gave back', async () => {
    const d = w.dispute(1); w.facts[d.disputeId] = { ...OUTSIDE, keyCompromise: 'suspected' }; await w.svc.sweep(); await w.deposit(); await both(d, 'operator'); await w.recover(d, CAZ); await w.reverse(d, ANA);
    const shown = await detail(d);
    expect(shown.confirmed).toMatchObject({ party: 'operator', override: true, firstReviewerId: 'ana', reviewerId: 'ben', reasonCode: 'override_documented' });
    expect(shown.recovery).toMatchObject({ reviewerId: 'caz', completedBy: 'caz', reversal: { status: 'posted', reviewerId: 'ana', completedBy: 'ana', reasonCode: 'assigned_in_error' } });
    expect([shown.recovery.entryIds.length, shown.recovery.reversal.entryIds.length, shown.proposed.party, shown.confirmedParty, shown.recoveryStatus]).toEqual([2, 2, null, 'operator', 'posted']);
    expect(shown.history.map(h => h.action)).toEqual(['proposed', 'first_approval', 'confirmed', 'recovery_started', 'recovered', 'reversal_started', 'reversed']);
    expect(shown.history[1]).toMatchObject({ by: 'ana', party: 'operator' });
  });
  it('a first approval is shown while it counts: not after a day, and not for an older version', async () => {
    const d = w.dispute(1); await w.svc.sweep(); const approve = async () => w.svc.confirm({ ...(await w.at(d)), party: 'platform', reasonCode: 'override_documented', reviewer: ANA });
    await approve(); w.now += 24 * 3600e3 - 1; expect((await detail(d)).pendingApproval).toMatchObject({ reviewerId: 'ana' });
    w.now += 1; expect((await detail(d)).pendingApproval).toBeNull();
    await approve(); const row = await w.row(d); await w.stores.liability.update({ ...row, version: row.version + 1 });
    expect((await detail(d)).pendingApproval).toBeNull();
  });
  it('the notes are those of now while the evidence says the same, and the stored ones when it does not', async () => {
    const held = { ...OUTSIDE, codes: ['reservation_ok'], scope: 'in_scope', reservation: 'held', compared: { ...OUTSIDE.compared, counterparty: 'same' } };
    const d = w.dispute(1); w.facts[d.disputeId] = held; await w.svc.sweep(); const before = await detail(d);
    w.facts[d.disputeId] = { ...held, reservation: 'settled' }; const after = await detail(d);
    expect([before.evidence, after.evidence]).toEqual(['same', 'same']); expect(after.proposal).not.toEqual(before.proposal);
    expect((await w.row(d)).proposal.facts).toEqual(before.proposal.facts);
    w.facts[d.disputeId] = { ...held, keyCompromise: 'confirmed' }; expect((await detail(d)).proposal).toEqual(before.proposal);
  });
  it('a last page that is exactly full has no next one', async () => {
    for (let i = 0; i < 4; i++) w.dispute(i);
    await w.svc.sweep();
    const first = (await get('/liability?limit=2')).body.data; const second = (await get(`/liability?limit=2&cursor=${encodeURIComponent(first.nextCursor)}`)).body.data;
    expect([first.cases.length, second.cases.length, second.nextCursor]).toEqual([2, 2, null]);
    expect((await get('/liability?limit=4')).body.data.nextCursor).toBeNull();
  });
  it('U32: the limits say why an account holder is named by two reviewers only, on every read, and not when the rule is switched off', async () => {
    const d = w.dispute(1); await w.svc.sweep(); const code = 'account_holder_needs_two_reviewers';
    for (const { limits } of [await summary(), await detail(d)]) expect(limits.find(l => l.code === code).text).toMatch(/cannot tell a manipulated agent from an honest one/);
    w.svc.reviewRule = { twoReviewersFor: [] }; expect((await summary()).limits.map(l => l.code)).not.toContain(code);
  });
  it('U31: the limits say that a reviewer id is not a person', async () => {
    const { limits } = await summary(); expect(limits.find(l => l.code === 'reviewer_ids_are_not_people').text).toMatch(/one person.*two/i);
  });
});

describe('what the page needs to say who may do what (plan K4 Task 6)', () => {
  const detail = async (d) => (await get(`/liability/${idOf(d)}`)).body.data;
  it('the list carries the state and amount of the dispute; when Payments cannot be read it says so instead of showing nothing', async () => {
    const d = w.dispute(1); await w.svc.sweep();
    expect((await get('/liability')).body.data).toMatchObject({ disputesRead: true, cases: [{ dispute: { state: 'lost', settled: true, amountCents: 4999, currency: 'USD' } }] });
    const read = w.svc.disputes.get; w.svc.disputes.get = async () => { throw new Error('SECRET'); };
    expect((await get('/liability')).body.data).toMatchObject({ disputesRead: false, cases: [{ liabilityId: idOf(d), dispute: null }] });
    w.svc.disputes.get = read; w.disputes.length = 0;
    expect((await get('/liability')).body.data).toMatchObject({ disputesRead: true, cases: [{ dispute: null }] });
  });
  it('the summary counts first approvals that still count, and no longer after a day', async () => {
    const d = w.dispute(1); w.dispute(2); await w.svc.sweep(); const waiting = async () => (await get('/liability/summary')).body.data.waitingForSecondReviewer;
    expect(await waiting()).toBe(0);
    await w.svc.confirm({ ...(await w.at(d)), party: 'platform', reasonCode: 'override_documented', reviewer: ANA }); expect(await waiting()).toBe(1);
    w.now += 24 * 3600e3; expect(await waiting()).toBe(0);
  });
  it('the detail names the parties that need two reviewers, from the switch that is on', async () => {
    const d = w.dispute(1); await w.svc.sweep();
    expect((await detail(d)).twoReviewersFor).toEqual(['principal']);
    w.svc.reviewRule = { twoReviewersFor: [] }; expect((await detail(d)).twoReviewersFor).toEqual([]);
  });
  it('the detail carries the eight agent facts, those kinds only; null when they cannot be read', async () => {
    const d = w.dispute(1); await w.svc.sweep(); expect((await detail(d)).agentFacts).toBeNull();
    w.svc.evidence.forRepresentment = async () => ({ agent_signature: 'verified', mandate_signature: 'valid', mandate_scope: 'out_of_scope', agent_key: 'good', mandate_cap: 100, mandate_expiry: '2027-01-15', agent_requests: null, charged_account: 'same', secret: 'SECRET' });
    expect((await detail(d)).agentFacts).toEqual([['agent_signature', 'verified'], ['mandate_signature', 'valid'], ['mandate_scope', 'out_of_scope'], ['agent_key', 'good'], ['mandate_cap', 100], ['mandate_expiry', '2027-01-15'], ['agent_requests', null], ['charged_account', 'same']].map(([kind, value]) => ({ kind, value })));
    w.svc.evidence.forRepresentment = async () => { throw new Error('SECRET'); }; expect((await detail(d)).agentFacts).toBeNull();
  });
  it('the held-out result is served to the admin only, with the sentence beside a suggestion of the account holder', async () => {
    expect((await get('/liability/evaluation', { admin: null })).status).toBe(401);
    const { data } = (await get('/liability/evaluation')).body;
    expect(data).toMatchObject({ available: true, report: { kind: 'held_out' }, principal: { separates: false } });
    expect(data.principal.text).toContain(`${data.principal.victims.count} of ${data.principal.victims.of}`);
  });
});

describe('when it is off', () => {
  const routes = () => ['/liability', '/liability/summary', '/liability/KLB-ABCDEFGHIJKLMNOP'];
  it('without migration 033: 503 migrationRequired on these routes, also when the table is missing at read time', async () => {
    runtime = { ...runtime, liability: { service: null }, liabilityStatus: { enabled: false, reason: 'migration_033_missing' } };
    for (const p of routes()) expect(await get(p)).toEqual({ status: 503, body: { success: false, error: 'migration_033_missing', code: 'migration_033_missing', migrationRequired: true } });
    expect((await post('/liability/KLB-ABCDEFGHIJKLMNOP/recover', { version: 1 })).body.migrationRequired).toBe(true);
    expect((await get('/operators')).status).toBe(200);
    runtime = { ...runtime, liability: { service: w.svc } };
    const { query } = w.db; w.db.query = async (t, ...a) => { if (t === 'kya_liability') throw Object.assign(new Error('relation "kya_liability" does not exist'), { code: '42P01' }); return query(t, ...a); };
    expect((await get('/liability')).body).toMatchObject({ error: 'migration_033_missing', migrationRequired: true });
  });
  it('for another reason, or not started: 503 with it', async () => {
    for (const [reason, error] of [['disabled_by_env', 'liability_off:disabled_by_env'], ['db_probe_failed:ECONNREFUSED', 'liability_off:db_probe_failed']]) {
      runtime = { ...runtime, liability: { service: null }, liabilityStatus: { enabled: false, reason } };
      for (const p of routes()) expect(await get(p)).toEqual({ status: 503, body: { success: false, error } });
    }
    runtime = null;
    for (const p of routes()) expect(await get(p)).toEqual({ status: 503, body: { success: false, error: 'liability_off:kya_unavailable' } });
  });
  it('a failure inside is 500 without its text', async () => {
    w.db.query = async () => { throw new Error('SECRET at 10.0.0.1'); };
    expect(await get('/liability')).toEqual({ status: 500, body: { success: false, error: 'kya_error' } });
    expect(logs.join()).not.toContain('SECRET');
  });
  it('the open status carries counts only', async () => {
    w.dispute(1); await w.svc.sweep();
    expect((await get('/status', { admin: null })).body.data.liability).toMatchObject({ enabled: true, reason: null, proposed: 1, sweeps: 1, sweepFailed: 0 });
    expect(JSON.stringify((await get('/status', { admin: null })).body.data.liability)).not.toMatch(/K[A-Z]{2}-|PDS-|ana/);
  });
});
