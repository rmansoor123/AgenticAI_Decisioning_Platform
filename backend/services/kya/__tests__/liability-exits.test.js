// backend/services/kya/__tests__/liability-exits.test.js — plan K4 Task 4, fix round 1: no recovery on evidence that changed, every half-posted
// recovery can be finished and given back, and a reserve below zero is found (rulings U28, U29).
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
const dbRef = vi.hoisted(() => ({ current: null }));
vi.mock('../../../shared/common/database-factory.js', () => ({ getDbOps: () => dbRef.current }));
const { liabilityWorld, OUTSIDE, HASHER, OP, ANA, BEN, CAZ } = await import('./helpers/liability-world.js');
const { ReserveLedger, postingKeyFor } = await import('../liability/reserve-ledger.js');
const { SLOW_PER_SWEEP } = await import('../liability/service.js');
const { FinancialLedger } = (await import('../../financial-platform/services/ledger.js')).default;
const { STORE_TIMEOUT_MS } = await import('../timeouts.js');

const CHANGED = { ...OUTSIDE, hijackSignal: true };
let w; let d;
const ledger = () => w.rows('financial_ledger');
const net = (account) => ledger().filter(r => r.accountType === account).reduce((s, r) => s + (r.entryType === 'CREDIT' ? 1 : -1) * Math.round(r.amount * 100), 0);
/** Ledger inserts whose id `when` matches fail; returns the repair. */
const breakLedger = (when) => { dbRef.current = { ...w.db, insert: async (t, pk, id, r) => { if (t === 'financial_ledger' && when(id)) throw new Error('db down'); return w.db.insert(t, pk, id, r); } }; return () => { dbRef.current = w.db; }; };
/** A confirmed case whose recovery stopped before (`''`) its legs or after the debit (`'C'`). */
async function interrupted(missing) { const repair = breakLedger(id => id.endsWith(missing)); await expect(w.recover(d)).rejects.toThrow('db down'); repair(); }
const reopen = async (reviewer = ANA) => w.svc.reopen({ ...(await w.at(d)), reasonCode: 'new_evidence', reviewer });
const again = async (party = 'operator') => { for (const reviewer of [ANA, BEN]) await w.svc.confirm({ ...(await w.at(d)), party, reasonCode: 'override_documented', reviewer }); };
beforeEach(async () => { w = liabilityWorld({ dbRef }); await w.operator(); await w.deposit(100); d = w.dispute(1); await w.svc.sweep(); await w.confirm(d); });
afterEach(() => { vi.useRealTimers(); });

describe('C1: a pending recovery and changed evidence', () => {
  it('no leg posted: refused and flagged, nothing moves; reopening gives the intent up, and the case goes on', async () => {
    await interrupted(''); w.facts[d.disputeId] = CHANGED;
    await expect(w.recover(d)).rejects.toMatchObject({ code: 'inputs_changed' });
    expect(ledger()).toHaveLength(2); expect(await w.row(d)).toMatchObject({ status: 'confirmed', attention: 'inputs_changed', recovery: { status: 'pending' } });
    await reopen(); await w.svc.sweep();
    expect(await w.row(d)).toMatchObject({ status: 'proposed', recovery: { status: 'abandoned' } });
    await again(); expect((await w.recover(d, CAZ)).status).toBe('recovered');
    expect((await w.row(d)).recovery).toMatchObject({ seq: 2, earlier: [{ seq: 1, outcome: 'abandoned' }] }); expect(net('OPERATOR_RESERVE')).toBe(5001);
  });
  it('no leg posted and the same evidence: the same click still finishes it', async () => {
    await interrupted(''); expect((await w.recover(d)).status).toBe('recovered'); expect(ledger()).toHaveLength(4);
  });
  it('no leg posted and the loss is gone, or is another amount: refused, and reopening is the way out', async () => {
    await interrupted(''); d.state = 'won';
    await expect(w.recover(d)).rejects.toMatchObject({ code: 'no_settled_loss' });
    Object.assign(d, { state: 'lost', amountCents: 100, loss: { ...d.loss, amountCents: 100 } });
    await expect(w.recover(d)).rejects.toMatchObject({ code: 'recovery_amount_changed' });
    expect(ledger()).toHaveLength(2); expect((await reopen()).status).toBe('proposed');
  });
});

