// Plan P3 Task 11 (R2, ruling 13): reads need the admin token and are masked; every packet or money action needs the admin
// token AND a per-reviewer token, and a reviewer named in the body is rejected; open /overview carries counts only.
// Amendments: A3 (one definition of the query helpers), A7 (submit takes { packetVersion } only), A15 (the ATO victim's
// subjectId never appears in a response), A17 (the admin API uses the component's one LossService), A20 (reviewer identity).
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import express from 'express';
import { readFileSync } from 'fs';
const { dbRef } = vi.hoisted(() => ({ dbRef: { current: null } }));
vi.mock('../../../shared/common/database-factory.js', () => ({ getDbOps: () => dbRef.current }));
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { requireSafetyAdmin, requireSafetyAdminRead } from '../../trust-safety/api/admin-auth.js';
import { ReviewerStore } from '../../../agents/core/safety/governance/reviewer-store.js';
import { normalizeDisputeEvent } from '../../../agents/core/payment-risk/dispute-event.js';
import { isKnownReason } from '../disputes/reasons.js';
import { EvidenceBuilder } from '../disputes/evidence.js';
import { createSimulatedIssuerDecider } from '../simulator/issuer-decision.js';
import { createPaymentsDisputesRouter, createPaymentsLossesRouter } from '../disputes/api.js';
import { lossView } from '../disputes/views.js';
import { createPaymentsRiskRouter } from '../api.js';
import { disputeIdFor, lossIdFor } from '../disputes/ids.js';
import { disputeEvent } from './helpers/dispute-events.js';
import { seedCheckout, buildDisputeService } from './helpers/dispute-world.js';

