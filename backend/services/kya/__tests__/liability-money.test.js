// backend/services/kya/__tests__/liability-money.test.js — plan K4 rulings 5-11: every way money could move twice or wrongly.
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { fakeQueryDb } from '../../../evaluation/shared/memory-query-db.js';
import { canonicalJson } from '../../../agents/core/safety/governance/canonical-json.js';
import { sanitizeAuditEvent } from '../../../agents/core/safety/governance/audit-log.js';
import { LIABILITY_RULES_VERSION } from '../../../agents/core/agent-identity/liability.js';

const dbRef = vi.hoisted(() => ({ current: null }));
vi.mock('../../../shared/common/database-factory.js', () => ({ getDbOps: () => dbRef.current }));
const { default: { FinancialLedger }, TRANSACTION_TYPES, MANAGED_TYPES } = await import('../../financial-platform/services/ledger.js');
const { createKeyedHasher } = await import('../../../agents/core/agent-identity/hashing.js');
const { createKyaStores } = await import('../stores.js');
const { ReserveLedger, postingKeyFor } = await import('../liability/reserve-ledger.js');
const { LiabilityService, liabilityIdFor } = await import('../liability/service.js');

const T0 = Date.parse('2026-12-24T12:00:00.000Z');
const OP = 'KOP-AAAAAAAAAAAAAAAA';
const DISPUTE = 'PDS-aaaaaaaaaaaaaaaaaaaa';
const [ANA, BEN, CAZ] = ['ana', 'ben', 'caz'].map(reviewerId => ({ reviewerId }));
const OUTSIDE = { found: true, codes: ['over_per_purchase_cap'], signatureVerified: true, mandateSignature: 'valid', scope: 'out_of_scope', keyCompromise: 'none', hijackSignal: false,
  reservation: 'none', compared: { amount: 'same', currency: 'same', counterparty: 'not_compared', account: 'same' }, conflicts: [], totalRace: false };
let db, now, audit, facts, dispute, svc, stores, fail;

function build() {
  const ledger = new FinancialLedger();
  const insert = db.insert;
  dbRef.current = { ...db, insert: async (table, ...rest) => { if (table === 'financial_ledger' && fail?.(rest[1])) throw new Error('db down'); return insert(table, ...rest); } };
  stores = createKyaStores({ getDb: () => dbRef.current });
  return new LiabilityService({
    store: stores.liability, operators: stores.operators, requests: stores.requests, evidence: { forLiability: async () => ({ facts, refs: { operatorId: OP, requestId: 'KRQ-AAAAAAAAAAAAAAAA' } }) },
    disputes: { get: async (id) => (id === DISPUTE ? dispute : null), listAgentDisputes: async () => [dispute] },
    ledger: new ReserveLedger({ getDb: () => dbRef.current, hasher: createKeyedHasher('ab'.repeat(32)), ledger, clock: () => now }),
    getAudit: () => ({ record: async (e) => { audit.push(e); } }), clock: () => now
  });
}
const ledgerRows = () => [...(db.tables.get('financial_ledger')?.values() ?? [])].map(r => r.data);
const net = (account) => ledgerRows().filter(r => r.accountType === account).reduce((s, r) => s + (r.entryType === 'CREDIT' ? 1 : -1) * Math.round(r.amount * 100), 0);
const L = liabilityIdFor(DISPUTE);
const row = () => stores.liability.get(L);
const at = async () => ({ liabilityId: L, version: (await row()).version });
const deposit = (amountUsd, depositRef = 'deposit-0001') => svc.deposit({ operatorId: OP, amountUsd, depositRef, reviewer: ANA });
const confirmed = async (party = 'operator') => { await svc.sweep(); await svc.confirm({ ...(await at()), party, reasonCode: 'evidence_reviewed', reviewer: ANA }); };
const recover = async (reviewer = BEN) => svc.recover({ ...(await at()), reviewer });
const reverse = async (reviewer = CAZ) => svc.reverse({ ...(await at()), reasonCode: 'assigned_in_error', reviewer });
const types = () => audit.map(e => e.type);