describe('I2: a half-posted recovery is finished with the stored amount, and can be given back', () => {
  it.each([
    ['the loss is another amount', (x) => Object.assign(x, { amountCents: 100, loss: { ...x.loss, amountCents: 100 } })], ['the dispute was won', (x) => { x.state = 'won'; }], ['the dispute is gone', () => { w.disputes.length = 0; }]
  ])('%s', async (_n, change) => {
    await interrupted('C'); change(d); w.facts[d.disputeId] = CHANGED;
    await w.svc.sweep(); expect((await w.row(d)).attentionCodes).toContain('recovery_half_posted');
    expect(await w.recover(d)).toMatchObject({ status: 'recovered', amountCents: 4999 });
    expect([ledger().length, net('OPERATOR_RESERVE')]).toEqual([4, 5001]);
    await w.svc.sweep(); expect((await w.row(d)).attentionCodes).toEqual(['recovery_basis_gone']);
    await expect(w.reverse(d, BEN)).rejects.toMatchObject({ code: 'second_reviewer_required' });
    expect((await w.reverse(d)).status).toBe('reversed');
    expect([net('OPERATOR_RESERVE'), net('FRAUD_LOSS')]).toEqual([10000, 0]);
    expect(await new FinancialLedger().reconcile()).toMatchObject({ balanced: true, orphanedEntries: [] });
  });
  it('who confirmed still may not finish it', async () => {
    await interrupted('C'); d.state = 'won';
    await expect(w.recover(d, ANA)).rejects.toMatchObject({ code: 'second_reviewer_required' }); expect(ledger()).toHaveLength(3);
  });
});

describe('M2: a posting that arrives after its recovery was given up', () => {
  /** The abandoned recovery's legs, as the lost write leaves them. */
  const arrive = async (row, legs) => { await w.svc.ledger.post(w.svc._posting(row, 'recovery')); if (legs === 1) w.db.tables.get('financial_ledger').delete(`LED-${postingKeyFor('recovery', row.liabilityId, '1')}-C`); };
  it.each([['the pair', 2, 'operator'], ['its debit only', 1, 'operator'], ['the pair, after another party was confirmed', 2, 'platform'], ['its debit only, after another party was confirmed', 1, 'platform']])('%s: flagged, finished as the same recovery, money once, and given back', async (_n, legs, party) => {
    await interrupted(''); const lost = await w.row(d); await reopen(); await arrive(lost, legs);
    await w.svc.sweep(); expect((await w.row(d)).attentionCodes).toEqual(['recovery_posting_unexpected']);
    await again(party); await w.svc.sweep(); expect((await w.row(d)).attentionCodes).toContain('recovery_posting_unexpected');
    expect((await w.recover(d, CAZ)).status).toBe('recovered');
    expect(await w.row(d)).toMatchObject({ recovery: { seq: 1, status: 'posted', completedBy: 'caz' }, attentionCodes: [] });
    expect([ledger().length, net('OPERATOR_RESERVE')]).toEqual([4, 5001]);
    await w.svc.sweep(); expect((await w.row(d)).attention).toBe(party === 'operator' ? null : 'recovery_basis_gone');
    expect((await w.reverse(d, ANA)).status).toBe('reversed'); expect(net('OPERATOR_RESERVE')).toBe(10000);
  });
  it('it is taken from, and given back to, the reserve it was posted on, also when the evidence names another operator now', async () => {
    await interrupted(''); const lost = await w.row(d); await reopen(); await arrive(lost, 1);
    await w.operator({ operatorId: 'KOP-BBBBBBBBBBBBBBBB' }); d.operatorId = 'KOP-BBBBBBBBBBBBBBBB'; w.facts[d.disputeId] = { ...OUTSIDE, codes: ['mandate_expired'] };
    await w.svc.sweep(); expect((await w.row(d)).operatorId).toBe('KOP-BBBBBBBBBBBBBBBB');
    await again(); await w.recover(d, CAZ);
    expect([await w.svc.reserveOf(OP), await w.svc.reserveOf('KOP-BBBBBBBBBBBBBBBB')]).toEqual([5001, 0]);
  });
});

