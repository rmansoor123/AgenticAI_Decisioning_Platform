// Plan P3 Task 4 (R2, rulings 1, 2, 14): payments postings through the REAL FinancialLedger (its database-factory import is
// pointed at a fake query db). Balanced pairs, idempotent per (subject, kind), refused before any write on every
// adversarial money path, no identifier in ledger rows.
import { describe, it, expect, vi, beforeEach } from 'vitest';
const { dbRef } = vi.hoisted(() => ({ dbRef: { current: null } }));
vi.mock('../../../shared/common/database-factory.js', () => ({ getDbOps: () => dbRef.current }));
import ledgerModule, { ACCOUNT_TYPES, TRANSACTION_TYPES } from '../../financial-platform/services/ledger.js';
import { PaymentsLedger, PostingRefused, postingRefusal, POSTING_KINDS } from '../disputes/ledger-adapter.js';
import { postingKeyFor, POSTING_KEY_RE, disputeIdFor, DISPUTE_ID_RE, createKeyedLock } from '../disputes/ids.js';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { findPanLike } from '../../../agents/core/payment-risk/pan-guard.js';

const { FinancialLedger } = ledgerModule;
const D = disputeIdFor('PDR-TEST-000001');
let db, pl;
beforeEach(() => {
  db = fakeQueryDb();
  dbRef.current = db;
  pl = new PaymentsLedger({ getDb: () => db, ledger: new FinancialLedger(), clock: () => Date.parse('2026-12-20T12:00:00.000Z') });
});
const rows = () => [...(db.tables.get('financial_ledger')?.values() || [])].map(r => r.data);
const net = (account) => rows().filter(r => r.accountType === account).reduce((s, r) => s + (r.entryType === 'CREDIT' ? 1 : -1) * Math.round(r.amount * 100), 0);
const opened = async (cents = 4999) => (await pl.post({ kind: 'opened', ref: D, amountCents: cents, maxCents: cents, simulated: true })).record;

describe('ledger additions (ruling 2)', () => {
  it('adds FRAUD_LOSS and four balanced dispute / loss types; existing types unchanged', () => {
    expect(ACCOUNT_TYPES).toEqual(['SELLER_WALLET', 'SELLER_ESCROW', 'SELLER_RESERVE', 'PLATFORM_REVENUE', 'PLATFORM_ESCROW', 'SETTLEMENT', 'SUSPENSE', 'FRAUD_LOSS', 'OPERATOR_RESERVE']);
    expect(TRANSACTION_TYPES.DISPUTE_OPENED).toMatchObject({ debit: 'SUSPENSE', credit: 'SETTLEMENT' });
    expect(TRANSACTION_TYPES.DISPUTE_LOSS).toMatchObject({ debit: 'FRAUD_LOSS', credit: 'SUSPENSE' });
    expect(TRANSACTION_TYPES.FRAUD_WRITE_OFF).toMatchObject({ debit: 'FRAUD_LOSS', credit: 'PLATFORM_ESCROW' });
    expect(TRANSACTION_TYPES.FRAUD_REFUND).toMatchObject({ debit: 'FRAUD_LOSS', credit: 'SETTLEMENT' });
    expect(TRANSACTION_TYPES.CHARGEBACK).toMatchObject({ debit: 'SELLER_RESERVE', credit: 'SETTLEMENT' });
    expect(TRANSACTION_TYPES.REVERSAL).toMatchObject({ debit: null, credit: null });
    expect(new FinancialLedger().getAccountTypes().find(a => a.type === 'FRAUD_LOSS').description).toMatch(/loss/i);
  });
});