beforeEach(async () => {
  db = fakeQueryDb({ slow: true }); now = T0; audit = []; fail = null; facts = { ...OUTSIDE };
  dispute = { disputeId: DISPUTE, checkoutId: 'CHK-1', state: 'lost', settled: true, attention: null, amountCents: 4999, currency: 'USD', loss: { lossId: 'PLS-1', amountCents: 4999, posted: true }, runId: null, simulated: true };
  svc = build();
  await stores.operators.put({ operatorId: OP, status: 'active', simulated: true, runId: null });
});

describe('reserve and recovery', () => {
  it('posts one balanced pair; two clicks at once and a later click add nothing', async () => {
    await deposit(100); await confirmed();
    const v = await at();
    const r = await Promise.allSettled([svc.recover({ ...v, reviewer: BEN }), svc.recover({ ...v, reviewer: CAZ })]);
    expect(r.map(x => x.value?.status).sort()).toEqual(['exists', 'recovered']);
    expect((await recover()).status).toBe('exists');
    expect(ledgerRows()).toHaveLength(4);
    expect([net('OPERATOR_RESERVE'), net('FRAUD_LOSS'), net('SETTLEMENT')]).toEqual([5001, 4999, -10000]);
    expect(types().filter(t => t === 'kya.liability_recovered')).toHaveLength(1);
    expect(JSON.stringify(ledgerRows())).not.toMatch(/KOP-|PDS-|CHK-|KLB-/);
  });
  it('two service instances (two processes) cannot double post one recovery', async () => {
    await deposit(100); await confirmed();
    const v = await at(); const other = build();
    await Promise.allSettled([svc.recover({ ...v, reviewer: BEN }), other.recover({ ...v, reviewer: BEN })]);
    expect(ledgerRows()).toHaveLength(4);
    expect(net('OPERATOR_RESERVE')).toBe(5001);
  });
  it('never overdraws: refuses with nothing written, then works after a deposit', async () => {
    await deposit(49.98); await confirmed();
    await expect(recover()).rejects.toMatchObject({ code: 'reserve_insufficient', status: 422 });
    expect(ledgerRows()).toHaveLength(2); expect((await row()).recovery).toBeNull();
    await deposit(0.01, 'deposit-0002');
    expect((await recover()).status).toBe('recovered');
    expect(net('OPERATOR_RESERVE')).toBe(0);
  });
  it.each([['before any leg', () => true, 2], ['after the debit leg', (id) => id.endsWith('-C'), 3]])('a failure %s leaves the intent pending; a retry completes it once', async (_n, when, rows) => {
    await deposit(49.99); await confirmed(); fail = when;
    await expect(recover()).rejects.toThrow('db down');
    expect(ledgerRows()).toHaveLength(rows); expect(await row()).toMatchObject({ status: 'confirmed', recovery: { status: 'pending' } });
    fail = null; now += 60000; await svc.sweep();
    expect(ledgerRows()).toHaveLength(rows);   // the sweep never writes the ledger
    if (rows === 3) await expect(svc.reopen({ ...(await at()), reasonCode: 'new_evidence', reviewer: ANA })).rejects.toMatchObject({ code: 'recovery_in_progress' });
    expect((await recover()).status).toBe('recovered');
    expect(net('OPERATOR_RESERVE')).toBe(0); expect(ledgerRows()).toHaveLength(4);
  });
  it('the row write fails after the ledger: the sweep adopts the pair and audits it, no third leg', async () => {
    await deposit(100); await confirmed();
    const update = stores.liability.update.bind(stores.liability); let n = 0;
    svc.store = { get: (id) => stores.liability.get(id), listWhere: (...a) => stores.liability.listWhere(...a), put: (r) => stores.liability.put(r), update: (r) => { if (++n === 2) throw new Error('db down'); return update(r); } };
    await expect(recover()).rejects.toThrow('db down');
    await svc.sweep();
    expect(await row()).toMatchObject({ status: 'recovered', recovery: { reviewerId: 'ben', completedBy: 'system' } });
    expect(ledgerRows()).toHaveLength(4); expect(types()).toContain('kya.liability_recovered');
  });
  it('a foreign row under our entry id is a conflict, never overwritten', async () => {
    await deposit(100); await confirmed();
    const id = `LED-${postingKeyFor('recovery', L, '1')}-D`;
    await db.insert('financial_ledger', 'entry_id', id, { entryId: id, ledgerEntryGroup: 'x', amount: 1 });
    await expect(recover()).rejects.toMatchObject({ code: 'posting_conflict' });
    expect(ledgerRows()).toHaveLength(3);
  });
  it.each([
    ['open', { state: 'submitted' }], ['won', { state: 'won' }], ['unsettled', { settled: false }], ['flagged', { attention: 'imbalanced' }],
    ['no loss row', { loss: null }], ['loss not posted', { loss: { lossId: 'PLS-1', amountCents: 4999, posted: false } }], ['another amount', { loss: { lossId: 'PLS-1', amountCents: 5000, posted: true } }]
  ])('dispute %s: nothing to recover', async (_n, change) => {
    await deposit(100); await confirmed(); Object.assign(dispute, change);
    await expect(recover()).rejects.toMatchObject({ code: 'no_settled_loss' }); expect(ledgerRows()).toHaveLength(2);
  });
  it('the dispute is decided for us after the recovery: flagged, money moves only by a reversal', async () => {
    await deposit(100); await confirmed(); await recover();
    dispute.state = 'won'; await svc.sweep(); await svc.sweep();
    expect(await row()).toMatchObject({ status: 'recovered', attention: 'recovery_basis_gone' }); expect(ledgerRows()).toHaveLength(4);
    await expect(reverse(BEN)).rejects.toMatchObject({ code: 'second_reviewer_required' });
    expect((await reverse()).status).toBe('reversed'); expect((await reverse()).status).toBe('exists');
    expect(net('OPERATOR_RESERVE')).toBe(10000); expect(ledgerRows()).toHaveLength(6);
  });
  it('after a reversal the case can be assigned and recovered again under a new posting key', async () => {
    await deposit(100); await confirmed(); await recover(); await reverse();
    await svc.reopen({ ...(await at()), reasonCode: 'recovery_reversed', reviewer: ANA });
    const again = async (reviewer) => svc.confirm({ ...(await at()), party: 'operator', reasonCode: 'evidence_reviewed', reviewer });
    expect((await again(ANA)).pendingSecondReview).toBe(true);
    expect((await again(BEN)).status).toBe('confirmed');
    await recover(CAZ);
    expect(net('OPERATOR_RESERVE')).toBe(5001); expect(ledgerRows()).toHaveLength(8);
  });
  it('a deposit is idempotent on its reference; another amount is a conflict; amounts are whole cents', async () => {
    expect((await deposit(10)).status).toBe('posted'); expect((await deposit(10)).status).toBe('exists');
    await expect(deposit(11)).rejects.toMatchObject({ code: 'posting_conflict' });
    for (const bad of [0, -1, 0.001, NaN, '10', 100000.01]) await expect(deposit(bad, 'deposit-0009')).rejects.toMatchObject({ code: 'amount_invalid' });
    expect(net('OPERATOR_RESERVE')).toBe(1000);
  });
  it('the general ledger entry points cannot write or reverse reserve postings', async () => {
    await deposit(10);
    const g = new FinancialLedger();
    for (const type of MANAGED_TYPES) await expect(g.record({ type, sellerId: 'x', amount: 1 })).rejects.toMatchObject({ code: 'managed_type' });
    for (const side of ['debitAccount', 'creditAccount']) await expect(g.record({ type: 'REVERSAL', sellerId: 'x', amount: 1, metadata: { [side]: 'OPERATOR_RESERVE' } })).rejects.toMatchObject({ code: 'managed_type' });
    await expect(g.reverse(ledgerRows()[0].ledgerEntryGroup, 'x')).rejects.toMatchObject({ code: 'managed_type' });
    await expect(g.recordWithId({ type: 'SELLER_PAYOUT', sellerId: 'x', amount: 1 }, { entryId: 'LED-KLG-AAAAAAAAAAAAAAAA', timestamp: new Date(T0).toISOString() })).rejects.toMatchObject({ code: 'managed_type' });
    expect(TRANSACTION_TYPES.OPERATOR_RECOVERY).toMatchObject({ debit: 'OPERATOR_RESERVE', credit: 'FRAUD_LOSS' });
  });
});

