// Plan K4 Task 3 through P3's real dispute service: when the agent facts are read, what an outage of the port does (ruling 19,
// U4), what the drafter may say, and that a claim whose evidence has changed is not sent (ruling 18).
import { describe, it, expect, vi, beforeEach } from 'vitest';
const { dbRef } = vi.hoisted(() => ({ dbRef: { current: null } }));
vi.mock('../../../shared/common/database-factory.js', () => ({ getDbOps: () => dbRef.current }));
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { normalizeDisputeEvent } from '../../../agents/core/payment-risk/dispute-event.js';
import { AGENT_FACT_KINDS } from '../../../agents/core/payment-risk/representment.js';
import { isKnownReason } from '../disputes/reasons.js';
import { EvidenceBuilder } from '../disputes/evidence.js';
import { RepresentmentDrafter, DRAFTER_DEFAULTS } from '../disputes/drafter.js';
import { disputeDetailView } from '../disputes/views.js';
import { createSimulatedIssuerDecider } from '../simulator/issuer-decision.js';
import { disputeIdFor, evidenceIdFor } from '../disputes/ids.js';
import { disputeEvent } from './helpers/dispute-events.js';
import { seedCheckout, buildDisputeService } from './helpers/dispute-world.js';

const ANA = { reviewerId: 'ana' };
const D = disputeIdFor('PDR-TEST-000001');
const REF = 'KRQ-ABCDEFGHIJKLMNOP';
const GOOD = { agent_signature: 'verified', mandate_signature: 'valid', mandate_scope: 'in_scope', agent_key: 'good', mandate_cap: 100, mandate_expiry: '2027-01-15', agent_requests: 1 };
const down = async () => { throw Object.assign(new Error('kya_unavailable'), { code: 'kya_unavailable' }); };
let db, clock, port, service;
const at = (iso) => { clock.t = Date.parse(iso); };
const dispute = () => db.tables.get('pay_disputes').get(D).data;
const evidence = () => db.tables.get('pay_dispute_evidence')?.get(evidenceIdFor(D))?.data ?? null;
const everything = () => JSON.stringify([...db.tables].filter(([, rows]) => rows.size).map(([t, rows]) => [t, [...rows]]));
const agentFacts = () => evidence().facts.slice(13);
const view = () => disputeDetailView(dispute(), evidence(), { nowMs: clock.t, escalateDays: 3 });
async function open({ ref = REF, drafter = null, event = {} } = {}) {
  await seedCheckout(db, ref ? { agentRequestRef: ref } : {});
  const builder = new EvidenceBuilder({ getDb: () => db, agentEvidence: (input) => port(input), clock: () => clock.t });
  ({ service } = buildDisputeService({ db, clock: () => clock.t, evidence: builder, decider: createSimulatedIssuerDecider(), drafter }));
  return service.intake(normalizeDisputeEvent(disputeEvent(event), { isKnownReason }).event);
}
beforeEach(() => {
  db = fakeQueryDb();
  dbRef.current = db;
  clock = { t: Date.parse('2026-12-20T12:00:00.000Z') };   // response window 12:00 - 12:20, so a quarter ends at 12:05
  port = vi.fn(async () => ({ ...GOOD }));
});

