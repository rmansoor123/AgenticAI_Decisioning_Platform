// backend/services/kya/__tests__/reserve-ledger.test.js — plan K4 Task 1 (rulings 7, 9, 11, 14, 15), through the real FinancialLedger:
// a posting lands once whatever is repeated or half written, a row it did not write stops it, and the balance fails closed.
import { describe, it, expect, vi, beforeEach } from 'vitest';
const { dbRef } = vi.hoisted(() => ({ dbRef: { current: null } }));
vi.mock('../../../shared/common/database-factory.js', () => ({ getDbOps: () => dbRef.current }));
import ledgerModule from '../../financial-platform/services/ledger.js';
import { fakeQueryDb } from '../../../evaluation/shared/memory-query-db.js';
import { createKeyedHasher } from '../../../agents/core/agent-identity/hashing.js';
import { ReserveLedger, centsOf, postingKeyFor, MAX_POSTING_CENTS } from '../liability/reserve-ledger.js';

const T0 = '2026-12-24T12:00:00.000Z';
const [OP, OTHER] = ['KOP-AAAAAAAAAAAAAAAA', 'KOP-BBBBBBBBBBBBBBBB'];
let db, now, reserve;
beforeEach(() => {
  db = fakeQueryDb(); dbRef.current = db; now = Date.parse(T0);
  reserve = new ReserveLedger({ getDb: () => db, hasher: createKeyedHasher('ab'.repeat(32)), ledger: new ledgerModule.FinancialLedger(), clock: () => now });
});
const posting = (kind, amountCents = 4999, ref = '1', over = {}) => ({ kind, postingKey: postingKeyFor(kind, OP, ref), operatorId: OP, amountCents, simulated: true, ...over });
const table = () => db.tables.get('financial_ledger') ?? new Map();
const rows = () => [...table().values()].map(r => r.data);
const idOf = (p, side) => `LED-${p.postingKey}-${side}`;
const lose = (p, side) => table().delete(idOf(p, side));
const inserts = () => db.calls.filter(c => c.op === 'insert').length;

