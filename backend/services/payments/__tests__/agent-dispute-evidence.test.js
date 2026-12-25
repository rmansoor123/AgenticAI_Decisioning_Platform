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
import { sanitizeAuditEvent } from '../../../agents/core/safety/governance/audit-log.js';
import { seedCheckout, buildDisputeService } from './helpers/dispute-world.js';

const ANA = { reviewerId: 'ana' };
const D = disputeIdFor('PDR-TEST-000001');
const REF = 'KRQ-ABCDEFGHIJKLMNOP';
const GOOD = { agent_signature: 'verified', mandate_signature: 'valid', mandate_scope: 'in_scope', agent_key: 'good', mandate_cap: 100, mandate_expiry: '2027-01-15', agent_requests: 1, charged_account: 'same' };
const down = async () => { throw Object.assign(new Error('kya_unavailable'), { code: 'kya_unavailable' }); };
let db, clock, port, service, audit;
const at = (iso) => { clock.t = Date.parse(iso); };
const dispute = () => db.tables.get('pay_disputes').get(D).data;
const evidence = () => db.tables.get('pay_dispute_evidence')?.get(evidenceIdFor(D))?.data ?? null;
const everything = () => JSON.stringify([...db.tables].filter(([, rows]) => rows.size).map(([t, rows]) => [t, [...rows]]));
const agentFacts = () => evidence().facts.slice(13);
const view = () => disputeDetailView(dispute(), evidence(), { nowMs: clock.t, escalateDays: 3 });
async function open({ ref = REF, drafter = null, event = {}, wired = true } = {}) {
  await seedCheckout(db, ref ? { agentRequestRef: ref } : {});
  const builder = new EvidenceBuilder({ getDb: () => db, agentEvidence: wired ? (input) => port(input) : null, agentEvidenceTimeoutMs: 20, clock: () => clock.t });
  ({ service } = buildDisputeService({ db, clock: () => clock.t, evidence: builder, decider: createSimulatedIssuerDecider(), drafter, audit }));
  return service.intake(normalizeDisputeEvent(disputeEvent(event), { isKnownReason }).event);
}
beforeEach(() => {
  db = fakeQueryDb();
  dbRef.current = db;
  audit = { record: vi.fn(async () => {}) };
  clock = { t: Date.parse('2026-12-20T12:00:00.000Z') };   // response window 12:00 - 12:20, so a quarter ends at 12:05
  port = vi.fn(async () => ({ ...GOOD }));
});