describe('assembly', () => {
  it('reads the agent facts of an agent purchase once, with what was charged, and marks the dispute', async () => {
    await open();
    expect(port.mock.calls).toEqual([[{ requestRef: REF, checkoutId: 'CHK-TEST-000001', purchase: { amountCents: 4999, currency: 'USD', counterparty: 'SLR-TESTONE' } }]]);
    expect(agentFacts().map(f => [f.id, f.kind, f.value, f.available])).toEqual(AGENT_FACT_KINDS.map((k, i) => [`F${14 + i}`, k, GOOD[k], true]));
    expect(dispute()).toMatchObject({ state: 'evidence_due', agentPurchase: true });
    expect(evidence().agentEvidence).toBe('read');
    expect(view().evidence).toMatchObject({ agentVerdict: 'supports', agentEvidence: 'read', packetCheck: [] });
  });
  it('a checkout without a reference never reaches the port and gets no new key', async () => {
    await open({ ref: null });
    await service.approvePacket({ disputeId: D, packetVersion: 1, reviewer: ANA });
    await service.submit({ disputeId: D, packetVersion: 1, reviewer: ANA });
    expect(port).not.toHaveBeenCalled();
    expect(evidence().facts).toHaveLength(13);
    for (const row of [dispute(), evidence(), view().evidence]) expect(JSON.stringify(Object.keys(row))).not.toMatch(/agent/i);
  });
  it('a port that has no answer (null), or no port at all, gives the 13 ordinary facts', async () => {
    port = vi.fn(async () => null);
    await open();
    expect(evidence().facts).toHaveLength(13);
    expect(evidence()).not.toHaveProperty('agentEvidence');
    expect(await new EvidenceBuilder({ getDb: () => db }).gather({ dispute: dispute() })).toHaveLength(13);
  });
  it('an outage early in the window is retried; no evidence row is frozen without the agent facts', async () => {
    port = vi.fn(down);
    await open();
    expect(evidence()).toBeNull();
    expect(dispute()).toMatchObject({ state: 'opened', assembleAttempts: 1, lastFailureCode: 'assemble:kya_unavailable', attention: null });
    port = vi.fn(async () => GOOD);
    at('2026-12-20T12:00:15.000Z');
    await service.sweep();
    expect(dispute().state).toBe('evidence_due');
    expect(agentFacts().every(f => f.available)).toBe(true);
  });
  const expectStatedUnavailable = () => {
    expect(dispute()).toMatchObject({ state: 'evidence_due', attention: null });
    expect(agentFacts().map(f => [f.kind, f.value, f.available])).toEqual(AGENT_FACT_KINDS.map(k => [k, null, false]));
    expect(evidence().agentEvidence).toBe('unavailable');
    expect(view().evidence).toMatchObject({ agentEvidence: 'unavailable', agentVerdict: 'incomplete' });
    expect(JSON.stringify(evidence().packet.sections)).not.toMatch(/agent|mandate/i);
  };
  it('U4: the last of the five attempts states the agent facts as unavailable, and the dispute can still be fought', async () => {
    port = vi.fn(down);
    await open();
    for (const s of [15, 30, 45]) { clock.t = Date.parse('2026-12-20T12:00:00.000Z') + s * 1000; await service.sweep(); }
    expect([port.mock.calls.length, evidence()]).toEqual([4, null]);
    at('2026-12-20T12:01:00.000Z');
    await service.sweep();
    expect(port).toHaveBeenCalledTimes(5);
    expectStatedUnavailable();
    await service.approvePacket({ disputeId: D, packetVersion: 1, reviewer: ANA });
    expect(await service.submit({ disputeId: D, packetVersion: 1, reviewer: ANA })).toMatchObject({ state: 'submitted' });
    at('2026-12-20T12:30:00.000Z');
    await service.sweep();
    expect(dispute().outcome.decidedBy).toBe('simulated_issuer');   // not deadline_missed
  });
  it('after a quarter of the window a second failure is enough', async () => {
    port = vi.fn(down);
    await open();
    at('2026-12-20T12:04:59.000Z');
    await service.sweep();
    expect(evidence()).toBeNull();
    at('2026-12-20T12:05:00.000Z');
    await service.sweep();
    expect(port).toHaveBeenCalledTimes(3);
    expectStatedUnavailable();
  });
  it('a dispute that arrives after a quarter of the window still gets one retry (a restart is not an outage)', async () => {
    port = vi.fn(down);
    at('2026-12-20T12:10:00.000Z');
    await open();
    expect(evidence()).toBeNull();
    port = vi.fn(async () => GOOD);
    await service.sweep();
    expect(evidence().agentEvidence).toBe('read');
  });
  it('only the port is given up on: ordinary evidence that cannot be read on the last attempt still fails the assembly', async () => {
    port = vi.fn(down);
    await open();
    service.evidence.losses.listByCheckout = async () => { throw Object.assign(new Error('x'), { code: 'ECONNRESET' }); };
    for (let i = 0; i < 4; i++) await service.sweep();
    expect(evidence()).toBeNull();
    expect(dispute()).toMatchObject({ state: 'opened', assembleAttempts: 5, attention: 'assemble_failed', lastFailureCode: 'assemble:ECONNRESET' });
  });
});