describe('confirmation', () => {
  it('two confirmations at once: one wins, the other sees version_conflict', async () => {
    await svc.sweep(); const v = await at();
    const r = await Promise.allSettled([ANA, BEN].map(reviewer => svc.confirm({ ...v, party: 'operator', reasonCode: 'evidence_reviewed', reviewer })));
    expect(r.map(x => x.value?.status ?? x.reason.code).sort()).toEqual(['confirmed', 'version_conflict']);
    expect(types()).toEqual(['kya.liability_confirmed']);
  });
  it('an override needs two different reviewers inside 24 h', async () => {
    await svc.sweep();
    const go = async (reviewer, party = 'platform') => svc.confirm({ ...(await at()), party, reasonCode: 'override_documented', reviewer });
    expect((await go(ANA)).pendingSecondReview).toBe(true);
    await expect(go(ANA)).rejects.toMatchObject({ code: 'second_reviewer_required' });
    now += 24 * 3600e3; expect((await go(BEN)).pendingSecondReview).toBe(true);
    expect((await go(CAZ, 'principal')).pendingSecondReview).toBe(true);   // another party: a new first approval
    expect((await go(ANA, 'principal')).status).toBe('confirmed');
  });
  it('the inputs changed since the analyst looked: refused, the new proposal is shown', async () => {
    await svc.sweep(); const v = await at(); facts = { ...facts, keyCompromise: 'confirmed' };
    await expect(svc.confirm({ ...v, party: 'operator', reasonCode: 'evidence_reviewed', reviewer: ANA })).rejects.toMatchObject({ code: 'proposal_changed' });
    expect((await row()).proposal.rule).toBe('key_compromised');
  });
  it('the inputs changed after the confirmation: no money moves until it is reopened', async () => {
    await deposit(100); await confirmed(); facts = { ...facts, hijackSignal: true };
    await expect(recover()).rejects.toMatchObject({ code: 'inputs_changed' }); expect(ledgerRows()).toHaveLength(2);
  });
  it('the confirming reviewer cannot recover; no reviewer, no action; only the operator party is recoverable', async () => {
    await deposit(100); await confirmed();
    await expect(recover(ANA)).rejects.toMatchObject({ code: 'second_reviewer_required' });
    await expect(recover(null)).rejects.toMatchObject({ status: 401 });
    await svc.reopen({ ...(await at()), reasonCode: 'new_evidence', reviewer: ANA });
    for (const reviewer of [ANA, BEN]) await svc.confirm({ ...(await at()), party: 'platform', reasonCode: 'override_documented', reviewer });
    await expect(recover(CAZ)).rejects.toMatchObject({ code: 'not_recoverable' });
  });
  it('a sweep never moves money', async () => {
    await deposit(100); await confirmed(); for (let i = 0; i < 3; i++) await svc.sweep(); expect(ledgerRows()).toHaveLength(2);
  });
});