describe('what must be closed, and what is locked', () => {
  it('a reversal that is not whole in the ledger any more stops the next recovery', async () => {
    await w.recover(d); await w.reverse(d); await w.svc.reopen({ ...(await w.at(d)), reasonCode: 'recovery_reversed', reviewer: ANA }); await again();
    w.db.tables.get('financial_ledger').delete(ledger().find(r => r.metadata.postingKind === 'reversal' && r.entryType === 'CREDIT').entryId);
    await expect(w.recover(d, CAZ)).rejects.toMatchObject({ code: 'recovery_posting_unexpected' }); expect((await w.row(d)).attention).toBe('recovery_posting_unexpected');
  });
  it('finishing a half pair waits for whoever works on that reserve', async () => {
    await interrupted('C'); let open; const held = w.svc.withLock(`reserve:${OP}`, () => new Promise(r => { open = r; }));
    const done = w.recover(d); await new Promise(r => setTimeout(r, 10)); expect(ledger()).toHaveLength(3);
    open(); await held; await done; expect(ledger()).toHaveLength(4);
  });
  it('a case that was reversed while the balance was read is not flagged', async () => {
    await w.recover(d); vi.spyOn(w.svc.ledger, 'balanceCents').mockImplementationOnce(async () => { await w.reverse(d); return -1; });
    await w.svc.sweep(); expect(await w.row(d)).toMatchObject({ status: 'reversed', attentionCodes: [] });
  });
});

describe('I1 (U29): a reserve below zero', () => {
  async function overdrawn(options = {}) {
    w = liabilityWorld({ dbRef, ...options }); await w.operator(); await w.deposit(50);
    const [a, b] = [w.dispute(1), w.dispute(2)]; await w.svc.sweep(); for (const x of [a, b]) await w.confirm(x);
    const other = w.build(); const at = await Promise.all([w.at(a), w.at(b)]);
    // both read the balance before either writes: what two gateways at the same moment can do
    let waiting = 0; let open; const both = new Promise(r => { open = r; });
    for (const s of [w.svc, other]) { const read = s.ledger.balanceCents.bind(s.ledger); s.ledger.balanceCents = async (id) => { const n = await read(id); if (++waiting === 2) open(); await both; return n; }; }
    await Promise.all([w.svc.recover({ ...at[0], reviewer: BEN }), other.recover({ ...at[1], reviewer: BEN })]);
    return [a, b];
  }
  it('two gateways overdraw it: the sweep flags every case of it, status and balance show it, one deposit clears it', async () => {
    const [a, b] = await overdrawn(); expect(net('OPERATOR_RESERVE')).toBe(-4998);
    w.svc = w.build(); await w.svc.sweep();
    for (const x of [a, b]) expect((await w.row(x)).attentionCodes).toEqual(['reserve_negative']);
    expect(w.svc.status().reserveNegative).toBe(1); expect(await w.svc.reserveOf(OP)).toBe(-4998);
    const writes = w.writes(); await w.svc.sweep(); expect(w.writes()).toBe(writes);
    await w.deposit(49.98, 'deposit-0002'); await w.svc.sweep();
    for (const x of [a, b]) expect(await w.row(x)).toMatchObject({ attention: null, attentionCodes: [] });
    expect(w.svc.status().reserveNegative).toBe(0);
  });
  it('one read of the balance per operator, however many cases it has; another operator is not flagged', async () => {
    const [a] = await overdrawn(); const OP2 = 'KOP-BBBBBBBBBBBBBBBB'; await w.operator({ operatorId: OP2 });
    w.svc = w.build(); await w.deposit(100, 'deposit-0003', OP2); const c = w.dispute(3, { operatorId: OP2 }); await w.svc.sweep(); await w.confirm(c); await w.recover(c);
    const read = vi.spyOn(w.svc.ledger, 'balanceCents'); await w.svc.sweep();
    expect(read.mock.calls.map(x => x[0]).sort()).toEqual([OP, OP2]);
    expect([(await w.row(a)).attention, (await w.row(c)).attention]).toEqual(['reserve_negative', null]);
  });
  it('the cases of an earlier run are not flagged (U8)', async () => {
    w = liabilityWorld({ dbRef }); await w.operator(); await w.deposit(50); const RUN = 'KSIM-3030_20261221T1300';
    const old = w.dispute(1, { runId: RUN }); await w.svc.propose(old); await w.confirm(old); await w.recover(old);
    w.db.tables.get('financial_ledger').forEach((r) => { if (r.data.transactionType === 'OPERATOR_RESERVE_DEPOSIT') r.data.amount = 1; });
    w.svc = w.build(); const writes = w.writes(); await w.svc.sweep(); expect(net('OPERATOR_RESERVE')).toBeLessThan(0); expect(w.writes()).toBe(writes);
  });
});