describe('the drafter', () => {
  const drafterWith = (claims, seen = {}) => new RepresentmentDrafter({
    createClient: () => ({ llm: { enabled: true, complete: async (system, user) => { Object.assign(seen, { system, user }); return { content: JSON.stringify({ sections: [{ heading: 'Evidence', claims }] }) }; } }, cap: { refused: 0, spentUsd: 0 } }),
    budget: { canSpend: async () => true, record: async () => {} }, limiter: { tryAcquire: () => true }, enabled: true, config: { ...DRAFTER_DEFAULTS, lateReconcileMs: 0 }, log: () => {}
  });
  const drafted = () => vi.waitFor(() => { if (!['passed', 'rejected'].includes(evidence()?.draft?.status)) throw new Error('waiting'); });
  it('sees no identifier; a supported draft is applied', async () => {
    const seen = {};
    await open({ drafter: drafterWith([{ text: 'The purchase was within the mandate.', cites: ['F16'] }], seen) });
    await drafted();
    expect(evidence()).toMatchObject({ draft: { status: 'passed', applied: true }, packet: { version: 2, source: 'draft' } });
    expect(seen.user).toContain('mandate_scope');
    expect(`${seen.system}\n${seen.user}`).not.toMatch(/K[A-Z]{2,3}-|\bk[a-z]{2}_|CHK-|BYR-|SLR-|PDS-|PSIM-/);
  });
  it.each([
    ['The mandate allows this purchase.', ['F12'], 'unsupported_mandate_claim'],
    ['The purchase was within the mandate: the account holder authorized it.', ['F16'], 'unsupported_authorization_claim']
  ])('a draft that claims more than the facts is rejected and the manual packet stands: %s', async (text, cites, code) => {
    await open({ drafter: drafterWith([{ text, cites }]) });
    await drafted();
    expect(evidence()).toMatchObject({ draft: { status: 'rejected', codes: [code] }, packet: { version: 1, source: 'manual' } });
  });
});

describe('submit', () => {
  const submit = (packetVersion = 1) => service.submit({ disputeId: D, packetVersion, reviewer: ANA });
  const approve = (packetVersion = 1) => service.approvePacket({ disputeId: D, packetVersion, reviewer: ANA });
  beforeEach(async () => { await open(); await approve(); });
  it('sends agent claims that still hold', async () => {
    expect(await submit()).toMatchObject({ state: 'submitted' });
    expect(port).toHaveBeenCalledTimes(2);
  });
  it.each([
    ['key now compromised', { agent_key: 'compromised' }, ['agent_key']],
    ['no longer readable', { mandate_signature: null, agent_requests: 2 }, ['agent_requests', 'mandate_signature']]
  ])('%s: 409 with the kinds, nothing written; the same facts uncited can be sent', async (_, change, codes) => {
    port = vi.fn(async () => ({ ...GOOD, ...change }));
    const before = everything();
    await expect(submit()).rejects.toMatchObject({ code: 'agent_evidence_changed', status: 409, codes });
    expect(everything()).toBe(before);
    await service.editPacket({ disputeId: D, packetVersion: 1, sections: [{ heading: 'Evidence', claims: [{ text: 'The purchase was within the mandate.', cites: ['F16'] }] }], reviewer: ANA });
    await approve(2);
    expect(await submit(2)).toMatchObject({ state: 'submitted' });
  });
  it('the reference no longer answers at all: every cited kind has changed', async () => {
    port = vi.fn(async () => null);
    await expect(submit()).rejects.toMatchObject({ code: 'agent_evidence_changed', codes: [...AGENT_FACT_KINDS].sort() });
  });
  it.each([['down', () => { port = vi.fn(down); }], ['not wired', () => { service.evidence.agentEvidence = null; }]])('port %s: 503, nothing written; a packet without agent claims does not need it', async (_, breakIt) => {
    breakIt();
    const before = everything();
    await expect(submit()).rejects.toMatchObject({ code: 'agent_evidence_unavailable', status: 503 });
    expect(everything()).toBe(before);
    await service.editPacket({ disputeId: D, packetVersion: 1, sections: [{ heading: 'Order', claims: [{ text: 'Order amount: $49.99.', cites: ['F12'] }] }], reviewer: ANA });
    await approve(2);
    expect(await submit(2)).toMatchObject({ state: 'submitted' });
  });
  it('the simulated issuer gives the same strength and decision with and without the agent facts cited', async () => {
    const plain = evidence().packet.sections.filter(s => s.heading !== 'Agent authorization');
    expect(plain).toHaveLength(evidence().packet.sections.length - 1);
    const decider = createSimulatedIssuerDecider();
    await submit();
    const withAgent = decider.decide({ dispute: dispute(), evidence: evidence() });
    const cited = plain.flatMap(s => s.claims.flatMap(c => c.cites));
    expect(dispute().submission.citedFactIds).toEqual(expect.arrayContaining(['F14', 'F20']));
    expect(decider.decide({ dispute: { ...dispute(), submission: { citedFactIds: cited } }, evidence: evidence() })).toEqual(withAgent);
    expect(withAgent.strength).toBe(dispute().submission.strength);
    expect(withAgent.strength).toBeGreaterThan(0);
  });
});
