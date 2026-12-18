// Plan P3 Task 8 (R3, R5): the service records what the drafter produced (passed or rejected, with codes), applies a
// passing draft only while the manual packet is untouched, discards a stale or late attempt, and the prompt built from a
// real stored checkout carries no identity value.
import { describe, it, expect, vi, beforeEach } from 'vitest';
const { dbRef } = vi.hoisted(() => ({ dbRef: { current: null } }));
vi.mock('../../../shared/common/database-factory.js', () => ({ getDbOps: () => dbRef.current }));
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { normalizeDisputeEvent } from '../../../agents/core/payment-risk/dispute-event.js';
import { findPanLike } from '../../../agents/core/payment-risk/pan-guard.js';
import { isKnownReason } from '../disputes/reasons.js';
import { EvidenceBuilder } from '../disputes/evidence.js';
import { disputeIdFor, evidenceIdFor } from '../disputes/ids.js';
import { disputeEvent } from './helpers/dispute-events.js';
import { seedCheckout, buildDisputeService, IDENTITY_RE } from './helpers/dispute-world.js';

const D = disputeIdFor('PDR-TEST-000001');
const GOOD = { sections: [{ heading: 'Order', claims: [{ text: 'Order amount: $49.99.', cites: ['F12'] }] }] };
let db, service, jobs;
const evidence = () => db.tables.get('pay_dispute_evidence').get(evidenceIdFor(D)).data;
const settle = async (i, r) => { await jobs[i].cbs.onSettled(r); };
beforeEach(async () => {
  db = fakeQueryDb();
  dbRef.current = db;
  jobs = [];
  const drafter = { enqueue: (job, cbs) => { jobs.push({ job, cbs }); } };
  ({ service } = buildDisputeService({ db, clock: () => Date.parse('2026-12-20T12:00:30.000Z'), evidence: new EvidenceBuilder({ getDb: () => db }), drafter }));
  await seedCheckout(db);
  await service.intake(normalizeDisputeEvent(disputeEvent(), { isKnownReason }).event);
});

describe('draft application', () => {
  it('assembly queues exactly one draft whose prompt carries no identity value', () => {
    expect(jobs).toHaveLength(1);
    expect(evidence().draft.status).toBe('queued');
    const text = `${jobs[0].job.prompt.system}\n${jobs[0].job.prompt.user}`;
    expect(text).not.toMatch(IDENTITY_RE);
    expect(text).not.toMatch(/CHK-|PDS-|PSIM-/);
    expect(findPanLike(jobs[0].job)).toBeNull();
    expect(text).toMatch(/"F12"/);
  });
  it('a passing draft becomes packet v2 (source draft) once onStart marked the attempt pending', async () => {
    expect(await jobs[0].cbs.onStart('a1')).toBe(true);
    expect(evidence().draft).toMatchObject({ status: 'pending', attemptId: 'a1' });
    await settle(0, { status: 'passed', codes: [], output: GOOD, attemptId: 'a1', costUsd: 0.001 });
    expect(evidence().packet).toMatchObject({ version: 2, source: 'draft', approvedBy: null, sections: GOOD.sections });
    expect(evidence().draft).toMatchObject({ status: 'passed', applied: true, version: 'pay-representment-drafter-v1', costUsd: 0.001 });
    expect(service.status().draftsApplied).toBe(1);
  });
  it('a rejected draft is stored with its codes and output; the manual packet stays', async () => {
    await jobs[0].cbs.onStart('a1');
    const bad = { sections: [{ heading: 'Delivery', claims: [{ text: 'Delivered with tracking.', cites: ['F12'] }] }] };
    await settle(0, { status: 'rejected', reason: 'checks_failed', codes: ['unsupported_delivery_claim'], output: bad, attemptId: 'a1' });
    expect(evidence().packet).toMatchObject({ version: 1, source: 'manual' });
    expect(evidence().draft).toMatchObject({ status: 'rejected', codes: ['unsupported_delivery_claim'], output: bad, applied: false });
  });
  it('R5: after a timeout the late result of the same attempt is discarded; a forged attempt id too', async () => {
    await jobs[0].cbs.onStart('a1');
    await settle(0, { status: 'timeout', reason: 'timeout', attemptId: 'a1' });
    expect(evidence().draft.status).toBe('timeout');
    await settle(0, { status: 'passed', codes: [], output: GOOD, attemptId: 'a1' });
    await settle(0, { status: 'passed', codes: [], output: GOOD, attemptId: 'zz' });
    expect(evidence().packet.version).toBe(1);
    expect(service.status().draftsLateDiscarded).toBe(2);
  });
  it('an analyst who already approved the manual packet keeps it; the passing draft is stored, not applied', async () => {
    await jobs[0].cbs.onStart('a1');
    const ev = evidence();
    await db.update('pay_dispute_evidence', 'evidence_id', ev.evidenceId, { ...ev, packet: { ...ev.packet, approvedBy: 'ana', approvedAt: '2026-12-20T12:00:40.000Z' } });
    await settle(0, { status: 'passed', codes: [], output: GOOD, attemptId: 'a1' });
    expect(evidence().packet).toMatchObject({ version: 1, approvedBy: 'ana' });
    expect(evidence().draft).toMatchObject({ status: 'passed', applied: false, notAppliedReason: 'analyst_already_acted' });
  });
  it('a skip before the call is recorded with its reason; onStart refuses once the packet moved on', async () => {
    await settle(0, { status: 'skipped', reason: 'budget_exhausted' });
    expect(evidence().draft).toMatchObject({ status: 'skipped', reason: 'budget_exhausted' });
    expect(await jobs[0].cbs.onStart('late')).toBe(false);
  });
  it('without a drafter the draft is skipped drafter_off and the manual packet stands', async () => {
    const db2 = fakeQueryDb();
    dbRef.current = db2;
    const { service: s2 } = buildDisputeService({ db: db2, clock: () => Date.parse('2026-12-20T12:00:30.000Z'), evidence: new EvidenceBuilder({ getDb: () => db2 }) });
    await seedCheckout(db2);
    await s2.intake(normalizeDisputeEvent(disputeEvent(), { isKnownReason }).event);
    expect(db2.tables.get('pay_dispute_evidence').get(evidenceIdFor(D)).data.draft).toMatchObject({ status: 'skipped', reason: 'drafter_off' });
  });
});