describe('post', () => {
  it.each([['deposit', 'SETTLEMENT', 'OPERATOR_RESERVE'], ['recovery', 'OPERATOR_RESERVE', 'FRAUD_LOSS'], ['reversal', 'FRAUD_LOSS', 'OPERATOR_RESERVE']])('%s: one balanced pair; posted again it exists', async (kind, debit, credit) => {
    const p = posting(kind);
    const entryIds = [idOf(p, 'D'), idOf(p, 'C')];
    expect(await reserve.post(p)).toEqual({ status: 'posted', entryIds, reviewerId: null });
    now += 60000;
    expect(await reserve.post(p)).toEqual({ status: 'exists', entryIds, reviewerId: null });
    expect(rows().map(r => [r.entryId, r.entryType, r.accountType, r.amount, r.createdAt])).toEqual([[entryIds[0], 'DEBIT', debit, 49.99, T0], [entryIds[1], 'CREDIT', credit, 49.99, T0]]);
    expect(await new ledgerModule.FinancialLedger().reconcile()).toMatchObject({ balanced: true, orphanedEntries: [] });
  });
  it('two at the same moment write the same two rows', async () => {
    db = fakeQueryDb({ slow: true }); dbRef.current = db;
    await Promise.all([reserve.post(posting('deposit')), reserve.post(posting('deposit'))]);
    expect(rows()).toHaveLength(2);
    expect(await reserve.balanceCents(OP)).toBe(4999);
  });
  it.each(['D', 'C'])('only leg %s is left: the other is added, with its time', async (kept) => {
    const p = posting('recovery');
    await reserve.post(p);
    lose(p, kept === 'D' ? 'C' : 'D');
    now += 3600000;
    expect((await reserve.post(p)).status).toBe('completed');
    expect(rows()).toHaveLength(2);
    expect(rows().map(r => r.createdAt)).toEqual([T0, T0]);
  });
  const CHANGES = {
    amount: 50, accountType: 'SUSPENSE', entryType: 'OTHER', transactionType: 'REVERSAL', sellerId: 'krv_other', reference: 'KLG-OTHER', currency: 'EUR', ledgerEntryGroup: 'LED-OTHER',
    'metadata.source': 'payments', 'metadata.simulated': false
  };
  it.each(Object.keys(CHANGES).flatMap(f => [['D', f], ['C', f]]))('leg %s with another %s is a conflict and nothing is written, with or without the other leg', async (side, name) => {
    const p = posting('deposit');
    await reserve.post(p);
    const row = table().get(idOf(p, side)).data;
    const [head, inner] = name.split('.');
    row[head] = inner ? { ...row[head], [inner]: CHANGES[name] } : CHANGES[name];
    const before = structuredClone(rows()); const n = inserts();
    await expect(reserve.post(p)).rejects.toMatchObject({ code: 'posting_conflict', status: 409 });
    expect(rows()).toEqual(before);
    lose(p, side === 'D' ? 'C' : 'D');
    await expect(reserve.post(p)).rejects.toMatchObject({ code: 'posting_conflict' });
    expect(rows()).toHaveLength(1);
    expect(inserts()).toBe(n);
  });
  it('the same key with another amount, operator or simulated flag is a conflict', async () => {
    await reserve.post(posting('deposit'));
    for (const over of [{ amountCents: 5000 }, { operatorId: OTHER }, { simulated: false }]) await expect(reserve.post(posting('deposit', 4999, '1', over)), JSON.stringify(over)).rejects.toMatchObject({ code: 'posting_conflict' });
    expect(rows()).toHaveLength(2);
  });
  it('the same key with two amounts at once: never two answers that both say posted', async () => {
    db = fakeQueryDb({ slow: true }); dbRef.current = db;
    const r = await Promise.allSettled([reserve.post(posting('deposit', 4999)), reserve.post(posting('deposit', 5000))]);
    expect(r.filter(x => x.status === 'fulfilled').length).toBeLessThan(2);
    expect(r.filter(x => x.status === 'rejected').map(x => x.reason.code)).toContain('posting_conflict');
  });
  it('a leg that is not there after the write is no posting', async () => {
    const lossy = { ...db, insert: async (t, pk, id, row) => (id.endsWith('-C') ? undefined : db.insert(t, pk, id, row)) };
    dbRef.current = lossy; reserve.getDb = () => lossy;
    await expect(reserve.post(posting('deposit'))).rejects.toMatchObject({ code: 'posting_conflict', status: 409 });
  });
  it('an unknown kind, an amount outside whole cents up to the limit, or no operator is refused before any read', async () => {
    for (const p of [posting('withdrawal'), posting('constructor'), ...[0, -1, 1.5, NaN, '100', MAX_POSTING_CENTS + 1].map(c => posting('deposit', c)), posting('deposit', 1, '1', { operatorId: '' }), posting('deposit', 1, '1', { operatorId: null })]) {
      await expect(reserve.post(p), JSON.stringify(p)).rejects.toMatchObject({ code: 'posting_invalid', status: 422 });
    }
    expect(db.calls).toEqual([]);
  });
  it('no id of an operator, dispute or checkout is in a row, only the opaque subject', async () => {
    await reserve.post(posting('deposit'));
    expect(rows()[0].sellerId).toMatch(/^krv_[a-p]{32}$/);
    expect(JSON.stringify(rows())).not.toMatch(/KOP-|PDS-|CHK-|KLB-/);
  });
  it('posting keys: the same parts give the same key, another part or kind another one', () => {
    expect(postingKeyFor('recovery', 'KLB-A', '1')).toMatch(/^KLG-[A-P]{16}$/);
    expect(postingKeyFor('recovery', 'KLB-A', '1')).toBe(postingKeyFor('recovery', 'KLB-A', '1'));
    expect(new Set([['recovery', 'KLB-A', '1'], ['recovery', 'KLB-A', '2'], ['reversal', 'KLB-A', '1'], ['recovery', 'KLB-B', '1']].map(a => postingKeyFor(...a))).size).toBe(4);
  });
});