/** Every row of every table, whatever order its keys are in. */
const everything = () => canonicalJson(Object.fromEntries([...db.tables].map(([t, rows]) => [t, Object.fromEntries([...rows].map(([id, r]) => [id, r.data]))])));
const clear = async (p) => { try { return await p; } catch (err) { return err; } };

describe('a crash between any two steps', () => {
  /** Counts the writes and fails the n-th: before it lands, or after it landed (the answer was lost). */
  const failWrite = (n, landed) => {
    const current = dbRef.current; let k = 0;
    const cut = (op) => async (...a) => { if (++k !== n) return current[op](...a); if (landed) await current[op](...a); throw new Error('db down'); };
    dbRef.current = { ...current, insert: cut('insert'), update: cut('update') };
    return () => { dbRef.current = current; return k; };
  };
  const CASES = ['recovery', 'reversal'].flatMap(kind => [1, 2, 3, 4].flatMap(n => [false, true].flatMap(landed => ['click', 'sweep'].map(way => [kind, n, landed, way]))));
  it.each(CASES)('%s: write %i fails (landed: %s), then a %s: one pair, exact, never doubled', async (kind, n, landed, way) => {
    await deposit(100); await confirmed();
    if (kind === 'reversal') await recover();
    const before = ledgerRows().length;
    const go = kind === 'recovery' ? () => recover() : () => reverse();
    const restore = failWrite(n, landed);
    await expect(go()).rejects.toThrow('db down');
    expect(restore()).toBe(n);
    expect(net('OPERATOR_RESERVE')).toBeGreaterThanOrEqual(0);
    if (way === 'sweep') { await svc.sweep(); expect(ledgerRows().length - before).toBeLessThanOrEqual(2); }
    svc = build();   // the next click comes after a restart
    expect(['exists', kind === 'recovery' ? 'recovered' : 'reversed']).toContain((await go()).status);
    expect(ledgerRows()).toHaveLength(before + 2);
    expect([net('OPERATOR_RESERVE'), net('FRAUD_LOSS'), net('SETTLEMENT')]).toEqual(kind === 'recovery' ? [5001, 4999, -10000] : [10000, 0, -10000]);
    expect(await new FinancialLedger().reconcile()).toMatchObject({ balanced: true, orphanedEntries: [] });
    expect(await row()).toMatchObject({ status: kind === 'recovery' ? 'recovered' : 'reversed', attention: null, attentionCodes: [] });
  });
  it('a deposit cut in half is completed by the same reference, and is not spendable before', async () => {
    fail = (id) => id.endsWith('-C');
    await expect(deposit(100)).rejects.toThrow('db down');
    expect(await svc.reserveOf(OP)).toBe(0);
    fail = null;
    expect(await deposit(100)).toEqual({ status: 'posted', balanceCents: 10000 }); expect(ledgerRows()).toHaveLength(2);
  });
});