describe('draft application: Task 8 additions', () => {
  it('a passing result whose output fails the service recheck is stored, not applied', async () => {
    await jobs[0].cbs.onStart('a1');
    const forged = { sections: [{ heading: 'Order', claims: [{ text: 'Order amount: $12.00.', cites: ['F12'] }] }] };
    expect(await service.applyDraftResult(D, { status: 'passed', codes: [], output: forged, attemptId: 'a1' })).toBe('stored');
    expect(evidence().packet).toMatchObject({ version: 1, source: 'manual' });
    expect(evidence().draft).toMatchObject({ status: 'passed', applied: false, notAppliedReason: 'checks_failed_after_sanitize' });
  });
  it('a failure to queue the draft never fails the dispute follow-ups', async () => {
    const db3 = fakeQueryDb();
    dbRef.current = db3;
    const { service: s3 } = buildDisputeService({ db: db3, clock: () => Date.parse('2026-12-20T12:00:30.000Z'), evidence: new EvidenceBuilder({ getDb: () => db3 }), drafter: { enqueue: () => { throw new Error('boom'); } } });
    await seedCheckout(db3);
    expect((await s3.intake(normalizeDisputeEvent(disputeEvent(), { isKnownReason }).event)).status).toBe('opened');
    expect(db3.tables.get('pay_disputes').get(D).data).toMatchObject({ state: 'evidence_due', followUpsDone: true });
    expect(s3.status().lastFailureCode).toMatch(/^draft_queue:/);
  });
});

describe('draft application: fix round 1 (review I-1)', () => {
  it('R5: while attempt a1 is pending, a result carrying another attempt id is refused and changes nothing', async () => {
    expect(await jobs[0].cbs.onStart('a1')).toBe(true);
    const before = structuredClone(evidence());
    expect(before.draft).toMatchObject({ status: 'pending', attemptId: 'a1' });
    expect(await service.applyDraftResult(D, { status: 'passed', codes: [], output: GOOD, attemptId: 'a0' })).toBe('stale');
    expect(evidence()).toEqual(before);
    expect(evidence().packet).toMatchObject({ version: 1, source: 'manual' });
    expect(evidence().draft).toMatchObject({ status: 'pending', attemptId: 'a1' });
    expect(service.status()).toMatchObject({ draftsLateDiscarded: 1, draftsApplied: 0, draftsStored: 0 });
  });
});