describe('I4: a ledger read that never answers', () => {
  it.each([['of one leg', 'getById'], ['of the balance', 'query']])('%s ends after the limit, and the same click works afterwards', async (_n, op) => {
    vi.useFakeTimers();
    const real = w.db[op]; dbRef.current = { ...w.db, [op]: (t, ...a) => (t === 'financial_ledger' ? new Promise(() => {}) : real(t, ...a)) };
    if (op === 'getById') { const r = w.row(d); await vi.advanceTimersByTimeAsync(0); await r; }
    const first = expect(op === 'query' ? w.recover(d) : w.svc.ledger.legs({ kind: 'deposit', postingKey: 'x', operatorId: OP, amountCents: 1 })).rejects.toMatchObject({ code: 'kya_store_timeout' });
    await vi.advanceTimersByTimeAsync(STORE_TIMEOUT_MS * 3); await first;
    vi.useRealTimers(); dbRef.current = w.db; expect((await w.recover(d)).status).toBe('recovered');
  });
  it('a write is not cut short: a slow one still counts once', async () => {
    vi.useFakeTimers();
    dbRef.current = { ...w.db, insert: async (t, ...a) => { if (t === 'financial_ledger') await new Promise(r => setTimeout(r, STORE_TIMEOUT_MS * 2)); return w.db.insert(t, ...a); } };
    const done = w.recover(d); await vi.advanceTimersByTimeAsync(STORE_TIMEOUT_MS * 10);
    expect((await done).status).toBe('recovered'); expect(ledger()).toHaveLength(4);
  });
});