describe('many cases, one reserve', () => {
  it('ten recoveries at once against a reserve that holds three: three succeed, never below zero', async () => {
    await deposit(150);
    const all = Array.from({ length: 10 }, (_, i) => ({ ...dispute, disputeId: `PDS-${String.fromCharCode(97 + i).repeat(20)}`, loss: { ...dispute.loss } }));
    svc.disputes = { get: async (id) => all.find(d => d.disputeId === id) ?? null, listAgentDisputes: async () => all };
    await svc.sweep();
    const cases = await stores.liability.listWhere('status', 'proposed'); expect(cases).toHaveLength(10);
    for (const c of cases) await svc.confirm({ liabilityId: c.liabilityId, version: 1, party: 'operator', reasonCode: 'evidence_reviewed', reviewer: ANA });
    const r = await Promise.all(cases.map(c => clear(svc.recover({ liabilityId: c.liabilityId, version: 2, reviewer: BEN }))));
    expect(r.filter(x => x.status === 'recovered')).toHaveLength(3); expect(r.filter(x => x.code === 'reserve_insufficient')).toHaveLength(7);
    expect(net('OPERATOR_RESERVE')).toBe(3); expect(ledgerRows()).toHaveLength(8);
  });
});

describe('more ways a recovery could be wrong', () => {
  it('neither of the two who overrode may take the money', async () => {
    facts = { ...facts, hijackSignal: false, keyCompromise: 'suspected' };   // nobody is proposed
    await deposit(100); await svc.sweep(); expect((await row()).proposal.party).toBeNull();
    for (const reviewer of [ANA, BEN]) await svc.confirm({ ...(await at()), party: 'operator', reasonCode: 'override_documented', reviewer });
    expect((await row()).confirmed).toMatchObject({ override: true, firstReviewerId: 'ana', reviewerId: 'ben' });
    for (const reviewer of [ANA, BEN]) await expect(recover(reviewer)).rejects.toMatchObject({ code: 'second_reviewer_required' });
    expect((await recover(CAZ)).status).toBe('recovered');
  });
  it('the loss changes while a recovery is half written: it is finished with the stored amount, then flagged', async () => {
    await deposit(100); await confirmed(); fail = (id) => id.endsWith('-C');
    await expect(recover()).rejects.toThrow('db down'); fail = null;
    Object.assign(dispute, { amountCents: 100, loss: { lossId: 'PLS-1', amountCents: 100, posted: true } });
    expect(await recover()).toMatchObject({ status: 'recovered', amountCents: 4999 });
    await svc.sweep(); expect(ledgerRows()).toHaveLength(4); expect((await row()).attentionCodes).toEqual(['recovery_basis_gone']);
  });
  it('a recovery that was given up, and whose posting is there after all, is that recovery: no second one is taken', async () => {
    await deposit(200); await confirmed(); fail = () => true;
    await expect(recover()).rejects.toThrow('db down'); fail = null;
    const v1 = await row();
    await svc.reopen({ ...(await at()), reasonCode: 'new_evidence', reviewer: ANA });
    expect((await row()).recovery).toMatchObject({ seq: 1, status: 'abandoned' });
    await svc.ledger.post(svc._posting(v1, 'recovery'));   // it arrives late
    for (const reviewer of [ANA, BEN]) await svc.confirm({ ...(await at()), party: 'operator', reasonCode: 'evidence_reviewed', reviewer });
    expect((await recover(CAZ)).status).toBe('recovered');
    expect(ledgerRows()).toHaveLength(4); expect((await row()).recovery).toMatchObject({ seq: 1, status: 'posted' });
  });
  it('a recovery whose pair is not in the ledger any more is not given back', async () => {
    await deposit(100); await confirmed(); await recover();
    db.tables.get('financial_ledger').delete((await row()).recovery.entryIds[1]);
    await expect(reverse()).rejects.toMatchObject({ code: 'recovery_posting_missing' });
    expect(ledgerRows()).toHaveLength(3); expect((await row()).status).toBe('recovered');
  });
  it('a simulated loss is never taken from a real reserve, nor a real one from a simulated reserve', async () => {
    await deposit(100); await confirmed();
    await stores.operators.put({ operatorId: OP, status: 'active', simulated: false, runId: null });
    await expect(recover()).rejects.toMatchObject({ code: 'simulated_mismatch' }); expect(ledgerRows()).toHaveLength(2);
  });
  it('a row nobody here wrote on the reserve stops a recovery', async () => {
    await deposit(100); await confirmed();
    await db.insert('financial_ledger', 'entry_id', 'LED-Z', { ...ledgerRows()[1], entryId: 'LED-Z', ledgerEntryGroup: 'LED-Z', metadata: {} });
    await expect(recover()).rejects.toMatchObject({ code: 'reserve_unreadable' }); expect((await row()).recovery).toBeNull();
    expect(await svc.reserveOf(OP)).toBeNull();   // shown as unknown, not as 0
  });
  it('sums over a second recovery keep the first', async () => {
    await deposit(100); await confirmed(); await recover(); await reverse();
    await svc.reopen({ ...(await at()), reasonCode: 'recovery_reversed', reviewer: ANA });
    for (const reviewer of [ANA, BEN]) await svc.confirm({ ...(await at()), party: 'operator', reasonCode: 'evidence_reviewed', reviewer });
    await recover(CAZ);
    expect((await row()).recovery).toMatchObject({ seq: 2, status: 'posted', earlier: [{ seq: 1, amountCents: 4999, outcome: 'reversed' }] });
  });
});