describe('balanced postings', () => {
  it('opened then lost: two pairs; SUSPENSE nets to zero; FRAUD_LOSS carries the loss; the ledger reconciles', async () => {
    const o = await opened();
    expect(o).toMatchObject({ kind: 'opened', status: 'posted', amountCents: 4999, postingKey: postingKeyFor('opened', D) });
    const l = await pl.post({ kind: 'lost', ref: D, amountCents: 4999, maxCents: 4999, prior: { opened: o }, simulated: true });
    expect(l.status).toBe('posted');
    expect(rows()).toHaveLength(4);
    expect(net('SUSPENSE')).toBe(0);
    expect(net('FRAUD_LOSS')).toBe(-4999);
    expect(net('SETTLEMENT')).toBe(4999);
    const rec = await new FinancialLedger().reconcile();
    expect(rec).toMatchObject({ balanced: true, orphanedEntries: [] });
  });
  it('opened then won: the reversal swaps the accounts of the opened pair (what ledger.reverse writes) and nets every account to zero', async () => {
    const o = await opened();
    const w = await pl.post({ kind: 'won', ref: D, amountCents: 4999, maxCents: 4999, prior: { opened: o }, simulated: true });
    expect(w.status).toBe('posted');
    const reversal = rows().filter(r => r.transactionType === 'REVERSAL');
    expect(reversal.map(r => [r.entryType, r.accountType]).sort()).toEqual([['CREDIT', 'SUSPENSE'], ['DEBIT', 'SETTLEMENT']]);
    expect(reversal[0].metadata).toMatchObject({ originalEntryId: o.entryId, reversalReason: 'dispute_won' });
    for (const a of ['SUSPENSE', 'SETTLEMENT']) expect(net(a)).toBe(0);
  });
  it('write-off and refund are balanced losses keyed by checkout', async () => {
    await pl.post({ kind: 'write_off', ref: 'CHK-TEST-000001', amountCents: 1000, maxCents: 4999, simulated: true });
    await pl.post({ kind: 'refund', ref: 'CHK-TEST-000002', amountCents: 2500, maxCents: 2500, simulated: true });
    expect(net('FRAUD_LOSS')).toBe(-3500);
    expect((await new FinancialLedger().reconcile()).balanced).toBe(true);
  });
});

describe('idempotency per (subject, kind) — double posting', () => {
  it('a stored posted record answers exists without touching the ledger', async () => {
    const o = await opened();
    const again = await pl.post({ kind: 'opened', ref: D, amountCents: 4999, maxCents: 4999, prior: { opened: o }, simulated: true });
    expect(again).toEqual({ status: 'exists', record: o });
    expect(rows()).toHaveLength(2);
  });
  it('a crash after the write (no stored record) adopts the pair found by reference instead of writing a second one', async () => {
    const o = await opened();
    const again = await pl.post({ kind: 'opened', ref: D, amountCents: 4999, maxCents: 4999, prior: {}, simulated: true });
    expect(again.status).toBe('exists');
    expect(again.record).toMatchObject({ status: 'posted', entryId: o.entryId, amountCents: 4999 });
    expect(rows()).toHaveLength(2);
    expect(pl.status().adopted).toBe(1);
  });
  // Fix round 1 (review I1): crash recovery adopts a pair only when it is exactly the pair this posting would have written.
  it('adopts a matching won pair (type, swapped accounts, source, kind, simulated, amount, original group)', async () => {
    const o = await opened();
    const w = (await pl.post({ kind: 'won', ref: D, amountCents: 4999, maxCents: 4999, prior: { opened: o }, simulated: true })).record;
    const again = await pl.post({ kind: 'won', ref: D, amountCents: 4999, maxCents: 4999, prior: { opened: o }, simulated: true });
    expect(again.status).toBe('exists');
    expect(again.record).toMatchObject({ status: 'posted', entryId: w.entryId, amountCents: 4999 });
    expect(rows()).toHaveLength(4);
  });
  it('a foreign pair under the posting key (as the open /loan/service route writes it) is refused, never adopted', async () => {
    await new FinancialLedger().record({ type: 'LOAN_REPAYMENT', amount: 0.01, reference: postingKeyFor('opened', D) });
    await expect(pl.post({ kind: 'opened', ref: D, amountCents: 4999, maxCents: 4999, simulated: true })).rejects.toMatchObject({ name: 'PostingRefused', code: 'key_conflict' });
    expect(rows()).toHaveLength(2);
    expect(net('SUSPENSE')).toBe(0);
    expect(pl.status()).toMatchObject({ adopted: 0, refused: 1, posted: 0 });
  });
  const tamper = (fn) => async () => { for (const r of rows()) { fn(r); await db.insert('financial_ledger', 'entry_id', r.entryId, r); } };
  it.each([
    ['amount', tamper(r => { r.amount = 0.01; })],
    ['transaction type', tamper(r => { r.transactionType = 'DISPUTE_LOSS'; })],
    ['accounts', tamper(r => { r.accountType = r.entryType === 'DEBIT' ? 'SELLER_WALLET' : 'SELLER_ESCROW'; })],
    ['source', tamper(r => { r.metadata = { ...r.metadata, source: 'loans' }; })],
    ['posting kind', tamper(r => { r.metadata = { ...r.metadata, postingKind: 'refund' }; })],
    ['simulated flag', tamper(r => { r.metadata = { ...r.metadata, simulated: false }; })]
  ])('a pair whose %s differs is refused (key_conflict), never adopted or re-posted', async (_n, mutate) => {
    await opened();
    await mutate();
    await expect(pl.post({ kind: 'opened', ref: D, amountCents: 4999, maxCents: 4999, simulated: true })).rejects.toMatchObject({ code: 'key_conflict' });
    expect(rows()).toHaveLength(2);
    expect(pl.status().adopted).toBe(0);
  });
  it('a retry with another amount than the pair on file is refused (key_conflict), never answered exists', async () => {
    await pl.post({ kind: 'write_off', ref: 'CHK-TEST-000009', amountCents: 1000, maxCents: 4999, simulated: true });
    await expect(pl.post({ kind: 'write_off', ref: 'CHK-TEST-000009', amountCents: 2000, maxCents: 4999, simulated: true })).rejects.toMatchObject({ code: 'key_conflict' });
    expect(rows()).toHaveLength(2);
  });
  it('a won pair reversing another group than the stored opened is refused (key_conflict)', async () => {
    const o = await opened();
    await pl.post({ kind: 'won', ref: D, amountCents: 4999, maxCents: 4999, prior: { opened: o }, simulated: true });
    await expect(pl.post({ kind: 'won', ref: D, amountCents: 4999, maxCents: 4999, prior: { opened: { ...o, entryId: 'LED-OTHER' } }, simulated: true })).rejects.toMatchObject({ code: 'key_conflict' });
    expect(rows()).toHaveLength(4);
  });
  it('a half-written pair (partial ledger write) is imbalanced and never re-posted', async () => {
    let n = 0;
    const real = db.insert;
    db.insert = async (t, ...a) => { if (t === 'financial_ledger' && ++n === 2) throw new Error('connection lost'); return real(t, ...a); };
    await expect(opened()).rejects.toThrow(/partial write/);
    db.insert = real;
    expect(rows()).toHaveLength(1);
    const retry = await pl.post({ kind: 'opened', ref: D, amountCents: 4999, maxCents: 4999, simulated: true });
    expect(retry.status).toBe('imbalanced');
    expect(retry.record).toMatchObject({ status: 'imbalanced', entryId: null });
    expect(rows()).toHaveLength(1);
  });
});