describe('assembly', () => {
  it('reads the agent facts of an agent purchase once, with what was charged, and marks the dispute', async () => {
    await open();
    expect(port.mock.calls).toEqual([[{ requestRef: REF, checkoutId: 'CHK-TEST-000001', purchase: { amountCents: 4999, currency: 'USD', counterparty: 'SLR-TESTONE', accountId: 'BYR-ABCDEFGHIJ' } }]]);
    expect(agentFacts().map(f => [f.id, f.kind, f.value, f.available])).toEqual(AGENT_FACT_KINDS.map((k, i) => [`F${14 + i}`, k, GOOD[k], true]));
    expect(dispute()).toMatchObject({ state: 'evidence_due', agentPurchase: true });
    expect(evidence().agentEvidence).toBe('read');
    expect(view().evidence).toMatchObject({ agentVerdict: 'supports', agentVerdictAsOf: '2026-12-20T12:00:00.000Z', agentEvidence: 'read', packetCheck: [] });
    expect(view().evidence.facts[15]).toMatchObject({ kind: 'mandate_scope', sentences: ['The purchase was within the mandate.', "Inside the mandate's limits."] });
    expect(JSON.stringify([evidence(), view().evidence])).not.toContain('BYR-');   // the charged account goes to the port only
  });
  it('a checkout without a reference never reaches the port and gets no new key', async () => {
    await open({ ref: null });
    await service.approvePacket({ disputeId: D, packetVersion: 1, reviewer: ANA });
    await service.submit({ disputeId: D, packetVersion: 1, reviewer: ANA });
    expect(port).not.toHaveBeenCalled();
    expect(evidence().facts).toHaveLength(13);
    for (const row of [dispute(), evidence(), view().evidence]) expect(JSON.stringify(Object.keys(row))).not.toMatch(/agent/i);
  });
  it.each([['null', null], ['undefined', undefined], ['a string', 'verified'], ['a list', [GOOD]], ['no known key', { ok: true }], ['an empty object', {}]])('an answer that is %s is a failure: tried again, then stated as unavailable, never left out', async (_, answer) => {
    port = vi.fn(async () => answer);
    await open();
    expect([evidence(), dispute().lastFailureCode]).toEqual([null, 'assemble:agent_evidence_invalid']);
    for (let i = 1; i < 5; i++) { clock.t += 15000; await service.sweep(); }
    expect(port).toHaveBeenCalledTimes(5);
    expectStatedUnavailable();
  });
  it('an answer in which nothing is known is not `read`: tried again, then stated as unavailable', async () => {
    port = vi.fn(async () => ({ ...Object.fromEntries(AGENT_FACT_KINDS.map(k => [k, null])), charged_account: 'not_compared' }));
    await open();
    expect([evidence(), dispute().lastFailureCode]).toEqual([null, 'assemble:agent_evidence_empty']);
    for (let i = 1; i < 5; i++) { clock.t += 15000; await service.sweep(); }
    expectStatedUnavailable();
  });
  it('a port that is not wired states the facts as unavailable at once, and the agent rules apply', async () => {
    await open({ wired: false });
    expectStatedUnavailable();
    await expect(service.editPacket({ disputeId: D, packetVersion: 1, sections: [{ heading: 'Order', claims: [{ text: 'The account holder knew. Order amount: $49.99.', cites: ['F12'] }] }], reviewer: ANA })).rejects.toMatchObject({ code: 'packet_check_failed', codes: ['not_approved_sentence'] });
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
  it.each([['an account id', 'BYR-ABCDEFGHIJ'], ['our own code for a wait', 'agent_evidence_paused'], ['nothing', undefined]])('a port error whose code is %s is recorded as agent_evidence_failed and counts as an attempt', async (_, code) => {
    port = vi.fn(async () => { throw Object.assign(new Error('x'), { code }); });
    await open();
    expect(dispute()).toMatchObject({ assembleAttempts: 1, lastFailureCode: 'assemble:agent_evidence_failed' });
    port = vi.fn(async () => GOOD);
    clock.t += 15000;
    await service.sweep();
    port = vi.fn(async () => { throw Object.assign(new Error('x'), { code }); });
    const logged = []; service.log = (m) => logged.push(m);
    await expect(service.reassemble({ disputeId: D, packetVersion: 1, reviewer: ANA })).rejects.toMatchObject({ code: 'agent_evidence_unavailable' });
    await service.approvePacket({ disputeId: D, packetVersion: 1, reviewer: ANA });
    await expect(service.submit({ disputeId: D, packetVersion: 1, reviewer: ANA })).rejects.toMatchObject({ code: 'agent_evidence_unavailable' });
    expect(logged).toEqual(['[payments] reassembly failed: agent_evidence_failed', '[payments] agent evidence check failed: agent_evidence_failed']);
  });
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
  it('a draft in another case is stored in the approved form', async () => {
    await open({ drafter: drafterWith([{ text: 'THE PURCHASE WAS WITHIN THE MANDATE.', cites: ['F16'] }]) });
    await drafted();
    for (const p of [evidence().packet, evidence().draft.output]) expect(p.sections).toEqual([{ heading: 'Evidence', claims: [{ text: 'The purchase was within the mandate.', cites: ['F16'] }] }]);
  });
  it('a passed draft that comes too late to be applied is stored in the approved form too', async () => {
    let answer;
    const late = drafterWith([]);
    late.createClient = () => ({ llm: { enabled: true, complete: () => new Promise(r => { answer = () => r({ content: JSON.stringify({ sections: [{ heading: 'EVIDENCE', claims: [{ text: 'the purchase was WITHIN the mandate.', cites: ['F16'] }] }] }) }); }) }, cap: { refused: 0, spentUsd: 0 } });
    await open({ drafter: late });
    await vi.waitFor(() => { if (!answer) throw new Error('waiting'); });
    port = vi.fn(async () => ({ ...GOOD, agent_key: 'compromised' }));   // the draft no longer passes against these facts
    await service.reassemble({ disputeId: D, packetVersion: 1, reviewer: ANA });
    answer();
    await drafted();
    expect(evidence().draft).toMatchObject({ status: 'passed', applied: false, output: { sections: [{ heading: 'Evidence', claims: [{ text: 'The purchase was within the mandate.', cites: ['F16'] }] }] } });
  });
  it('a draft that omits an adverse fact is rejected and the manual packet states it', async () => {
    port = vi.fn(async () => ({ ...GOOD, charged_account: 'different' }));
    await open({ drafter: drafterWith([{ text: 'The purchase was within the mandate.', cites: ['F16'] }]) });
    await drafted();
    expect(evidence()).toMatchObject({ draft: { status: 'rejected', codes: ['adverse_fact_omitted'] }, packet: { version: 1, source: 'manual' } });
    expect(JSON.stringify(evidence().packet.sections)).toContain('is not the account the mandate belongs to');
  });
  it('sees no identifier; a supported draft is applied', async () => {
    const seen = {};
    await open({ drafter: drafterWith([{ text: 'The purchase was within the mandate.', cites: ['F16'] }], seen) });
    await drafted();
    expect(evidence()).toMatchObject({ draft: { status: 'passed', applied: true }, packet: { version: 2, source: 'draft' } });
    expect(seen.user).toContain('mandate_scope');
    expect(`${seen.system}\n${seen.user}`).not.toMatch(/K[A-Z]{2,3}-|\bk[a-z]{2}_|CHK-|BYR-|SLR-|PDS-|PSIM-/);
  });
  it.each([
    ['The mandate allows this purchase.', ['F16'], 'not_approved_sentence'],
    ['The purchase was within the mandate: the account holder knew about it.', ['F16'], 'not_approved_sentence']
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
    ['no longer readable, and more requests', { mandate_signature: null, agent_requests: 2 }, ['mandate_signature']],
    ['cited value differs without being worse', { mandate_cap: 200 }, ['mandate_cap']]
  ])('%s: 409 with the kinds, only an adverse fact is written; after a reassembly the present facts are sent', async (_, change, codes) => {
    port = vi.fn(async () => ({ ...GOOD, ...change }));
    const before = everything();
    await expect(submit()).rejects.toMatchObject({ code: 'agent_evidence_changed', status: 409, codes });
    if (change.agent_key) expect(evidence().adverseSeen).toEqual([{ kind: 'agent_key', value: 'compromised', available: true, at: '2026-12-20T12:00:00.000Z' }]);
    else expect(everything()).toBe(before);
    const old = structuredClone(evidence());
    clock.t += 60000;
    expect(await service.reassemble({ disputeId: D, packetVersion: 1, reviewer: ANA })).toEqual({ packetVersion: 2 });
    for (const [k, v] of Object.entries(change)) expect(evidence().facts.find(f => f.kind === k)).toMatchObject({ value: v, available: v !== null });
    expect(evidence()).toMatchObject({ evidenceId: old.evidenceId, createdAt: old.createdAt, packet: { version: 2, source: 'manual', approvedBy: null }, reviews: [{ action: 'approve' }, { action: 'reassemble', reviewerId: 'ana', packetVersion: 2 }] });
    const changed = Object.entries(change).map(([kind, to]) => ({ kind, from: GOOD[kind], to }));
    expect(evidence().reviews[1].changed).toEqual(changed);
    expect(view().evidence.reviews[1].changed).toEqual(changed);
    expect(view().evidence.reviews[0]).not.toHaveProperty('changed');
    expect(sanitizeAuditEvent(audit.record.mock.calls.at(-1)[0]).summary).toEqual({ action: 'reassemble', packetVersion: 2, source: 'manual', changed: changed.map(c => `${c.kind}: ${c.from} -> ${c.to ?? 'unknown'}`) });   // as the audit log stores it
    expect(view().evidence.agentVerdictAsOf).toBe('2026-12-20T12:01:00.000Z');
    await expect(submit(2)).rejects.toMatchObject({ code: 'packet_not_approved' });
    await approve(2);
    expect(await submit(2)).toMatchObject({ state: 'submitted' });
  });
  it('U22: a key that turned out to be stolen stops the packet although no claim cites the key', async () => {
    await service.editPacket({ disputeId: D, packetVersion: 1, sections: [{ heading: 'Agent authorization', claims: [{ text: 'The purchase was within the mandate.', cites: ['F16'] }] }], reviewer: ANA });
    await approve(2);
    port = vi.fn(async () => ({ ...GOOD, agent_key: 'compromised' }));
    const before = structuredClone(evidence());
    await expect(submit(2)).rejects.toMatchObject({ code: 'agent_evidence_changed', status: 409, codes: ['agent_key'] });
    expect({ ...evidence(), adverseSeen: undefined }).toEqual({ ...before, adverseSeen: undefined });
    expect(dispute().state).toBe('evidence_due');
  });
  it('U22: more logged requests alone do not stop a packet that states their number', async () => {
    port = vi.fn(async () => ({ ...GOOD, agent_requests: 7 }));
    expect(await submit()).toMatchObject({ state: 'submitted' });
  });
  it('reassembly: only an agent dispute, the exact version, before submission, and never without an answer', async () => {
    const again = (over = {}) => service.reassemble({ disputeId: D, packetVersion: 1, reviewer: ANA, ...over });
    await expect(again({ reviewer: null })).rejects.toMatchObject({ code: 'reviewer_required', status: 401 });
    await expect(again({ packetVersion: 2 })).rejects.toMatchObject({ code: 'packet_version_mismatch' });
    const before = everything();
    for (const p of [down, async () => null, async () => Object.fromEntries(AGENT_FACT_KINDS.map(k => [k, null])), () => new Promise(() => {})]) { port = vi.fn(p); await expect(again()).rejects.toMatchObject({ code: 'agent_evidence_unavailable', status: 503 }); clock.t += 15000; }
    expect(everything()).toBe(before);
    port = vi.fn(async () => GOOD);
    await submit();
    await expect(again()).rejects.toMatchObject({ code: 'invalid_state' });
  });
  it('reassembly is refused for a dispute whose checkout names no agent request', async () => {
    delete db.tables.get('pay_checkouts').get('CHK-TEST-000001').data.agentRequestRef;
    await expect(service.reassemble({ disputeId: D, packetVersion: 1, reviewer: ANA })).rejects.toMatchObject({ code: 'not_an_agent_dispute', status: 409 });
  });
  const ADVERSE = [['agent_signature', 'not_verified'], ['mandate_signature', 'invalid'], ['mandate_scope', 'out_of_scope'], ['agent_key', 'suspected'], ['agent_key', 'compromised'], ['charged_account', 'different']];
  const reassemble = (packetVersion) => service.reassemble({ disputeId: D, packetVersion, reviewer: ANA });
  const fact = (kind) => evidence().facts.find(f => f.kind === kind);
  const states = (kind) => evidence().packet.sections.some(s => s.claims.some(c => c.cites.includes(fact(kind).id)));
  it.each(ADVERSE)('U27: %s = %s, stored, survives an incomplete answer, and goes out with the packet; a good value replaces it', async (kind, value) => {
    port = vi.fn(async () => ({ ...GOOD, [kind]: value }));
    await reassemble(1);
    port = vi.fn(async () => ({ ...GOOD, [kind]: null }));
    clock.t += 60000;
    await reassemble(2);
    expect(fact(kind)).toMatchObject({ value, available: true, notConfirmedSince: '2026-12-20T12:01:00.000Z' });
    expect(view().evidence.facts.find(f => f.kind === kind)).toMatchObject({ value, notConfirmedSince: '2026-12-20T12:01:00.000Z' });
    expect(states(kind)).toBe(true);
    expect(evidence().reviews.at(-1).changed).toEqual([]);
    clock.t += 60000;
    await reassemble(3);
    expect(fact(kind).notConfirmedSince).toBe('2026-12-20T12:01:00.000Z');   // the first time
    port = vi.fn(async () => GOOD);
    await reassemble(4);
    expect(fact(kind)).toMatchObject({ value: GOOD[kind], available: true });
    expect(fact(kind)).not.toHaveProperty('notConfirmedSince');
    port = vi.fn(async () => ({ ...GOOD, [kind]: value }));
    await reassemble(5);
    await approve(6);
    port = vi.fn(async () => ({ ...GOOD, [kind]: null }));
    expect(await submit(6)).toMatchObject({ state: 'submitted' });   // it states the adverse fact: no reason to refuse
    expect(dispute().submission.citedFactIds).toContain(fact(kind).id);
  });
  it.each(ADVERSE)('U27: %s = %s, first seen at a submit, holds the packet whatever the port does next, and is in the reassembled one', async (kind, value) => {
    await service.editPacket({ disputeId: D, packetVersion: 1, sections: [{ heading: 'Order', claims: [{ text: 'Order amount: $49.99.', cites: ['F12'] }] }], reviewer: ANA });
    await approve(2);
    port = vi.fn(async () => ({ ...GOOD, [kind]: value }));
    const changed = { code: 'agent_evidence_changed', status: 409, codes: [kind] };
    await expect(submit(2)).rejects.toMatchObject(changed);
    expect(view().evidence.adverseSeen).toEqual([{ kind, value, at: '2026-12-20T12:00:00.000Z' }]);
    for (const next of [down, () => new Promise(() => {}), async () => ({ ...GOOD, [kind]: null })]) {
      port = vi.fn(next);
      await expect(submit(2)).rejects.toMatchObject(changed);
    }
    await expect(service.editPacket({ disputeId: D, packetVersion: 2, sections: evidence().packet.sections, reviewer: ANA })).rejects.toMatchObject(changed);
    evidence().packet.approvedBy = null;
    await expect(approve(2)).rejects.toMatchObject(changed);
    port = vi.fn(down);
    await expect(reassemble(2)).rejects.toMatchObject({ code: 'agent_evidence_unavailable' });
    port = vi.fn(async () => ({ ...GOOD, [kind]: null }));
    await reassemble(2);
    expect(fact(kind)).toMatchObject({ value, available: true, notConfirmedSince: expect.any(String) });
    expect(states(kind)).toBe(true);
    expect(evidence().reviews.at(-1).changed).toEqual([{ kind, from: GOOD[kind], to: value }]);
    expect(evidence()).not.toHaveProperty('adverseSeen');
    await approve(3);
    expect(await submit(3)).toMatchObject({ state: 'submitted' });
  });
  const ORDER = [{ heading: 'Order', claims: [{ text: 'Order amount: $49.99.', cites: ['F12'] }] }];
  /** Writes of the evidence row fail, after they landed when `landed`; -> the repair. */
  const breakWrites = (landed = false) => { const { update } = db; db.update = async (t, ...a) => { if (t !== 'pay_dispute_evidence') return update(t, ...a); if (landed) await update(t, ...a); throw Object.assign(new Error('x'), { code: 'ECONNRESET' }); }; return () => { db.update = update; }; };
  it.each(ADVERSE.flatMap(([kind, value]) => [false, true].map(landed => [kind, value, landed])))('U27: %s = %s, seen at a submit whose write fails (landed: %s), holds the packet until a full answer', async (kind, value, landed) => {
    await service.editPacket({ disputeId: D, packetVersion: 1, sections: ORDER, reviewer: ANA });
    await approve(2);
    const changed = { code: 'agent_evidence_changed', status: 409, codes: [kind] };
    port = vi.fn(async () => ({ ...GOOD, [kind]: value }));
    const repair = breakWrites(landed);
    await expect(submit(2)).rejects.toMatchObject(changed);
    port = vi.fn(down);
    await expect(submit(2)).rejects.toMatchObject(changed);   // the database is still down
    repair();
    for (const next of [down, () => new Promise(() => {}), async () => ({ ...GOOD, [kind]: null })]) { port = vi.fn(next); await expect(submit(2)).rejects.toMatchObject(changed); }
    await expect(service.editPacket({ disputeId: D, packetVersion: 2, sections: ORDER, reviewer: ANA })).rejects.toMatchObject(changed);
    port = vi.fn(async () => ({ ...GOOD, [kind]: null }));
    const again = breakWrites(); await expect(reassemble(2)).rejects.toThrow(); again();   // nor does a reassembly that is not stored lose it
    await reassemble(2);
    expect(fact(kind)).toMatchObject({ value, available: true, notConfirmedSince: expect.any(String) });
    expect(evidence()).not.toHaveProperty('adverseSeen');
    await approve(3);
    expect(await submit(3)).toMatchObject({ state: 'submitted' });
    expect(service.adverseUnstored.size).toBe(0);
  });
  it('U27: a good value in the full answer clears a fact that could not be stored', async () => {
    port = vi.fn(async () => ({ ...GOOD, agent_key: 'compromised' }));
    const repair = breakWrites(); await expect(submit()).rejects.toMatchObject({ code: 'agent_evidence_changed' }); repair();
    port = vi.fn(async () => GOOD); await reassemble(1);
    expect(fact('agent_key')).toMatchObject({ value: 'good' }); await approve(2); expect(await submit(2)).toMatchObject({ state: 'submitted' });
  });
  it('a checkout that cannot be read while the agent facts are asked for: 503, nothing sent or written, also for a packet without agent claims', async () => {
    await service.editPacket({ disputeId: D, packetVersion: 1, sections: ORDER, reviewer: ANA }); await approve(2);
    const { get } = service.evidence.checkouts; const before = everything();
    service.evidence.checkouts.get = async () => { throw Object.assign(new Error('SECRET'), { code: 'ECONNRESET' }); };
    await expect(submit(2)).rejects.toMatchObject({ name: 'DisputeError', code: 'checkout_unavailable', status: 503 });
    expect(everything()).toBe(before);
    service.evidence.checkouts.get = get; port = vi.fn(async () => { throw Object.assign(new Error('x'), { code: 'checkout_unavailable' }); });   // the port cannot say this
    expect(await submit(2)).toMatchObject({ state: 'submitted' });
  });
  it('U27: an adverse fact seen at a submit is gone when the port then gives a good value', async () => {
    port = vi.fn(async () => ({ ...GOOD, agent_key: 'suspected' }));
    await expect(submit()).rejects.toMatchObject({ code: 'agent_evidence_changed' });
    port = vi.fn(async () => GOOD);
    await reassemble(1);
    expect(fact('agent_key')).toEqual({ id: 'F17', kind: 'agent_key', field: 'agentKey.standing', value: 'good', available: true });
    await approve(2);
    expect(await submit(2)).toMatchObject({ state: 'submitted' });
  });
  it('without its checkout row, an agent dispute (by its flag) without agent facts is not edited, approved or sent', async () => {
    const ev = evidence();
    ev.facts = ev.facts.slice(0, 13); ev.packet.sections = [{ heading: 'Order', claims: [{ text: 'Order amount: $49.99.', cites: ['F12'] }] }];
    db.tables.get('pay_checkouts').delete('CHK-TEST-000001');
    const missing = { code: 'agent_evidence_missing', status: 409 };
    await expect(submit()).rejects.toMatchObject(missing);
    await expect(service.editPacket({ disputeId: D, packetVersion: 1, sections: ev.packet.sections, reviewer: ANA })).rejects.toMatchObject(missing);
    evidence().packet.approvedBy = null;
    await expect(approve()).rejects.toMatchObject(missing);
    await expect(reassemble(1)).rejects.toMatchObject({ code: 'agent_evidence_unavailable', status: 503 });
  });
  it('a checkout that cannot be read: 503 with a fixed code, nothing written', async () => {
    const ev = evidence();
    ev.facts = ev.facts.slice(0, 13); ev.packet.sections = [{ heading: 'Order', claims: [{ text: 'Order amount: $49.99.', cites: ['F12'] }] }];
    service.checkouts.get = async () => { throw Object.assign(new Error('x'), { code: 'ECONNRESET' }); };
    const unread = { name: 'DisputeError', code: 'checkout_unavailable', status: 503 };
    const act = { submit: () => submit(), edit: () => service.editPacket({ disputeId: D, packetVersion: 1, sections: ev.packet.sections, reviewer: ANA }), reassemble: () => reassemble(1) };
    let before = everything();
    for (const go of Object.values(act)) await expect(go()).rejects.toMatchObject(unread);
    expect(everything()).toBe(before);
    evidence().packet.approvedBy = null;
    before = everything();
    await expect(approve()).rejects.toMatchObject(unread);
    expect(everything()).toBe(before);
  });
  it('N4: an agent purchase whose stored evidence has no agent facts is not edited, approved or sent, but reassembled, also without the flag', async () => {
    const strip = () => {
      const [row, ev] = [db.tables.get('pay_disputes').get(D), db.tables.get('pay_dispute_evidence').get(evidenceIdFor(D))];
      delete row.data.agentPurchase; delete ev.data.agentEvidence;
      ev.data = { ...ev.data, facts: ev.data.facts.slice(0, 13), packet: { ...ev.data.packet, sections: ev.data.packet.sections.filter(s => s.heading !== 'Agent authorization') } };
    };
    strip();
    const before = everything();
    const sections = [{ heading: 'Order', claims: [{ text: 'Order amount: $49.99.', cites: ['F12'] }] }];
    const missing = { code: 'agent_evidence_missing', status: 409 };
    await expect(submit()).rejects.toMatchObject(missing);
    await expect(service.editPacket({ disputeId: D, packetVersion: 1, sections, reviewer: ANA })).rejects.toMatchObject(missing);
    evidence().packet.approvedBy = null;
    await expect(approve()).rejects.toMatchObject(missing);
    evidence().packet.approvedBy = 'ana';
    expect(everything()).toBe(before);
    expect(await service.reassemble({ disputeId: D, packetVersion: 1, reviewer: ANA })).toEqual({ packetVersion: 2 });
    expect(agentFacts()).toHaveLength(AGENT_FACT_KINDS.length);
    expect(evidence().reviews.at(-1).changed).toEqual(AGENT_FACT_KINDS.map(kind => ({ kind, from: null, to: GOOD[kind] })));
    expect(sanitizeAuditEvent(audit.record.mock.calls.at(-1)[0]).summary.changed).toEqual(AGENT_FACT_KINDS.map(kind => `${kind}: unknown -> ${GOOD[kind]}`));
    expect(dispute()).not.toHaveProperty('agentPurchase');   // an older run does not join the liability process this way
    await approve(2);
    expect(await submit(2)).toMatchObject({ state: 'submitted' });
  });
  it('N5: the stored packet holds the approved text, not the typed one', async () => {
    await service.editPacket({ disputeId: D, packetVersion: 1, sections: [{ heading: 'agent  AUTHORIZATION', claims: [{ text: 'the purchase was WITHIN  the mandate.', cites: ['F16'] }] }], reviewer: ANA });
    expect(evidence().packet.sections).toEqual([{ heading: 'Agent authorization', claims: [{ text: 'The purchase was within the mandate.', cites: ['F16'] }] }]);
  });
  it('U24: a packet that leaves out a stolen key is refused as an edit; the reassembled packet states it', async () => {
    port = vi.fn(async () => ({ ...GOOD, agent_key: 'compromised' }));
    await service.reassemble({ disputeId: D, packetVersion: 1, reviewer: ANA });
    expect(JSON.stringify(evidence().packet.sections)).toContain('The agent key was reported compromised.');
    await expect(service.editPacket({ disputeId: D, packetVersion: 2, sections: [{ heading: 'Agent authorization', claims: [{ text: 'The purchase was within the mandate.', cites: ['F16'] }] }], reviewer: ANA })).rejects.toMatchObject({ code: 'packet_check_failed', codes: ['adverse_fact_omitted'] });
  });
  it('the deadline is checked again after the answer', async () => {
    port = vi.fn(async () => { at('2026-12-20T12:20:01.000Z'); return GOOD; });
    await expect(submit()).rejects.toMatchObject({ code: 'deadline_passed' });
    expect(dispute().state).toBe('evidence_due');
  });
  it.each([['down', () => { port = vi.fn(down); }], ['silent', () => { port = vi.fn(() => new Promise(() => {})); }], ['without an answer', () => { port = vi.fn(async () => null); }], ['not wired', () => { service.evidence.agentEvidence = null; }]])('port %s: 503, nothing written; a packet without agent claims does not need it', async (_, breakIt) => {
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

describe('a port that never answers', () => {
  const OTHER = disputeIdFor('PDR-TEST-000002');
  const other = () => db.tables.get('pay_disputes').get(OTHER)?.data;
  const intakeOther = async () => {
    await seedCheckout(db, { checkoutId: 'CHK-TEST-000002', eventId: 'PCE-TEST-000002' });
    return service.intake(normalizeDisputeEvent(disputeEvent({ eventId: 'PDE-TEST-000002', disputeRef: 'PDR-TEST-000002', checkoutId: 'CHK-TEST-000002' }), { isKnownReason }).event);
  };
  it('intake and sweeps end, an ordinary dispute goes on, the fifth attempt states the facts as unavailable, a late answer changes nothing', async () => {
    const answers = [];
    port = vi.fn(() => new Promise(r => { answers.push(r); }));
    expect(await open()).toMatchObject({ status: 'opened' });
    expect(dispute()).toMatchObject({ state: 'opened', lastFailureCode: 'assemble:agent_evidence_timeout' });
    expect(await intakeOther()).toMatchObject({ status: 'opened' });
    expect(other().state).toBe('evidence_due');
    for (let i = 1; i < 5; i++) { clock.t += 15000; await service.sweep(); }
    expect(port).toHaveBeenCalledTimes(5);
    expect(evidence().agentEvidence).toBe('unavailable');
    const before = everything();
    for (const r of answers) r(GOOD);
    await new Promise(r => setTimeout(r, 30));
    expect(everything()).toBe(before);
  });
  it('accept works while the port is silent, before and after assembly', async () => {
    port = vi.fn(() => new Promise(() => {}));
    await open();
    for (let i = 1; i < 5; i++) { clock.t += 15000; await service.sweep(); }
    expect(await service.accept({ disputeId: D, reasonCode: 'not_worth_contesting', reviewer: ANA })).toMatchObject({ state: 'accepted', postingStatus: 'posted' });
  });
  const intakeAgent = async (i) => {
    await seedCheckout(db, { checkoutId: `CHK-TEST-0000${i}`, eventId: `PCE-TEST-0000${i}`, agentRequestRef: REF });
    await service.intake(normalizeDisputeEvent(disputeEvent({ eventId: `PDE-TEST-0000${i}`, disputeRef: `PDR-TEST-0000${i}`, checkoutId: `CHK-TEST-0000${i}` }), { isKnownReason }).event);
  };
  const all = () => [...db.tables.get('pay_disputes').values()].map(r => r.data);
  const statuses = () => [...(db.tables.get('pay_dispute_evidence')?.values() ?? [])].map(r => r.data.agentEvidence);
  const silent = () => new Promise(() => {});
  it('N1: an 8 s gap with six disputes costs nobody the agent evidence; a call that was not made is not an attempt', async () => {
    port = vi.fn(silent);
    await open();
    for (let i = 10; i < 15; i++) { clock.t += 1500; await intakeAgent(i); }
    expect(port).toHaveBeenCalledTimes(2);   // two silent calls in a row start the pause
    expect(all().map(d => d.assembleAttempts)).toEqual([1, 1, 0, 0, 0, 0]);
    expect(all().map(d => d.lastFailureCode)).toEqual([...Array(2).fill('assemble:agent_evidence_timeout'), ...Array(4).fill('assemble:agent_evidence_paused')]);
    port = vi.fn(async () => GOOD);
    clock.t += 15000;
    await service.sweep();
    expect(statuses()).toEqual(Array(6).fill('read'));
  });
  it('N1: one slow checkout among healthy ones never holds them up', async () => {
    port = vi.fn(async ({ checkoutId }) => (checkoutId === 'CHK-TEST-000001' ? silent() : GOOD));
    await open();
    for (let i = 10; i < 15; i++) await intakeAgent(i);
    expect(statuses()).toEqual(Array(5).fill('read'));
    for (let i = 1; i < 5; i++) { clock.t += 15000; await service.sweep(); }
    expect(evidence().agentEvidence).toBe('unavailable');
    expect(port.mock.calls.filter(([x]) => x.checkoutId === 'CHK-TEST-000001')).toHaveLength(5);
  });
  it('N1: a long silence costs one call per sweep; from a quarter of the window every dispute asks for itself and then gives up', async () => {
    port = vi.fn(silent);
    await open();
    for (let i = 10; i < 16; i++) await intakeAgent(i);
    const before = port.mock.calls.length;
    clock.t += 15000;
    await service.sweep();
    expect(port.mock.calls.length - before).toBe(1);
    expect(statuses()).toEqual([]);
    at('2026-12-20T12:05:00.000Z');
    await service.sweep();
    clock.t += 15000;
    await service.sweep();
    expect(statuses()).toEqual(Array(7).fill('unavailable'));
    for (const d of all()) expect(port.mock.calls.filter(([x]) => x.checkoutId === d.checkoutId).length).toBeGreaterThan(0);
  });
  it('N1: submit and reassemble always ask', async () => {
    await open();
    await service.approvePacket({ disputeId: D, packetVersion: 1, reviewer: ANA });
    port = vi.fn(silent);
    for (let i = 10; i < 13; i++) await intakeAgent(i);
    expect(port).toHaveBeenCalledTimes(2);
    port = vi.fn(async () => GOOD);
    expect(await service.reassemble({ disputeId: D, packetVersion: 1, reviewer: ANA })).toEqual({ packetVersion: 2 });
    port = vi.fn(silent);
    clock.t += 15000;
    await intakeAgent(13); await intakeAgent(14); await intakeAgent(15);
    port = vi.fn(async () => GOOD);
    await service.approvePacket({ disputeId: D, packetVersion: 2, reviewer: ANA });
    expect(await service.submit({ disputeId: D, packetVersion: 2, reviewer: ANA })).toMatchObject({ state: 'submitted' });
    expect(port).toHaveBeenCalledTimes(1);
  });
});

describe('the charged account (U23)', () => {
  it('reaches the port and nothing else: no row but the checkout, view, prompt, audit entry or log holds it', async () => {
    const planted = 'BYR-ABCDEFGHIJ';   // the seeded checkout's account
    const seen = {};
    const drafter = { enqueue: (job) => { seen.job = job; } };
    const logged = [];
    await open({ drafter });
    service.log = (m) => logged.push(m);
    port = vi.fn(async () => ({ ...GOOD, charged_account: 'different' }));
    await service.reassemble({ disputeId: D, packetVersion: 1, reviewer: ANA });
    port = vi.fn(async (input) => { throw new Error(`failed for ${input.purchase.accountId}`); });
    await service.approvePacket({ disputeId: D, packetVersion: 2, reviewer: ANA });
    await expect(service.submit({ disputeId: D, packetVersion: 2, reviewer: ANA })).rejects.toMatchObject({ code: 'agent_evidence_unavailable' });
    expect(port.mock.calls[0][0].purchase.accountId).toBe(planted);
    expect(JSON.stringify([...db.tables.get('pay_checkouts').values()])).toContain(planted);   // the scan can find it
    const rest = JSON.stringify([...db.tables].filter(([t]) => t !== 'pay_checkouts').map(([t, rows]) => [t, [...rows]]));
    expect(rest).toContain('"different"');
    expect(logged.length).toBeGreaterThan(0);
    for (const text of [rest, JSON.stringify([seen.job, view(), audit.record.mock.calls, logged])]) expect(text).not.toContain(planted);
  });
});