describe('a proposal follows the evidence until a person confirms it', () => {
  const writes = () => db.calls.filter(c => ['insert', 'update', 'delete'].includes(c.op)).length;
  it('the same evidence writes nothing, also when the database gives the keys in another order', async () => {
    const shuffled = (v) => (Array.isArray(v) ? v.map(shuffled) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).reverse().map(([k, x]) => [k, shuffled(x)])) : v);
    await confirmed();
    const { getById, query } = dbRef.current;
    Object.assign(dbRef.current, { getById: async (...a) => shuffled(await getById(...a)), query: async (...a) => (await query(...a)).map(shuffled) });
    facts = shuffled(facts);
    const second = { ...dispute, disputeId: 'PDS-bbbbbbbbbbbbbbbbbbbb' };
    svc.disputes = { get: async (id) => (id === DISPUTE ? dispute : second), listAgentDisputes: async () => [dispute, second] };
    await svc.sweep(); const before = everything(); const n = writes();
    for (let i = 0; i < 3; i++) await svc.sweep();
    expect(writes()).toBe(n); expect(everything()).toBe(before);
    expect(await stores.liability.listWhere('status', 'proposed')).toHaveLength(1);
  });
  it('the payment settles: no change, for a proposal and for a confirmed case (U18); released is one', async () => {
    facts = { ...facts, codes: ['reservation_ok'], scope: 'in_scope', reservation: 'held', compared: { ...facts.compared, counterparty: 'same' } };
    await svc.sweep(); expect((await row()).proposal.rule).toBe('authorised_purchase'); const v = await at();
    facts = { ...facts, reservation: 'settled' }; await svc.sweep(); expect(await at()).toEqual(v);
    for (const reviewer of [ANA, BEN]) await svc.confirm({ ...(await at()), party: 'principal', reasonCode: 'override_documented', reviewer });
    facts = { ...facts, reservation: 'held' }; await svc.sweep(); expect((await row()).attention).toBeNull();
    facts = { ...facts, reservation: 'released' }; await svc.sweep(); expect((await row()).attention).toBe('inputs_changed');
  });
  it('a new version of the rules re-opens a proposal, and leaves a confirmed case and its recovery alone', async () => {
    const older = async () => { const r = await row(); await stores.liability.update({ ...r, proposal: { ...r.proposal, version: 'kya-liability-v0', digest: 'x' } }); };
    await svc.sweep(); await older();
    const stale = await at();
    await expect(svc.confirm({ ...stale, party: 'operator', reasonCode: 'evidence_reviewed', reviewer: ANA })).rejects.toMatchObject({ code: 'proposal_changed' });
    expect((await row())).toMatchObject({ status: 'proposed', version: 2, proposal: { version: LIABILITY_RULES_VERSION } });
    await deposit(100); await confirmed(); await older(); await svc.sweep();
    expect(await row()).toMatchObject({ status: 'confirmed', attention: null, proposal: { version: 'kya-liability-v0' } });
    expect((await recover()).status).toBe('recovered');
  });
  it('a first approval does not survive a change of the evidence', async () => {
    await svc.sweep();
    const go = async (reviewer) => svc.confirm({ ...(await at()), party: 'platform', reasonCode: 'override_documented', reviewer });
    await go(ANA); facts = { ...facts, keyCompromise: 'confirmed' }; await svc.sweep();
    expect((await row()).pendingApproval).toBeNull(); expect((await go(BEN)).pendingSecondReview).toBe(true);
  });
  it('the operator becomes known with the evidence', async () => {
    let refs = { requestId: 'KRQ-AAAAAAAAAAAAAAAA' }; const complete = facts; facts = { found: false, missing: 'key' };
    svc.evidence = { forLiability: async () => ({ facts, refs }) };
    await svc.sweep(); expect(await row()).toMatchObject({ operatorId: null, proposal: { party: null } });
    await expect(svc.confirm({ ...(await at()), party: 'operator', reasonCode: 'override_documented', reviewer: ANA })).rejects.toMatchObject({ code: 'operator_unknown' });
    facts = complete; refs = { ...refs, operatorId: OP }; await svc.sweep();
    expect(await row()).toMatchObject({ operatorId: OP, proposal: { party: 'operator' } });
  });
  it('reopening and reversing answer what was flagged, so it can be flagged again', async () => {
    await deposit(100); await confirmed(); facts = { ...facts, hijackSignal: true }; await svc.sweep();
    expect((await row()).attention).toBe('inputs_changed');
    await svc.reopen({ ...(await at()), reasonCode: 'new_evidence', reviewer: ANA });
    expect(await row()).toMatchObject({ attention: null, attentionCodes: [] });
  });
  it('a case is never confirmed for a value that is no party, a wrong version, a missing case or without a reason', async () => {
    await svc.sweep(); const v = await at(); const go = (o) => svc.confirm({ ...v, party: 'operator', reasonCode: 'evidence_reviewed', reviewer: ANA, ...o });
    for (const [o, code, status] of [[{ party: null }, 'invalid_party', 400], [{ party: 'nobody' }, 'invalid_party', 400], [{ version: 2 }, 'version_conflict', 409], [{ version: '1' }, 'version_conflict', 409], [{ liabilityId: 'KLB-AAAAAAAAAAAAAAAA' }, 'liability_not_found', 404],
      [{ reasonCode: 'because' }, 'invalid_reason', 400], [{ party: 'platform' }, 'override_reason_required', 400], [{ reviewer: { reviewerId: 'Ana ' } }, 'reviewer_required', 401]]) await expect(go(o), code).rejects.toMatchObject({ code, status });
    expect(await at()).toEqual(v); expect(audit).toEqual([]);
  });
});