describe('adversarial money paths are refused before any ledger write', () => {
  it.each([
    ['negative', { amountCents: -100 }, 'amount_invalid'],
    ['zero', { amountCents: 0 }, 'amount_invalid'],
    ['fractional cents', { amountCents: 10.5 }, 'amount_invalid'],
    ['NaN', { amountCents: NaN }, 'amount_invalid'],
    ['Infinity', { amountCents: Infinity }, 'amount_invalid'],
    ['a string', { amountCents: '4999' }, 'amount_invalid'],
    ['over the maximum', { amountCents: 5000, maxCents: 4999 }, 'over_amount'],
    ['no maximum', { maxCents: 0 }, 'max_invalid'],
    ['unknown kind', { kind: 'bonus' }, 'unknown_kind']
  ])('%s', async (_n, over, code) => {
    await expect(pl.post({ kind: 'opened', ref: D, amountCents: 4999, maxCents: 4999, simulated: true, ...over })).rejects.toMatchObject({ name: 'PostingRefused', code });
    expect(rows()).toHaveLength(0);
    expect(pl.status().refused).toBe(1);
  });
  it('terminal postings need a posted opened; posting after a reversal or a second terminal posting is refused; the reversal amount is exact', async () => {
    await expect(pl.post({ kind: 'lost', ref: D, amountCents: 4999, maxCents: 4999, prior: {}, simulated: true })).rejects.toMatchObject({ code: 'opened_not_posted' });
    const o = await opened();
    const won = (await pl.post({ kind: 'won', ref: D, amountCents: 4999, maxCents: 4999, prior: { opened: o }, simulated: true })).record;
    for (const kind of ['lost', 'accepted']) await expect(pl.post({ kind, ref: D, amountCents: 4999, maxCents: 4999, prior: { opened: o, won }, simulated: true })).rejects.toMatchObject({ code: 'already_reversed' });
    const lost = { kind: 'lost', postingKey: postingKeyFor('lost', D), status: 'pending', amountCents: 4999 };
    await expect(pl.post({ kind: 'won', ref: D, amountCents: 4999, maxCents: 4999, prior: { opened: o, lost }, simulated: true })).rejects.toMatchObject({ code: 'already_terminal' });
    await expect(pl.post({ kind: 'accepted', ref: D, amountCents: 4999, maxCents: 4999, prior: { opened: o, lost }, simulated: true })).rejects.toMatchObject({ code: 'already_terminal' });
    expect(postingRefusal({ kind: 'won', amountCents: 4000, maxCents: 4999, prior: { opened: o } })).toBe('reversal_mismatch');
    expect(postingRefusal({ kind: 'lost', amountCents: 4999, maxCents: 4999, prior: { opened: o, won: { status: 'refused' } } })).toBeNull();
    expect(rows()).toHaveLength(4);   // opened + won only
  });
  it('refuses an empty subject reference', async () => {
    await expect(pl.post({ kind: 'opened', ref: '', amountCents: 1, maxCents: 1, simulated: true })).rejects.toMatchObject({ code: 'ref_invalid' });
  });
});