const ADMIN = 'disputes-admin-token';
const RTOKEN = 'reviewer-token-ana-0123456789abcdef';
const CTOKEN = 'reviewer-token-cara-0123456789abcdef';
const REVOKED = 'reviewer-token-bob-0123456789abcdef';
const NOW = Date.parse('2026-12-20T12:00:30.000Z');
const D1 = disputeIdFor('PDR-TEST-000001');
const D2 = disputeIdFor('PDR-TEST-000002');
const LEAK = /BYR-|ctok_|cfp_|adr_|dvk_|ipk_|990001|4242|100\.72\.|SLR-VICTIM/;
let server, base, db, runtime, losses;
const audits = [];
const responses = [];
beforeAll(async () => {
  db = fakeQueryDb();
  dbRef.current = db;
  const built = buildDisputeService({ db, clock: () => NOW, evidence: new EvidenceBuilder({ getDb: () => db }), decider: createSimulatedIssuerDecider(), audit: { record: (e) => { audits.push(e); } } });
  const { service, ledger } = built;
  losses = built.losses;
  await seedCheckout(db);
  await seedCheckout(db, { checkoutId: 'CHK-TEST-000002', eventId: 'PCE-TEST-000002' });
  await seedCheckout(db, { checkoutId: 'CHK-TEST-000003', eventId: 'PCE-TEST-000003' });
  await seedCheckout(db, { checkoutId: 'CHK-TEST-000004', eventId: 'PCE-TEST-000004' });
  await seedCheckout(db, { checkoutId: 'CHK-TEST-000005', eventId: 'PCE-TEST-000005' });
  await service.intake(normalizeDisputeEvent(disputeEvent(), { isKnownReason }).event);
  await service.intake(normalizeDisputeEvent(disputeEvent({ eventId: 'PDE-TEST-000002', disputeRef: 'PDR-TEST-000002', checkoutId: 'CHK-TEST-000002' }), { isKnownReason }).event);
  await db.insert('pay_losses', 'loss_id', 'PLS-ato', { lossId: 'PLS-ato', source: 'ato_funds_lost', basis: 'ato_recovery', amountCents: 10000, ts: '2026-12-19T00:00:00.000Z', subjectKind: 'seller', subjectId: 'SLR-VICTIM', attribution: { reasonCategory: 'account_takeover', carrier: 'platform' }, runId: 'SIM-1', simulated: true });
  runtime = { disputesStatus: { enabled: true, reason: null }, disputes: { service, losses, ledger, drafter: null, status: () => service.status() }, ingestionStatus: { enabled: true, reason: null }, preventionStatus: { enabled: false, reason: 'disabled_by_env' }, reviewStatus: { enabled: false, reason: 'disabled_by_env' }, drafterStatus: { enabled: false, reason: 'disabled_by_env' } };
  // The real per-reviewer store (sha256 of the token in safety_reviewers): ana and cara active, bob revoked.
  const tokens = [RTOKEN, CTOKEN, REVOKED];
  const reviewers = new ReviewerStore({ getDb: () => db, tokenFn: () => tokens.shift() });
  await reviewers.add({ reviewerId: 'ana', actor: 'test' });
  await reviewers.add({ reviewerId: 'cara', actor: 'test' });
  await reviewers.add({ reviewerId: 'bob', actor: 'test' });
  await reviewers.deactivate('bob', { actor: 'test' });
  const opts = { getRuntime: () => runtime, getReviewerStore: () => reviewers, adminRead: requireSafetyAdminRead({ getToken: () => ADMIN }), adminWrite: requireSafetyAdmin({ getToken: () => ADMIN }), now: () => NOW };
  const app = express();
  app.use(express.json());
  app.use('/d', createPaymentsDisputesRouter(opts));
  app.use('/l', createPaymentsLossesRouter(opts));
  app.use('/p', createPaymentsRiskRouter({ getDb: () => db, getRuntime: () => runtime, adminRead: requireSafetyAdminRead({ getToken: () => ADMIN }), now: () => NOW }));
  app.use('/off', createPaymentsDisputesRouter({ ...opts, getRuntime: () => ({}) }));
  await new Promise(r => { server = app.listen(0, r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
afterAll(() => server?.close());
const call = (method, path, { admin = false, reviewer = false, body } = {}) => fetch(`${base}${path}`, {
  method,
  headers: { 'content-type': 'application/json', ...(admin ? { 'x-safety-admin-token': ADMIN } : {}), ...(reviewer ? { 'x-safety-reviewer-token': reviewer === true ? RTOKEN : reviewer } : {}) },
  body: body === undefined ? undefined : JSON.stringify(body)
}).then(async r => { const out = { status: r.status, body: await r.json() }; responses.push(JSON.stringify(out.body)); return out; });
const rowsOf = async (table) => (await db.getAll(table)).map(r => r.data);

describe('admin reads', () => {
  it('list and detail need the admin token; they carry facts, packet and postings but no identity value', async () => {
    expect((await call('GET', '/d/')).status).toBe(401);
    const list = await call('GET', '/d/?hours=24', { admin: true });
    expect(list.status).toBe(200);
    expect(list.body.data.disputes.map(d => d.disputeId).sort()).toEqual([D1, D2].sort());
    expect(list.body.data.disputes[0]).toMatchObject({ state: 'evidence_due', reasonCategory: 'fraud', deadline: 'ok', network: 'visa' });
    const one = await call('GET', `/d/${D1}`, { admin: true });
    expect(one.body.data.evidence).toMatchObject({ packet: { version: 1, source: 'manual' }, packetCheck: [], draft: { status: 'skipped', reason: 'drafter_off' } });
    expect(one.body.data.evidence.facts.length).toBeGreaterThan(0);
    expect(one.body.data.postings.opened).toMatchObject({ status: 'posted', amountUsd: 49.99 });
    for (const r of [list, one]) expect(JSON.stringify(r.body)).not.toMatch(LEAK);
    expect((await call('GET', '/d/not-an-id', { admin: true })).status).toBe(400);
    expect((await call('GET', `/d/PDS-${'p'.repeat(20)}`, { admin: true })).status).toBe(404);
    expect((await call('GET', '/d/?state=nope', { admin: true })).status).toBe(400);
    expect((await call('GET', '/d/?hours=721', { admin: true })).status).toBe(400);
  });
});

describe('packet and money actions need both tokens; the reviewer comes from the token only', () => {
  it('approve: 401 without admin, 401 reviewerRequired without reviewer, 400 for a body reviewer, 200 with both', async () => {
    expect((await call('POST', `/d/${D1}/packet/approve`, { reviewer: true, body: { packetVersion: 1 } })).status).toBe(401);
    const noReviewer = await call('POST', `/d/${D1}/packet/approve`, { admin: true, body: { packetVersion: 1 } });
    expect(noReviewer.status).toBe(401);
    expect(noReviewer.body.reviewerRequired).toBe(true);
    expect((await call('POST', `/d/${D1}/packet/approve`, { admin: true, reviewer: true, body: { packetVersion: 1, reviewerId: 'mallory' } })).status).toBe(400);
    const ok = await call('POST', `/d/${D1}/packet/approve`, { admin: true, reviewer: true, body: { packetVersion: 1 } });
    expect(ok.body).toEqual({ success: true, data: { packetVersion: 1, approvedBy: 'ana' } });
  });
  it('an edit with an invented fact is 422 with the check codes; submit and accept answer the new state', async () => {
    const bad = await call('POST', `/d/${D2}/packet/edit`, { admin: true, reviewer: true, body: { packetVersion: 1, sections: [{ heading: 'Delivery', claims: [{ text: 'Delivered with tracking.', cites: ['F12'] }] }] } });
    expect(bad.status).toBe(422);
    expect(bad.body).toMatchObject({ error: 'packet_check_failed', codes: ['unsupported_delivery_claim'] });
    // A7: submit takes { packetVersion } only; sections are an unknown key.
    expect((await call('POST', `/d/${D1}/submit`, { admin: true, reviewer: true, body: { packetVersion: 1, sections: [] } })).status).toBe(400);
    const sub = await call('POST', `/d/${D1}/submit`, { admin: true, reviewer: true, body: { packetVersion: 1 } });
    expect(sub.body.data).toMatchObject({ state: 'submitted' });
    const acc = await call('POST', `/d/${D2}/accept`, { admin: true, reviewer: true, body: { reasonCode: 'confirmed_fraud' } });
    expect(acc.body.data).toMatchObject({ state: 'accepted', postingStatus: 'posted' });
    expect((await call('POST', `/d/${D2}/accept`, { admin: true, reviewer: true, body: { reasonCode: 'confirmed_fraud' } })).status).toBe(409);
    expect((await call('POST', `/d/${D1}/packet/approve`, { admin: true, reviewer: true, body: { packetVersion: '1' } })).status).toBe(400);
  });
  it('write-off and refund: both tokens, strict body, analyst errors mapped', async () => {
    expect((await call('POST', '/l/write-off', { admin: true, body: { checkoutId: 'CHK-TEST-000003', amountUsd: 5, reasonCode: 'confirmed_fraud' } })).status).toBe(401);
    expect((await call('POST', '/l/write-off', { admin: true, reviewer: true, body: { checkoutId: 'CHK-TEST-000003', amountUsd: 5, reasonCode: 'confirmed_fraud', reviewerId: 'mallory' } })).status).toBe(400);
    const w = await call('POST', '/l/write-off', { admin: true, reviewer: true, body: { checkoutId: 'CHK-TEST-000003', amountUsd: 5, reasonCode: 'confirmed_fraud' } });
    expect(w.body.data).toMatchObject({ status: 'recorded', loss: { source: 'write_off', reviewerId: 'ana', amountUsd: 5 } });
    const over = await call('POST', '/l/refund', { admin: true, reviewer: true, body: { checkoutId: 'CHK-TEST-000003', amountUsd: 45, reasonCode: 'goodwill' } });
    expect(over.status).toBe(422);
    expect(over.body.error).toBe('over_checkout_amount');
    expect((await call('POST', '/l/refund', { admin: true, reviewer: true, body: { checkoutId: 'CHK-TEST-000001', amountUsd: 1, reasonCode: 'goodwill' } })).body.error).toBe('dispute_open');
    expect((await call('POST', '/l/refund', { admin: true, reviewer: true, body: { checkoutId: 'not a checkout', amountUsd: 1, reasonCode: 'goodwill' } })).status).toBe(400);
  });
});

describe('A20 reviewer identity', () => {
  const W4 = { checkoutId: 'CHK-TEST-000004', amountUsd: 2, reasonCode: 'unrecoverable' };
  it('a body field naming a reviewer is 400 and never used (no row, no audit entry)', async () => {
    const before = audits.length;
    for (const reviewerField of [{ reviewerId: 'mallory' }, { reviewer: { reviewerId: 'mallory' } }]) {
      const r = await call('POST', '/l/write-off', { admin: true, reviewer: true, body: { ...W4, ...reviewerField } });
      expect(r.status).toBe(400);
      expect(r.body.error).toBe('invalid_request');
    }
    expect(await db.getById('pay_losses', 'loss_id', lossIdFor('write_off', 'CHK-TEST-000004'))).toBeNull();
    expect(audits.length).toBe(before);
    const rows = [...await rowsOf('pay_losses'), ...await rowsOf('pay_disputes'), ...await rowsOf('pay_dispute_evidence')];
    expect(rows.length).toBeGreaterThan(0);
    expect(JSON.stringify(rows)).not.toContain('mallory');
    expect(JSON.stringify(audits)).not.toContain('mallory');
  });
  it('a revoked reviewer token is 401 and takes no action', async () => {
    const before = audits.length;
    const r = await call('POST', '/l/write-off', { admin: true, reviewer: REVOKED, body: W4 });
    expect(r.status).toBe(401);
    expect(r.body.reviewerRequired).toBe(true);
    const a = await call('POST', `/d/${D1}/accept`, { admin: true, reviewer: REVOKED, body: { reasonCode: 'confirmed_fraud' } });
    expect(a.status).toBe(401);
    expect(await db.getById('pay_losses', 'loss_id', lossIdFor('write_off', 'CHK-TEST-000004'))).toBeNull();
    expect((await db.getById('pay_disputes', 'dispute_id', D1)).data.state).toBe('submitted');
    expect(audits.length).toBe(before);
  });
  it('the acting reviewer (audit actor, stored reviewer) is the token holder', async () => {
    const approved = audits.filter(e => e.type === 'payments.dispute_packet_reviewed' && e.subject?.id === D1);
    expect(approved.map(e => e.actor)).toEqual(['ana']);
    const w = await call('POST', '/l/write-off', { admin: true, reviewer: CTOKEN, body: W4 });
    expect(w.status).toBe(200);
    expect(w.body.data.loss.reviewerId).toBe('cara');
    const entry = audits.find(e => e.type === 'payments.loss_written_off' && e.subject?.id === 'CHK-TEST-000004');
    expect(entry.actor).toBe('cara');
    expect(audits.find(e => e.type === 'payments.dispute_submitted').actor).toBe('ana');
    expect(audits.find(e => e.type === 'payments.dispute_accepted').actor).toBe('ana');
  });
});

describe('losses reads and the open overview', () => {
  it('losses list and summary are admin-only, include the ATO mirror without the seller id, and disclose simulated decisions', async () => {
    expect((await call('GET', '/l/summary')).status).toBe(401);
    expect((await call('GET', '/l/')).status).toBe(401);
    const s = await call('GET', '/l/summary?hours=720', { admin: true });
    expect(s.body.data.bySource.ato_funds_lost).toEqual({ count: 1, usd: 100 });
    expect(s.body.data.disclosures).toContain('issuer_decisions_simulated');
    expect(s.body.data.split).toHaveProperty('simulatedDecisionUsd');
    const l = await call('GET', '/l/?hours=720', { admin: true });
    expect(l.body.data.losses.find(x => x.source === 'ato_funds_lost')).toMatchObject({ subjectKind: 'seller' });
    expect(l.body.data.losses.every(x => !('subjectId' in x))).toBe(true);
    expect(JSON.stringify(l.body)).not.toMatch(LEAK);
    expect((await call('GET', '/l/?source=nope', { admin: true })).status).toBe(400);
  });
  it('open /overview gains disputes counts only (no ids, no amounts); disputes OFF answers 503', async () => {
    const o = await call('GET', '/p/overview?hours=24');
    const d = o.body.data.disputes;
    expect(d).toMatchObject({ total: 2, byState: { evidence_due: 0, submitted: 1, accepted: 1 }, byCategory: { fraud: 2 }, outcomes: { won: 0, lost: 0, accepted: 1 } });
    expect(d.losses.bySource).toMatchObject({ chargeback_accepted: 1, write_off: 2 });
    expect(JSON.stringify(d)).not.toMatch(/PDS-|PLS-|CHK-|SLR-|PSIM-|Usd|usd|49\.99/);
    expect(d.disclosures).toContain('issuer_decisions_simulated');
    expect((await call('GET', '/off/', { admin: true })).status).toBe(503);
    expect((await call('GET', '/off/', { admin: true })).body.error).toBe('disputes_unavailable');
  });
  it('/status carries the disputes and drafter components through their whitelists', async () => {
    const s = await call('GET', '/p/status');
    expect(s.body.data.disputes).toMatchObject({ enabled: true, opened: 2, submitted: 1, accepted: 1 });
    expect(s.body.data.drafter).toEqual({ enabled: false, reason: 'disabled_by_env' });
    expect(JSON.stringify(s.body)).not.toMatch(LEAK);
  });
  it('A15: no stored subjectId value appears in any route response of this file', async () => {
    const ids = (await rowsOf('pay_losses')).map(l => l.subjectId).filter(v => typeof v === 'string' && v);
    expect(ids).toEqual(['SLR-VICTIM']);
    expect(responses.length).toBeGreaterThan(20);
    for (const body of responses) for (const id of ids) expect(body).not.toContain(id);
  });
});

describe('open /overview disputes block degrades, never a 500', () => {
  it('migration 028 missing -> disputes null + disputesMigrationRequired; any other error -> null without the flag or the message', async () => {
    const throwing = (err) => ({ ...db, query: async (n, ...a) => { if (n === 'pay_disputes') throw err; return db.query(n, ...a); } });
    const missing = Object.assign(new Error('relation "pay_disputes" does not exist'), { code: '42P01' });
    for (const [err, flagged] of [[missing, true], [new Error('boom SLR-VICTIM'), false]]) {
      const app = express();
      const bad = throwing(err);
      app.use('/p', createPaymentsRiskRouter({ getDb: () => bad, getRuntime: () => runtime, now: () => NOW }));
      const srv = await new Promise(r => { const s = app.listen(0, () => r(s)); });
      const r = await fetch(`http://127.0.0.1:${srv.address().port}/p/overview?hours=24`).then(async x => ({ status: x.status, body: await x.json() }));
      srv.close();
      expect(r.status).toBe(200);
      expect(r.body.data.disputes).toBeNull();
      expect(r.body.data.scores).toBeTruthy();
      if (flagged) expect(r.body.data.disputesMigrationRequired).toBe(true);
      else expect(r.body.data).not.toHaveProperty('disputesMigrationRequired');
      expect(JSON.stringify(r.body)).not.toMatch(/boom|SLR-/);
    }
  });
});

describe('A3 / A17 single definitions', () => {
  it('disputes/api.js imports the query helpers from services/payments/api.js and never constructs a LossService', () => {
    const src = readFileSync(new URL('../disputes/api.js', import.meta.url), 'utf8');
    expect(src).toMatch(/from '\.\.\/api\.js'/);
    expect(src).not.toMatch(/function intParam|function enumParam|const sinceOf|const safeCode|MAX_HOURS\s*=|WINDOW_SCAN\s*=|class Bad/);
    expect(src).not.toMatch(/new LossService|new DisputeService/);
  });
  it('the losses routes act through the runtime component\'s one LossService instance', async () => {
    const spy = vi.spyOn(losses, 'refund');
    const r = await call('POST', '/l/refund', { admin: true, reviewer: true, body: { checkoutId: 'CHK-TEST-000004', amountUsd: 1, reasonCode: 'goodwill' } });
    expect(r.status).toBe(200);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0][0].reviewer.reviewerId).toBe('ana');
    spy.mockRestore();
  });
});

describe('fix round 1 (review I1): write-off and refund answer the masked lossView, never the raw loss row', () => {
  const LOSS_VIEW_KEYS = Object.keys(lossView({ lossId: 'PLS-x', source: 'write_off', basis: 'analyst', amountCents: 1, ts: '2026-12-20T12:00:00.000Z' })).sort();
  it('both routes: exactly the lossView keys; no stored posting key, riskEvent or ledger entry id outside journalEntryIds', async () => {
    expect(LOSS_VIEW_KEYS).toContain('journalEntryIds');
    expect(LOSS_VIEW_KEYS).not.toContain('posting');
    for (const [path, body] of [['/l/write-off', { checkoutId: 'CHK-TEST-000005', amountUsd: 2, reasonCode: 'unrecoverable' }], ['/l/refund', { checkoutId: 'CHK-TEST-000005', amountUsd: 1, reasonCode: 'goodwill' }]]) {
      const r = await call('POST', path, { admin: true, reviewer: true, body });
      expect(r.status).toBe(200);
      expect(Object.keys(r.body).sort()).toEqual(['data', 'success']);
      expect(Object.keys(r.body.data).sort()).toEqual(['loss', 'status']);
      expect(Object.keys(r.body.data.loss).sort()).toEqual(LOSS_VIEW_KEYS);
      const stored = await db.getById('pay_losses', 'loss_id', r.body.data.loss.lossId);
      const row = stored.data;
      expect(row.posting.postingKey).toMatch(/^PLG-[a-p]{20}$/);
      expect(row.posting.entryIds.length).toBeGreaterThan(0);
      expect(row.riskEvent).toBeTruthy();
      const text = JSON.stringify(r.body);
      expect(text).not.toContain(row.posting.postingKey);
      expect(text).not.toMatch(/"riskEvent"|"posting"|"sourceRef"|"recordedAt"|PLG-/);
      // Ledger entry ids are admin metadata shown only in loss.journalEntryIds (as the brief's lossView specifies).
      const { journalEntryIds, ...rest } = r.body.data.loss;
      expect(journalEntryIds).toEqual(row.journalEntryIds);
      const outside = JSON.stringify({ ...r.body, data: { ...r.body.data, loss: rest } });
      for (const id of row.posting.entryIds) expect(outside).not.toContain(id);
    }
  });
  it('no stored posting key (losses and dispute postings) appears in any response of this file', async () => {
    const keys = [
      ...(await rowsOf('pay_losses')).map(l => l.posting?.postingKey),
      ...(await rowsOf('pay_disputes')).flatMap(d => Object.values(d.postings || {}).map(p => p?.postingKey))
    ].filter(k => typeof k === 'string' && k);
    expect(keys.length).toBeGreaterThanOrEqual(5);
    expect(responses.length).toBeGreaterThan(20);
    for (const body of responses) for (const k of keys) expect(body).not.toContain(k);
  });
});

describe('reassembly (plan K4 U22)', () => {
  it('needs the admin token and a reviewer, takes the packet version only, and is refused for a dispute without an agent', async () => {
    const path = `/d/${D2}/evidence/reassemble`;
    expect((await call('POST', path, { reviewer: true, body: { packetVersion: 1 } })).status).toBe(401);
    expect((await call('POST', path, { admin: true, body: { packetVersion: 1 } })).status).toBe(401);
    expect((await call('POST', path, { admin: true, reviewer: true, body: { packetVersion: 1, facts: [] } })).status).toBe(400);
    const { service } = runtime.disputes;
    const id = disputeIdFor('PDR-TEST-000004');
    await service.intake(normalizeDisputeEvent(disputeEvent({ eventId: 'PDE-TEST-000004', disputeRef: 'PDR-TEST-000004', checkoutId: 'CHK-TEST-000004' }), { isKnownReason }).event);
    expect(await call('POST', `/d/${id}/evidence/reassemble`, { admin: true, reviewer: true, body: { packetVersion: 1 } })).toMatchObject({ status: 409, body: { error: 'not_an_agent_dispute' } });
  });
});