describe('the smaller points', () => {
  it('M1: a deposit found as `exists` is audited with who made it; the ledger keeps the reviewer and the id of the key', async () => {
    w.audit.length = 0;
    expect((await w.svc.deposit({ operatorId: OP, amountUsd: 100, depositRef: 'deposit-0001', reviewer: BEN })).status).toBe('exists');
    expect(w.audit).toMatchObject([{ type: 'kya.reserve_deposited', actor: 'ben', summary: { amountUsd: 100, repeated: true, depositedBy: 'ana' } }]);
    for (const r of ledger()) expect(r.metadata).toMatchObject({ reviewerId: 'ana', keyId: HASHER.keyId });
    await w.recover(d); await w.reverse(d);
    expect([...new Set(ledger().map(r => `${r.metadata.postingKind}:${r.metadata.reviewerId}`))]).toEqual(['deposit:ana', 'recovery:ben', 'reversal:caz']);
  });
  it('M1: a half pair completed by another reviewer keeps the first one\'s name on both legs', async () => {
    const repair = breakLedger(id => id.endsWith('-C')); const deposit = (reviewer) => w.svc.deposit({ operatorId: OP, amountUsd: 7, depositRef: 'deposit-0007', reviewer });
    await expect(deposit(ANA)).rejects.toThrow('db down'); repair(); await deposit(BEN);
    expect(ledger().filter(r => r.amount === 7).map(r => r.metadata.reviewerId)).toEqual(['ana', 'ana']);
  });
  it('M3: `inputs_changed` goes when the evidence is what was confirmed again', async () => {
    w.facts[d.disputeId] = CHANGED; await w.svc.sweep(); expect((await w.row(d)).attention).toBe('inputs_changed');
    delete w.facts[d.disputeId]; await w.svc.sweep(); expect(await w.row(d)).toMatchObject({ attention: null, attentionCodes: [] });
    const writes = w.writes(); await w.svc.sweep(); expect(w.writes()).toBe(writes);
  });
  it('M4: a risk event that is not written because of the hourly limit is counted', async () => {
    w.svc.riskEvents = { liabilityAssigned: async () => 'capped' }; const e = w.dispute(2); await w.svc.sweep(); await w.confirm(e);
    expect(w.svc.status()).toMatchObject({ riskEventsCapped: 1, riskEventsFailed: 0 });
  });
  it('M5: after a stop no money is moved, also not by a call that was waiting', async () => {
    await w.recover(d); const e = w.dispute(2); await w.svc.sweep(); await w.confirm(e); const before = ledger().length;
    let open; const held = w.svc.withLock(`reserve:${OP}`, () => new Promise(r => { open = r; }));
    const waiting = w.recover(e); const refused = expect(waiting).rejects.toMatchObject({ code: 'stopped', status: 503 });
    await new Promise(r => setTimeout(r, 5)); await w.svc.stop(); open(); await held; await refused;
    for (const go of [() => w.recover(e), () => w.reverse(d), () => w.deposit(5, 'deposit-0005')]) await expect(go()).rejects.toMatchObject({ code: 'stopped', status: 503 });
    expect(ledger()).toHaveLength(before);
  });
  it('M6: cases no money can move for are looked at in turn, a limited number per sweep, and each in the end', async () => {
    const many = SLOW_PER_SWEEP * 2 + 7; w = liabilityWorld({ dbRef }); await w.operator();
    for (let i = 0; i < many; i++) { const x = w.dispute(i); w.facts[x.disputeId] = { ...OUTSIDE, codes: ['reservation_ok'], scope: 'in_scope', reservation: 'settled', compared: { ...OUTSIDE.compared, counterparty: 'same' } }; }
    await w.svc.sweep(); for (const x of w.disputes) { for (const r of [ANA, BEN]) await w.confirm(x, r, 'principal', 'override_documented'); }
    for (const x of w.disputes) w.facts[x.disputeId] = CHANGED;
    const flagged = async () => (await Promise.all(w.disputes.map(x => w.row(x)))).filter(r => r.attention === 'inputs_changed').length;
    const seen = []; for (let i = 0; i < 3; i++) { await w.svc.sweep(); seen.push(await flagged()); }
    expect(seen).toEqual([SLOW_PER_SWEEP, SLOW_PER_SWEEP * 2, many]);
  });
  it('a deposit to an operator that is still pending is refused; to a suspended one it is taken', async () => {
    await w.operator({ status: 'pending' }); await expect(w.deposit(5, 'deposit-0005')).rejects.toMatchObject({ code: 'operator_not_active' }); expect(ledger()).toHaveLength(2);
    await w.operator({ status: 'suspended' }); expect((await w.deposit(5, 'deposit-0005')).status).toBe('posted');
  });
  it('the risk event names the confirmed party, not the proposed one', async () => {
    const e = w.dispute(2); await w.svc.sweep(); expect((await w.row(e)).proposal.party).toBe('operator');
    for (const reviewer of [ANA, BEN]) await w.svc.confirm({ ...(await w.at(e)), party: 'platform', reasonCode: 'override_documented', reviewer });
    expect(w.rows('risk_events').at(-1).metadata.party).toBe('platform');
  });
  it('a first approval of an older version of the case does not count', async () => {
    const e = w.dispute(2); await w.svc.sweep(); const go = async (reviewer) => w.svc.confirm({ ...(await w.at(e)), party: 'platform', reasonCode: 'override_documented', reviewer });
    await go(ANA); const row = await w.row(e); await w.stores.liability.update({ ...row, version: row.version + 1 });
    expect((await go(BEN)).pendingSecondReview).toBe(true);
  });
});

