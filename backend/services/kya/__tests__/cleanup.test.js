// plan K1 Task 12 (R9, R13): cleanup by runId deletes exactly the run's kya_* rows; other runs survive; anything doubtful
// stops it before the first delete.
import { describe, it, expect } from 'vitest';
import { fakeQueryDb } from '../../../evaluation/shared/memory-query-db.js';
import { cleanupRun, countRunRows, RUN_TABLES } from '../simulator/cleanup.js';
import { KYA_TABLES } from '../tables.js';

const seed = (db, runId, simulated = true, tag = runId) => Promise.all(RUN_TABLES.map(([t, pk, idf], i) => db.insert(t, pk, `${tag}-${i}`, { [idf]: `${tag}-${i}`, runId, simulated })));
const rowsIn = (db) => RUN_TABLES.map(([t]) => db.tables.get(t)?.size ?? 0);
const deletes = (db) => db.calls.filter(c => c.op === 'delete').length;
describe('KYA cleanup by runId', () => {
  it('covers all seven tables and only the run', async () => {
    expect(RUN_TABLES.map(r => r[0]).sort()).toEqual(Object.keys(KYA_TABLES).sort());
    const db = fakeQueryDb();
    await seed(db, 'KSIM-1_20261221T1200'); await seed(db, 'KSIM-3030_20261221T1300');
    await db.insert('pay_checkouts', 'checkout_id', 'CHK-1', { checkoutId: 'CHK-1', runId: 'KSIM-1_20261221T1200', simulated: true });
    const del = await cleanupRun({ getDb: () => db, runId: 'KSIM-1_20261221T1200' });
    expect(Object.values(del)).toEqual(Array(7).fill(1));
    expect(Object.values(await countRunRows({ getDb: () => db, runId: 'KSIM-1_20261221T1200' }))).toEqual(Array(7).fill(0));
    expect(Object.values(await countRunRows({ getDb: () => db, runId: 'KSIM-3030_20261221T1300' }))).toEqual(Array(7).fill(1));
    expect(await db.getById('pay_checkouts', 'checkout_id', 'CHK-1')).not.toBeNull();   // never a non-KYA table
  });
  it('refuses a run carrying a non-simulated row, deleting nothing', async () => {
    const db = fakeQueryDb();
    await seed(db, 'KSIM-2_20261221T1200');
    await db.insert('kya_operators', 'operator_id', 'real', { operatorId: 'real', runId: 'KSIM-2_20261221T1200', simulated: false });
    await expect(cleanupRun({ getDb: () => db, runId: 'KSIM-2_20261221T1200' })).rejects.toMatchObject({ code: 'not_simulated' });
    expect((await countRunRows({ getDb: () => db, runId: 'KSIM-2_20261221T1200' })).kya_operators).toBe(2);
    await expect(cleanupRun({ getDb: () => db, runId: 'bad id' })).rejects.toMatchObject({ code: 'run_id_invalid' });
  });
  it('only a full simulator run id: no prefix, wildcard, empty value or anything that merely turns into one', async () => {
    const db = fakeQueryDb();
    for (const runId of ['KSIM-1_20261221T1200', 'null', 'undefined', 'KSIM-', '%']) await seed(db, runId);
    await seed(db, null, false, 'untagged');
    const before = rowsIn(db);
    for (const runId of [undefined, null, '', ' ', '%', 'null', 'undefined', 'KSIM-', 'KSIM-1', 'KSIM-1_', 'KSIM-1_20261221T120', 'KSIM-1_20261221T1200 ', 'KSIM-1_20261221T1200\n', 'KEVAL-9311', ['KSIM-1_20261221T1200'], { toString: () => 'KSIM-1_20261221T1200' }]) {
      await expect(cleanupRun({ getDb: () => db, runId }), String(runId)).rejects.toMatchObject({ code: 'run_id_invalid' });
      await expect(countRunRows({ getDb: () => db, runId })).rejects.toMatchObject({ code: 'run_id_invalid' });
    }
    expect(rowsIn(db)).toEqual(before);
    await cleanupRun({ getDb: () => db, runId: 'KSIM-1_20261221T1200' });
    expect(rowsIn(db)).toEqual(before.map(n => n - 1));   // the rows without a run, and those of similar ids, are still there
  });
  it.each(['KSIM-3030_20261221T1300', 'KSIM-3031_20261221T1300'])('the kept run %s needs includeKept, given as true', async (runId) => {
    const db = fakeQueryDb();
    await seed(db, runId);
    for (const includeKept of [undefined, false, 'false', 1]) await expect(cleanupRun({ getDb: () => db, runId, includeKept })).rejects.toMatchObject({ code: 'run_kept' });
    expect(deletes(db)).toBe(0);
    expect(Object.values(await cleanupRun({ getDb: () => db, runId, includeKept: true }))).toEqual(Array(7).fill(1));
  });
  it('a row whose id names another row, or none, stops it before anything is deleted', async () => {
    const runId = 'KSIM-4_20261221T1200';
    for (const agentId of ['other', undefined, '']) {
      const db = fakeQueryDb();
      await seed(db, runId);
      await db.insert('kya_agents', 'agent_id', 'other', { agentId: 'other', runId: 'KSIM-5_20261221T1200', simulated: true });
      await db.insert('kya_agents', 'agent_id', 'x', { agentId, runId, simulated: true });
      await expect(cleanupRun({ getDb: () => db, runId })).rejects.toMatchObject({ code: 'row_id_mismatch' });
      expect(deletes(db)).toBe(0);
    }
  });
  it('a row without `simulated` counts as real: nothing is deleted', async () => {
    const runId = 'KSIM-7_20261221T1200';
    for (const simulated of [undefined, null, 'true', 1]) {
      const db = fakeQueryDb();
      await seed(db, runId);
      await db.insert('kya_mandates', 'mandate_id', 'm', { mandateId: 'm', runId, ...(simulated === undefined ? {} : { simulated }) });
      await expect(cleanupRun({ getDb: () => db, runId }), String(simulated)).rejects.toMatchObject({ code: 'not_simulated' });
      expect(deletes(db)).toBe(0);
    }
  });
  it('the row that a delete would hit must itself be simulated and of the run', async () => {
    const runId = 'KSIM-8_20261221T1200';
    for (const change of [{ simulated: false }, { simulated: undefined }, { runId: null }, { runId: 'KSIM-9_20261221T1200' }]) {
      const db = fakeQueryDb();
      await seed(db, runId);
      const other = { ...db, getById: async (t, pk, id) => { const row = await db.getById(t, pk, id); return t === 'kya_agents' ? { data: { ...row.data, ...change } } : row; } };
      await expect(cleanupRun({ getDb: () => other, runId })).rejects.toMatchObject({ code: 'row_id_mismatch' });
      expect(deletes(db)).toBe(0);
    }
  });
  it('a database that answers with a row of another run stops the cleanup and the count: nothing is deleted', async () => {
    const runId = 'KSIM-1_20261221T1200';
    for (const foreign of ['KSIM-11_20261221T1200', null]) {
      const db = fakeQueryDb();
      await seed(db, runId);
      const row = { data: { requestId: 'foreign', runId: foreign, simulated: true } };
      await db.insert('kya_requests', 'request_id', 'foreign', row.data);
      const wrong = { ...db, query: async (t, ...rest) => [...await db.query(t, ...rest), ...(t === 'kya_requests' ? [row] : [])] };
      await expect(cleanupRun({ getDb: () => wrong, runId })).rejects.toMatchObject({ code: 'foreign_row' });
      await expect(countRunRows({ getDb: () => wrong, runId })).rejects.toMatchObject({ code: 'foreign_row' });
      expect(deletes(db)).toBe(0);
    }
  });
  it('a row that survives its delete is reported', async () => {
    const db = fakeQueryDb();
    await seed(db, 'KSIM-6_20261221T1200');
    const stuck = { ...db, delete: async (t, pk, id) => (t === 'kya_keys' ? undefined : db.delete(t, pk, id)) };
    await expect(cleanupRun({ getDb: () => stuck, runId: 'KSIM-6_20261221T1200' })).rejects.toMatchObject({ code: 'cleanup_stuck' });
  });
});
