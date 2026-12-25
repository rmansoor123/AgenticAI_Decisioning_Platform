// backend/services/kya/__tests__/liability-cleanup.test.js — plan K4 Task 4: the cleanup of a run finds its reserve postings, which name no run, by
// the keyed hash of its operators, deletes them first, and stops before any delete when a row there is not a simulated one of KYA's.
import { describe, it, expect, beforeEach, vi } from 'vitest';
const dbRef = vi.hoisted(() => ({ current: null }));
vi.mock('../../../shared/common/database-factory.js', () => ({ getDbOps: () => dbRef.current }));
const { liabilityWorld, HASHER, OP } = await import('./helpers/liability-world.js');
const { cleanupRun, countRunRows } = await import('../simulator/cleanup.js');

const [RUN, OTHER] = ['KSIM-41_20261224T1200', 'KSIM-42_20261224T1200'];
const OP2 = 'KOP-BBBBBBBBBBBBBBBB';
const REAL = 'KOP-CCCCCCCCCCCCCCCC';
let w;
const clean = (over = {}) => cleanupRun({ getDb: () => dbRef.current, runId: RUN, hasher: HASHER, ...over });
const ledger = () => w.rows('financial_ledger');
const of = (operatorId) => ledger().filter(r => r.sellerId === HASHER.hash('reserve', operatorId));
const deletes = () => w.db.calls.filter(c => c.op === 'delete');
beforeEach(async () => {
  w = liabilityWorld({ dbRef });
  await w.operator({ runId: RUN }); await w.operator({ operatorId: OP2, runId: OTHER }); await w.operator({ operatorId: REAL, simulated: false });
  for (const [i, op] of [OP, OP2, REAL].entries()) await w.deposit(100 + i, `deposit-000${i}`, op);
  const d = w.dispute(1, { runId: RUN }); await w.svc.propose(d); await w.confirm(d); await w.recover(d); await w.reverse(d);
  await w.svc.propose(w.dispute(2, { runId: OTHER, operatorId: OP2 })); await w.svc.propose(w.dispute(3, { operatorId: REAL }));
});

describe('cleanup of a run with liability cases', () => {
  it('its case, its postings of every kind and its risk event go; another run, a real operator and live rows stay', async () => {
    const others = [...of(OP2), ...of(REAL)]; expect([of(OP).length, others.length]).toEqual([6, 4]);
    expect(await clean()).toMatchObject({ financial_ledger: 6, kya_liability: 1, kya_operators: 1, risk_events: 1 });
    expect(ledger()).toEqual(others);
    expect(w.rows('kya_liability').map(r => r.runId)).toEqual([OTHER, null]);
    expect(w.rows('kya_operators').map(r => r.operatorId)).toEqual([OP2, REAL]);
    expect(Object.values(await countRunRows({ getDb: () => w.db, runId: RUN })).every(n => n === 0)).toBe(true);
  });
  it('the postings go first, then the cases, the operators last: a cleanup that breaks half way finds the rest again', async () => {
    await clean();
    const order = [...new Set(deletes().map(c => c.table))];
    expect([order[0], order[1], order.at(-1)]).toEqual(['financial_ledger', 'kya_liability', 'kya_operators']);
  });
  it('broken after three postings: the next call deletes what is left', async () => {
    let n = 0; const { db } = w; dbRef.current = { ...db, delete: async (...a) => { if (++n > 3) throw new Error('down'); return db.delete(...a); } };
    await expect(clean()).rejects.toThrow('down'); expect(of(OP)).toHaveLength(3);
    dbRef.current = db; expect(await clean()).toMatchObject({ financial_ledger: 3, kya_operators: 1 });
    expect(of(OP)).toEqual([]);
  });
  it.each([
    ['a real one', { metadata: { source: 'kya', simulated: false } }], ['one without the mark', { metadata: { source: 'kya' } }], ['one of another source', { metadata: { source: 'payments', simulated: true } }], ['one without metadata', { metadata: undefined }], ['one of another type', { transactionType: 'PAYOUT' }]
  ])('%s under an operator\'s hash stops it before anything is deleted', async (_n, change) => {
    await w.db.insert('financial_ledger', 'entry_id', 'LED-foreign', { ...of(OP)[0], entryId: 'LED-foreign', ...change });
    await expect(clean()).rejects.toMatchObject({ code: 'foreign_row' });
    expect(deletes()).toEqual([]);
  });
  it('without the hasher it stops as long as there is any reserve posting, and works when there is none', async () => {
    await expect(clean({ hasher: null })).rejects.toMatchObject({ code: 'hasher_missing' });
    expect(deletes()).toEqual([]);
    w.db.tables.get('financial_ledger').clear();
    expect(await clean({ hasher: null })).toMatchObject({ kya_liability: 1 });
  });
  it('a posting that survives its delete is reported, and the operators are still there', async () => {
    const { db } = w; dbRef.current = { ...db, delete: async (t, ...a) => (t === 'financial_ledger' ? undefined : db.delete(t, ...a)) };
    await expect(clean()).rejects.toMatchObject({ code: 'cleanup_stuck' });
    expect(w.rows('kya_operators')).toHaveLength(3);
  });
  it('without migration 033, or without the ledger, there is nothing of it; another failure of the ledger stops it', async () => {
    const { db } = w; const failing = (table, err) => { dbRef.current = { ...db, query: async (t, ...a) => { if (t === table) throw err; return db.query(t, ...a); } }; };
    failing('financial_ledger', Object.assign(new Error('down'), { code: 'ECONNREFUSED' }));
    await expect(clean()).rejects.toMatchObject({ code: 'ECONNREFUSED' }); expect(deletes()).toEqual([]);
    failing('kya_liability', Object.assign(new Error('relation "kya_liability" does not exist'), { code: '42P01' }));
    expect(await clean()).toMatchObject({ kya_liability: 0, financial_ledger: 6 });
    failing('financial_ledger', Object.assign(new Error('relation "financial_ledger" does not exist'), { code: '42P01' }));
    expect(await clean({ runId: OTHER })).not.toHaveProperty('financial_ledger');
  });
});
