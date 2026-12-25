// Plan P3 Task 7 (R3, ruling 5): facts come from stored rows only, carry no identifier, are deterministic and identity-free;
// assembly is idempotent and moves the dispute to evidence_due without any LLM.
import { describe, it, expect, vi, beforeEach } from 'vitest';
const { dbRef } = vi.hoisted(() => ({ dbRef: { current: null } }));
vi.mock('../../../shared/common/database-factory.js', () => ({ getDbOps: () => dbRef.current }));
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { findPanLike } from '../../../agents/core/payment-risk/pan-guard.js';
import { normalizeDisputeEvent } from '../../../agents/core/payment-risk/dispute-event.js';
import { checkPacket, manualPacket } from '../../../agents/core/payment-risk/representment.js';
import { REASON_CATEGORIES } from '../../../agents/core/payment-risk/disputes.js';
import { isKnownReason } from '../disputes/reasons.js';
import { EvidenceBuilder, buildFacts, EVIDENCE_VERSION } from '../disputes/evidence.js';
import { EVIDENCE_WEIGHTS_VERSION, EVIDENCE_PHRASES } from '../disputes/evidence-config.js';
import { disputeIdFor, evidenceIdFor } from '../disputes/ids.js';
import { disputeEvent } from './helpers/dispute-events.js';
import { seedCheckout, buildDisputeService, IDENTITY_RE } from './helpers/dispute-world.js';

let db;
const D = disputeIdFor('PDR-TEST-000001');
const prior = (n, over = {}) => seedCheckout(db, { checkoutId: `CHK-TEST-00010${n}`, eventId: `PCE-TEST-00010${n}`, ts: `2026-11-0${n}T10:00:00.000Z`, ...over });
beforeEach(async () => {
  db = fakeQueryDb();
  dbRef.current = db;
  await prior(1);                                                   // same device and address, approved, undisputed
  await prior(2);                                                   // same device and address, approved, later disputed
  await prior(3, { issuer: { decision: 'declined', responseCode: '05', threeDS: 'not_attempted', liabilityShift: false } });
  await prior(4, { deviceKey: 'dvk_' + 'z'.repeat(32), shippingHash: 'adr_' + 'y'.repeat(32) });
  await db.insert('pay_disputes', 'dispute_id', 'PDS-prior', { disputeId: 'PDS-prior', checkoutId: 'CHK-TEST-000102', state: 'lost' });
  await seedCheckout(db);
});

describe('facts', () => {
  it('are computed from stored rows only, in fixed order, with honest availability', async () => {
    const facts = await new EvidenceBuilder({ getDb: () => db }).gather({ dispute: { checkoutId: 'CHK-TEST-000001' } });
    const v = Object.fromEntries(facts.map(f => [f.kind, [f.value, f.available]]));
    expect(facts.map(f => f.id)).toEqual(Array.from({ length: 13 }, (_, i) => `F${i + 1}`));
    expect(v).toEqual({
      three_ds: ['challenge_passed', true], liability_shift: [false, true], cvv_result: ['match', true], avs_country: ['match', true],
      device_continuity: [2, true], shipping_continuity: [2, true], prior_undisputed: [2, true], account_age: [342, true],
      delivery: ['unavailable', false], item_class: ['low', true], refund_processed: [0, true], amount: [49.99, true], order_date: ['2026-12-10', true]
    });
  });
  it('carry no identifier, hash, BIN, last 4 or PAN-like value', async () => {
    const facts = await new EvidenceBuilder({ getDb: () => db }).gather({ dispute: { checkoutId: 'CHK-TEST-000001' } });
    const text = JSON.stringify(facts);
    expect(text).not.toMatch(IDENTITY_RE);
    expect(text).not.toMatch(/CHK-|PSIM-|PDS-/);
    expect(findPanLike(facts)).toBeNull();
  });
  it('buildFacts: no issuer result means no 3-D Secure, liability or CVV fact; digital goods are a delivery fact; a missing account age is unavailable', () => {
    const f = buildFacts({ checkout: { checkoutId: 'CHK-A', ts: '2026-12-10T00:00:00.000Z', issuer: null, resaleClass: 'digital', amount: 5, accountCreatedAt: null }, prior: [], disputedIds: new Set(), refundedCents: 250 });
    const v = Object.fromEntries(f.map(x => [x.kind, [x.value, x.available]]));
    expect(v.three_ds).toEqual([null, false]);
    expect(v.liability_shift).toEqual([null, false]);   // an unavailable fact carries no value it never observed
    expect(v.cvv_result).toEqual([null, false]);
    expect(v.avs_country).toEqual([null, false]);
    expect(v.delivery).toEqual(['digital_goods', true]);
    expect(v.account_age).toEqual([null, false]);
    expect(v.refund_processed).toEqual([2.5, true]);
  });
});

describe('committed value phrases (fix round 1, ruling I3)', () => {
  it.each(REASON_CATEGORIES)('%s: the manual packet from stored facts passes the check with the committed phrase table', async (category) => {
    const facts = await new EvidenceBuilder({ getDb: () => db }).gather({ dispute: { checkoutId: 'CHK-TEST-000001' } });
    expect(Object.keys(EVIDENCE_PHRASES).sort()).toEqual(['avs_country', 'cvv_result', 'delivery', 'liability_shift', 'three_ds']);
    expect(checkPacket(manualPacket(facts, category, { phrases: EVIDENCE_PHRASES }), facts, { phrases: EVIDENCE_PHRASES }).ok).toBe(true);
  });
});

describe('assembly', () => {
  it('writes one evidence row with the manual packet (passing the check) and is idempotent', async () => {
    const b = new EvidenceBuilder({ getDb: () => db, clock: () => Date.parse('2026-12-20T12:00:30.000Z') });
    const dispute = { disputeId: D, checkoutId: 'CHK-TEST-000001', reasonCategory: 'fraud', runId: 'PSIM-TEST', simulated: true };
    const ev = await b.assemble({ dispute });
    expect(ev).toMatchObject({ evidenceId: evidenceIdFor(D), disputeId: D, version: EVIDENCE_VERSION, weightsVersion: EVIDENCE_WEIGHTS_VERSION, category: 'fraud', packet: { version: 1, source: 'manual', approvedBy: null }, draft: { status: 'not_requested' }, reviews: [] });
    expect(checkPacket({ sections: ev.packet.sections }, ev.facts, { phrases: EVIDENCE_PHRASES }).ok).toBe(true);
    expect(ev.manualStrength).toBeGreaterThan(0.5);
    expect(await b.assemble({ dispute })).toEqual(ev);
    expect(db.tables.get('pay_dispute_evidence').size).toBe(1);
  });
  it('through the service: intake assembles deterministically with no LLM involved', async () => {
    const { service } = buildDisputeService({ db, clock: () => Date.parse('2026-12-20T12:00:30.000Z'), evidence: new EvidenceBuilder({ getDb: () => db }) });
    await service.intake(normalizeDisputeEvent(disputeEvent(), { isKnownReason }).event);
    expect((await service.get(D)).state).toBe('evidence_due');
    expect((await db.getById('pay_dispute_evidence', 'evidence_id', evidenceIdFor(D))).data.packet.source).toBe('manual');
  });
  it('a missing checkout fails the assembly (the service retries; nothing is invented)', async () => {
    await expect(new EvidenceBuilder({ getDb: () => db }).assemble({ dispute: { disputeId: 'PDS-x', checkoutId: 'CHK-NOPE-000001', reasonCategory: 'fraud' } })).rejects.toMatchObject({ code: 'checkout_missing' });
  });
});