describe('ledger rows carry no identifier (the ledger read routes are open)', () => {
  it('reference = opaque posting key; metadata = source, kind, simulated (+ reversal fields); subject PLATFORM', async () => {
    const o = await opened();
    await pl.post({ kind: 'won', ref: D, amountCents: 4999, maxCents: 4999, prior: { opened: o }, simulated: true });
    for (const r of rows()) {
      expect(r.reference).toMatch(POSTING_KEY_RE);
      expect(r.sellerId).toBe('PLATFORM');
      expect(Object.keys(r.metadata).sort()).toEqual(r.transactionType === 'REVERSAL'
        ? ['creditAccount', 'debitAccount', 'originalEntryId', 'postingKind', 'reversalReason', 'simulated', 'source']
        : ['postingKind', 'simulated', 'source']);
      expect(r.metadata.source).toBe('payments');
    }
    const text = JSON.stringify(rows());
    expect(text).not.toMatch(/CHK-|PDS-|PDR-|PSIM-|BYR-|SLR-|ctok_|cfp_|adr_|dvk_|ipk_/);
    expect(findPanLike(rows())).toBeNull();
  });
  it('ids are digit-free and deterministic; the keyed lock serialises per key', async () => {
    expect(D).toMatch(DISPUTE_ID_RE);
    expect(postingKeyFor('opened', D)).toBe(postingKeyFor('opened', D));
    expect(postingKeyFor('opened', D)).not.toBe(postingKeyFor('won', D));
    expect(Object.keys(POSTING_KINDS)).toEqual(['opened', 'won', 'lost', 'accepted', 'write_off', 'refund']);
    const withLock = createKeyedLock();
    const order = [];
    await Promise.all([
      withLock('a', async () => { order.push('a1'); await new Promise(r => setTimeout(r, 5)); order.push('a1-end'); }),
      withLock('a', async () => { order.push('a2'); }),
      withLock('b', async () => { order.push('b1'); })
    ]);
    expect(order.indexOf('a2')).toBeGreaterThan(order.indexOf('a1-end'));
    expect(order.indexOf('b1')).toBeLessThan(order.indexOf('a1-end'));
  });
});

describe('run cleanup removes a run ledger rows by posting key', () => {
  it('counts and deletes the ledger rows of the run disputes; refuses a row that is not a simulated payments row', async () => {
    const { countRunRows, cleanupRun } = await import('../simulator/cleanup.js');
    const o = await opened();
    await db.insert('pay_disputes', 'dispute_id', D, { disputeId: D, runId: 'PSIM-L', simulated: true, postings: { opened: o } });
    expect(await countRunRows({ getDb: () => db, runId: 'PSIM-L' })).toMatchObject({ pay_disputes: 1, financial_ledger: 2 });
    expect(await cleanupRun({ getDb: () => db, runId: 'PSIM-L' })).toMatchObject({ pay_disputes: 1, financial_ledger: 2 });
    expect(rows()).toHaveLength(0);
    const o2 = await opened();
    await db.insert('pay_disputes', 'dispute_id', D, { disputeId: D, runId: 'PSIM-M', simulated: true, postings: { opened: o2 } });
    const tampered = rows()[0];
    await db.insert('financial_ledger', 'entry_id', tampered.entryId, { ...tampered, metadata: { ...tampered.metadata, simulated: false } });
    await expect(cleanupRun({ getDb: () => db, runId: 'PSIM-M' })).rejects.toMatchObject({ code: 'not_simulated' });
    expect(rows()).toHaveLength(2);
  });
});