describe('the audit entries', () => {
  it('one per completed action, by the reviewer who acted, none for a refusal; they pass the real audit log', async () => {
    await deposit(100); await deposit(100); await svc.sweep(); await clear(recover());
    await clear(svc.confirm({ ...(await at()), party: 'operator', reasonCode: 'nope', reviewer: ANA }));
    await confirmed(); await clear(recover(ANA)); await recover(); await recover(); await clear(reverse(BEN)); await reverse(); await reverse();
    await svc.reopen({ ...(await at()), reasonCode: 'recovery_reversed', reviewer: CAZ });
    await svc.confirm({ ...(await at()), party: 'platform', reasonCode: 'override_documented', reviewer: BEN }); await svc.confirm({ ...(await at()), party: 'platform', reasonCode: 'override_documented', reviewer: CAZ });
    expect(audit.map(e => [e.type, e.actor])).toEqual([
      ['kya.reserve_deposited', 'ana'], ['kya.reserve_deposited', 'ana'], ['kya.liability_confirmed', 'ana'], ['kya.liability_recovered', 'ben'], ['kya.recovery_reversed', 'caz'], ['kya.liability_reopened', 'caz'], ['kya.liability_approval_recorded', 'ben'], ['kya.liability_confirmed', 'caz']
    ]);
    for (const e of audit) { const kept = sanitizeAuditEvent(e); expect(kept.summary).toEqual(e.summary); expect(kept.refs).toEqual(e.refs); }
    expect(JSON.stringify(audit)).not.toMatch(/BYR-|SLR-|kpr_|krv_|deposit-0001/);
  });
  it('an audit log or a risk event that fails changes no answer; the failure is counted', async () => {
    svc.getAudit = () => ({ record: async () => { throw new Error('x'); } }); svc.riskEvents = { liabilityAssigned: async () => { throw new Error('x'); } };
    await confirmed(); expect((await row()).status).toBe('confirmed'); expect(svc.status()).toMatchObject({ riskEventsFailed: 1, confirmed: 1 });
  });
});
