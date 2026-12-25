// plan K4 Task 1 (rulings 7, 8): the operator reserve postings are written only through recordWithId, under ids their writer derives.
// The generic entry points (POST /ledger/record passes the request body) can neither use nor reverse them, and are otherwise as before.
import { describe, it, expect, vi, beforeEach } from 'vitest';
const { dbRef } = vi.hoisted(() => ({ dbRef: { current: null } }));
vi.mock('../../../shared/common/database-factory.js', () => ({ getDbOps: () => dbRef.current }));
import ledgerModule, { ACCOUNT_TYPES, MANAGED_TYPES, TRANSACTION_TYPES } from '../services/ledger.js';
import { fakeQueryDb } from '../../../evaluation/shared/memory-query-db.js';

const ID = 'LED-KLG-ABCDEFGHIJKLMNOP';
const AT = '2026-12-24T12:00:00.000Z';
const DEPOSIT = { type: 'OPERATOR_RESERVE_DEPOSIT', sellerId: 'krv_x', amount: 12.34, reference: 'KLG-ABCDEFGHIJKLMNOP', metadata: { source: 'kya' } };
const EXISTING = Object.keys(TRANSACTION_TYPES).filter(t => !MANAGED_TYPES.includes(t));
let ledger;
beforeEach(() => { dbRef.current = fakeQueryDb(); ledger = new ledgerModule.FinancialLedger(); });
const rows = () => [...(dbRef.current.tables.get('financial_ledger')?.values() ?? [])].map(r => r.data);
const refused = async (call, code) => { await expect(call()).rejects.toMatchObject({ code }); expect(rows()).toEqual([]); };

describe('record() for the existing types', () => {
  it('there are 18 of them, as before', () => expect(EXISTING).toHaveLength(18));
  it.each(EXISTING)('%s: the same two rows and the same answer as before', async (type) => {
    const metadata = type === 'REVERSAL' ? { debitAccount: 'SETTLEMENT', creditAccount: 'SUSPENSE' } : { note: 'n' };
    const r = await ledger.record({ type, sellerId: 'SLR-1', amount: 5, reference: 'REF', metadata });
    const accounts = type === 'REVERSAL' ? { debit: 'SETTLEMENT', credit: 'SUSPENSE' } : TRANSACTION_TYPES[type];
    expect(r.entryId).toMatch(/^LED-[0-9A-Z]+-[0-9A-Z]{1,4}$/);
    expect(r).toEqual({ entryId: r.entryId, type, debit: { account: accounts.debit, amount: 5, entryId: `${r.entryId}-D` }, credit: { account: accounts.credit, amount: 5, entryId: `${r.entryId}-C` }, balanced: true, timestamp: r.timestamp });
    const common = { ledgerEntryGroup: r.entryId, sellerId: 'SLR-1', amount: 5, currency: 'USD', transactionType: type, description: TRANSACTION_TYPES[type].description, reference: 'REF', metadata, createdAt: r.timestamp, immutable: true };
    expect(rows()).toEqual([
      { ...common, entryId: `${r.entryId}-D`, entryType: 'DEBIT', accountType: accounts.debit },
      { ...common, entryId: `${r.entryId}-C`, entryType: 'CREDIT', accountType: accounts.credit }
    ]);
  });
  it('an entry id or a time in the argument is ignored', async () => {
    const r = await ledger.record({ type: 'ADJUSTMENT', amount: 5, entryId: ID, timestamp: '2001-01-01T00:00:00.000Z' });
    expect(r.entryId).not.toBe(ID);
    expect(rows().map(x => x.entryId)).toEqual([`${r.entryId}-D`, `${r.entryId}-C`]);
    expect(r.timestamp > '2026').toBe(true);
  });
});

describe('the reserve is out of reach of the generic entry points', () => {
  it('record() refuses the three types, also written as a JSON list', async () => {
    expect(MANAGED_TYPES).toEqual(['OPERATOR_RESERVE_DEPOSIT', 'OPERATOR_RECOVERY', 'OPERATOR_RECOVERY_REVERSAL']);
    for (const type of MANAGED_TYPES) for (const t of [type, [type]]) await refused(() => ledger.record({ type: t, sellerId: 'krv_x', amount: 1 }), 'managed_type');
  });
  it('record() refuses a REVERSAL that names the reserve as either account', async () => {
    for (const side of ['debitAccount', 'creditAccount']) for (const account of ['OPERATOR_RESERVE', ['OPERATOR_RESERVE']]) {
      await refused(() => ledger.record({ type: 'REVERSAL', sellerId: 'krv_x', amount: 1, metadata: { [side]: account } }), 'managed_type');
    }
  });
  it('reverse() refuses a reserve posting', async () => {
    await ledger.recordWithId(DEPOSIT, { entryId: ID, timestamp: AT });
    await expect(ledger.reverse(ID, 'x')).rejects.toMatchObject({ code: 'managed_type' });
    expect(rows()).toHaveLength(2);
  });
  it('reverse() still reverses any other posting', async () => {
    const { entryId } = await ledger.record({ type: 'DISPUTE_OPENED', amount: 5 });
    expect(await ledger.reverse(entryId, 'x')).toMatchObject({ type: 'REVERSAL', debit: { account: 'SETTLEMENT' }, credit: { account: 'SUSPENSE' } });
  });
});

describe('recordWithId', () => {
  it.each([
    ['OPERATOR_RESERVE_DEPOSIT', 'SETTLEMENT', 'OPERATOR_RESERVE'], ['OPERATOR_RECOVERY', 'OPERATOR_RESERVE', 'FRAUD_LOSS'], ['OPERATOR_RECOVERY_REVERSAL', 'FRAUD_LOSS', 'OPERATOR_RESERVE']
  ])('%s: one balanced pair under the given id and time; again it writes the same two rows', async (type, debit, credit) => {
    for (let i = 0; i < 2; i++) await ledger.recordWithId({ ...DEPOSIT, type }, { entryId: ID, timestamp: AT });
    expect(rows().map(r => [r.entryId, r.entryType, r.accountType, r.amount, r.createdAt])).toEqual([[`${ID}-D`, 'DEBIT', debit, 12.34, AT], [`${ID}-C`, 'CREDIT', credit, 12.34, AT]]);
    expect(await ledger.reconcile()).toMatchObject({ balanced: true, orphanedEntries: [] });
  });
  it('refuses any other type, a malformed id and a time nobody can read; nothing is written', async () => {
    for (const type of [...EXISTING, 'NOPE', undefined, ['OPERATOR_RECOVERY']]) await refused(() => ledger.recordWithId({ ...DEPOSIT, type }, { entryId: ID, timestamp: AT }), 'managed_type');
    for (const entryId of [undefined, '', 'LED-KLG-ABC', `${ID}A`, `${ID}\n`, ID.toLowerCase(), 'LED-M1ABC-XYZ1']) await refused(() => ledger.recordWithId(DEPOSIT, { entryId, timestamp: AT }), 'entry_id_invalid');
    for (const timestamp of [undefined, '', 'yesterday']) await refused(() => ledger.recordWithId(DEPOSIT, { entryId: ID, timestamp }), 'entry_id_invalid');
    await refused(() => ledger.recordWithId(DEPOSIT), 'entry_id_invalid');
  });
  it('the reserve account is listed and described', () => {
    expect(ACCOUNT_TYPES).toContain('OPERATOR_RESERVE');
    expect(ledger.getAccountTypes().find(a => a.type === 'OPERATOR_RESERVE').description).toMatch(/agent operators/);
  });
});