describe('a fault at every database call', () => {
  const OPS = ['getById', 'insert', 'update', 'query'];
  /** Fails the n-th database call, before it lands or after; returns how many calls there were. */
  function fault(n, landed) {
    let k = 0; const cut = Object.fromEntries(OPS.map(op => [op, async (...a) => { const hit = ++k === n; if (hit && !landed) throw new Error('db down'); const r = await w.db[op](...a); if (hit) throw new Error('db down'); return r; }]));
    dbRef.current = { ...w.db, ...cut }; return () => { dbRef.current = w.db; return k; };
  }
  const settle = (p) => p.then(v => v, e => e);
  const RETRIES = {
    click: async (go) => { await settle(go()); await settle(go()); }, sweep: async (go) => { await w.svc.sweep(); await settle(go()); },
    restart: async (go) => { w.svc = w.build(); await w.svc.sweep(); await settle(go()); }, parallel: async (go) => { await Promise.all([settle(go()), settle(go()), w.svc.sweep()]); }
  };
  const scene = async (kind) => {
    w = liabilityWorld({ dbRef }); await w.operator(); await w.deposit(100); d = w.dispute(1); await w.svc.sweep(); await w.confirm(d);
    if (kind === 'resumed') await interrupted('C');
    if (kind === 'late') { await interrupted(''); const lost = await w.row(d); await reopen(); await w.svc.ledger.post(w.svc._posting(lost, 'recovery')); await again(); }
    if (kind === 'reversal') await w.recover(d);
    return { recovery: () => w.recover(d), resumed: () => w.recover(d), late: () => w.recover(d, CAZ), reversal: () => w.reverse(d) }[kind];
  };
  it.each(['recovery', 'resumed', 'late', 'reversal'])('%s: one pair, exact, whatever fails, on either side, and however it is tried again', async (kind) => {
    const go = await scene(kind); const count = fault(0, false); await go(); const calls = count(); let runs = 0;
    expect(calls).toBeGreaterThan(5);
    for (let n = 1; n <= calls; n++) for (const landed of [false, true]) for (const [name, retry] of Object.entries(RETRIES)) {
      const act = await scene(kind); const end = fault(n, landed); await settle(act()); end();
      const at = `${kind} call ${n} landed ${landed} ${name}`;
      expect(net('OPERATOR_RESERVE'), at).toBeGreaterThanOrEqual(0);
      await retry(act); runs++;
      expect([net('OPERATOR_RESERVE'), net('FRAUD_LOSS'), net('SETTLEMENT'), ledger().length], at).toEqual(kind === 'reversal' ? [10000, 0, -10000, 6] : [5001, 4999, -10000, 4]);
      expect(await w.row(d), at).toMatchObject({ status: kind === 'reversal' ? 'reversed' : 'recovered', attentionCodes: [] });
    }
    expect(runs).toBe(calls * 8);
  });
});

describe('the reserve ledger', () => {
  it('a row written before the key id was kept still counts', async () => {
    for (const r of ledger()) r.metadata = { source: 'kya', postingKind: 'deposit', simulated: true };
    expect(await new ReserveLedger({ getDb: () => dbRef.current, hasher: HASHER }).balanceCents(OP)).toBe(10000);
  });
});