describe('balanceCents', () => {
  it('deposits and reversals add, recoveries take; another operator does not count', async () => {
    for (const p of [posting('deposit', 10000), posting('recovery', 4999), posting('reversal', 4999), posting('recovery', 1, '2'), posting('deposit', 777, '9', { operatorId: OTHER, postingKey: postingKeyFor('deposit', OTHER, '9') })]) await reserve.post(p);
    expect([await reserve.balanceCents(OP), await reserve.balanceCents(OTHER), await reserve.balanceCents('KOP-CCCCCCCCCCCCCCCC')]).toEqual([9999, 777, 0]);
  });
  it('what a crash leaves (the debit is written first): a deposit or reversal does not add yet, a recovery counts in full', async () => {
    await reserve.post(posting('deposit', 10000));
    for (const [kind, expected] of [['deposit', 10000], ['reversal', 10000], ['recovery', 5001]]) {
      const p = posting(kind, 4999, 'half');
      await reserve.post(p); lose(p, 'C');
      expect(await reserve.balanceCents(OP), kind).toBe(expected);
      lose(p, 'D');
    }
  });
  it.each(['deposit', 'reversal'])('a credit of a %s needs exactly one opposite leg of its type and amount', async (kind) => {
    const p = posting(kind);
    const unreadable = async (name) => { await expect(reserve.balanceCents(OP), name).rejects.toMatchObject({ code: 'reserve_unreadable' }); table().clear(); };
    await reserve.post(p); lose(p, 'D'); await unreadable('none');
    for (const change of [{ amount: 1 }, { transactionType: 'OPERATOR_RECOVERY' }, { entryType: 'CREDIT' }, { accountType: 'SUSPENSE' }, { currency: 'EUR' }, { metadata: { source: 'payments' } }]) {
      await reserve.post(p); Object.assign(table().get(idOf(p, 'D')).data, change); await unreadable(JSON.stringify(change));
    }
    for (const side of ['D', 'C']) {   // two credits for one debit, or two debits for one credit
      await reserve.post(p); await db.insert('financial_ledger', 'entry_id', 'LED-X', { ...table().get(idOf(p, side)).data, entryId: 'LED-X' }); await unreadable(`two ${side}`);
    }
  });
  it.each([['deposit', 'C', 'DEBIT'], ['recovery', 'D', 'CREDIT'], ['reversal', 'C', 'DEBIT'], ['deposit', 'C', 'debit']])('a %s on the wrong side of the account stops the caller', async (kind, side, entryType) => {
    const p = posting(kind);
    await reserve.post(p); table().get(idOf(p, side)).data.entryType = entryType;
    await expect(reserve.balanceCents(OP)).rejects.toMatchObject({ code: 'reserve_unreadable', status: 409 });
  });
  it('a row on the account that this module did not write, or an amount that is no whole cent, stops the caller', async () => {
    const p = posting('deposit', 10000);
    for (const change of [{ amount: 0.001 }, { amount: '100' }, { currency: 'EUR' }, { transactionType: 'REVERSAL' }, { metadata: { source: 'payments' } }, { metadata: null }]) {
      await reserve.post(p);
      Object.assign(table().get(idOf(p, 'C')).data, change);
      await expect(reserve.balanceCents(OP), JSON.stringify(change)).rejects.toMatchObject({ code: 'reserve_unreadable', status: 409 });
      table().clear();
    }
  });
  it('reads every row', async () => {
    for (let i = 0; i < 1250; i++) await reserve.post(posting('deposit', 1, `d${i}`));
    expect(rows()).toHaveLength(2500);
    expect(await reserve.balanceCents(OP)).toBe(1250);
  });
});

describe('centsOf', () => {
  it('whole cents exactly, anything else null', () => {
    expect([0.01, 0.29, 1.1, 4.35, 100000].map(centsOf)).toEqual([1, 29, 110, 435, 10000000]);
    expect([0.001, 1.005, 0, -1, NaN, Infinity, '1', null, undefined, 100000.01].map(centsOf)).toEqual(Array(10).fill(null));
  });
});
