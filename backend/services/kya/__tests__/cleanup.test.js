// plan K1 Task 12 (R9, R13): cleanup by runId deletes exactly the run's kya_* rows; other runs survive; anything doubtful
// stops it before the first delete.
import { describe, it, expect } from 'vitest';
import { fakeQueryDb } from '../../../evaluation/shared/memory-query-db.js';
import { cleanupRun, countRunRows, countPaymentsRows, RUN_TABLES, K2_RUN_TABLES, K3_RUN_TABLES, K4_RUN_TABLES } from '../simulator/cleanup.js';
import { KYA_TABLES, KYA_K2_TABLES } from '../tables.js';
import { KYA_K3_TABLES } from '../k3-tables.js';
import { KYA_K4_TABLES } from '../k4-tables.js';

const ALL = [...RUN_TABLES, ...K2_RUN_TABLES, ...K3_RUN_TABLES, ...K4_RUN_TABLES];
const N = ALL.length;
const seed = (db, runId, simulated = true, tag = runId) => Promise.all(ALL.map(([t, pk, idf], i) => db.insert(t, pk, `${tag}-${i}`, { [idf]: `${tag}-${i}`, runId, simulated, ...(t === 'risk_events' ? { domain: 'kya' } : {}), ...(t === 'kya_campaigns' ? { runIds: [runId] } : {}) })));
const rowsIn = (db) => ALL.map(([t]) => db.tables.get(t)?.size ?? 0);
const deletes = (db) => db.calls.filter(c => c.op === 'delete').length;
describe('KYA cleanup by runId', () => {
  it('covers the seven K1 tables, the three K2 and three K3 tables, the K4 one and the risk events, and only the run', async () => {
    expect(RUN_TABLES.map(r => r[0]).sort()).toEqual(Object.keys(KYA_TABLES).sort());
    expect(K2_RUN_TABLES.map(r => r[0]).sort()).toEqual([...Object.keys(KYA_K2_TABLES), 'risk_events'].sort());
    expect(K3_RUN_TABLES.map(r => r[0]).sort()).toEqual(Object.keys(KYA_K3_TABLES).sort());
    expect(K4_RUN_TABLES.map(r => r[0])).toEqual(Object.keys(KYA_K4_TABLES));
    const db = fakeQueryDb();
    await seed(db, 'KSIM-1_20261221T1200'); await seed(db, 'KSIM-3030_20261221T1300');
    await db.insert('pay_checkouts', 'checkout_id', 'CHK-1', { checkoutId: 'CHK-1', runId: 'KSIM-1_20261221T1200', simulated: true });
    const del = await cleanupRun({ getDb: () => db, runId: 'KSIM-1_20261221T1200' });
    expect(Object.values(del)).toEqual(Array(N).fill(1));
    expect(Object.values(await countRunRows({ getDb: () => db, runId: 'KSIM-1_20261221T1200' }))).toEqual(Array(N).fill(0));
    expect(Object.values(await countRunRows({ getDb: () => db, runId: 'KSIM-3030_20261221T1300' }))).toEqual(Array(N).fill(1));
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
  it.each(['KSIM-3030_20261221T1300', 'KSIM-3031_20261221T1300', 'KSIM-3032_20261221T1300', 'KSIM-3060_20261221T1300'])('the kept run %s needs includeKept, given as true', async (runId) => {
    const db = fakeQueryDb();
    await seed(db, runId);
    for (const includeKept of [undefined, false, 'false', 1]) await expect(cleanupRun({ getDb: () => db, runId, includeKept })).rejects.toMatchObject({ code: 'run_kept' });
    expect(deletes(db)).toBe(0);
    expect(Object.values(await cleanupRun({ getDb: () => db, runId, includeKept: true }))).toEqual(Array(N).fill(1));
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
  it('risk events of another domain are neither counted nor deleted; one of domain kya that is not simulated stops it', async () => {
    const runId = 'KSIM-1_20261221T1200';
    const db = fakeQueryDb();
    await seed(db, runId);
    await db.insert('risk_events', 'event_id', 'RE-PAY', { eventId: 'RE-PAY', domain: 'payments', runId, simulated: true });
    await db.insert('risk_events', 'event_id', 'RE-REAL', { eventId: 'RE-REAL', domain: 'onboarding', runId, simulated: false });
    expect((await countRunRows({ getDb: () => db, runId })).risk_events).toBe(1);
    expect((await cleanupRun({ getDb: () => db, runId })).risk_events).toBe(1);
    expect([...db.tables.get('risk_events').keys()].sort()).toEqual(['RE-PAY', 'RE-REAL']);
    await db.insert('risk_events', 'event_id', 'RE-X', { eventId: 'RE-X', domain: 'kya', runId, simulated: false });
    await expect(cleanupRun({ getDb: () => db, runId })).rejects.toMatchObject({ code: 'not_simulated' });
  });
  it('without migration 031 the K2 tables count as empty; any other failure stops it', async () => {
    const runId = 'KSIM-1_20261221T1200';
    const failing = (db, err) => ({ ...db, query: async (t, ...a) => { if (Object.hasOwn(KYA_K2_TABLES, t)) throw err(t); return db.query(t, ...a); } });
    const db = fakeQueryDb();
    await Promise.all(RUN_TABLES.map(([t, pk, idf]) => db.insert(t, pk, 'x', { [idf]: 'x', runId, simulated: true })));
    const missing = failing(db, (t) => Object.assign(new Error(`relation "${t}" does not exist`), { code: '42P01' }));
    const down = failing(db, () => Object.assign(new Error('down'), { code: 'ECONNREFUSED' }));
    await expect(cleanupRun({ getDb: () => down, runId })).rejects.toMatchObject({ code: 'ECONNREFUSED' });
    expect(deletes(db)).toBe(0);
    expect(await cleanupRun({ getDb: () => missing, runId })).toMatchObject({ kya_operators: 1, kya_pages: 0 });
  });
  it('without migration 032 the K3 tables count as empty; any other failure stops it', async () => {
    const runId = 'KSIM-1_20261221T1200';
    const failing = (db, err) => ({ ...db, query: async (t, ...a) => { if (Object.hasOwn(KYA_K3_TABLES, t)) throw err(t); return db.query(t, ...a); } });
    const db = fakeQueryDb();
    await Promise.all(RUN_TABLES.map(([t, pk, idf]) => db.insert(t, pk, 'x', { [idf]: 'x', runId, simulated: true })));
    const down = failing(db, () => Object.assign(new Error('down'), { code: 'ECONNREFUSED' }));
    await expect(cleanupRun({ getDb: () => down, runId })).rejects.toMatchObject({ code: 'ECONNREFUSED' });
    expect(deletes(db)).toBe(0);
    const missing = failing(db, (t) => Object.assign(new Error(`relation "${t}" does not exist`), { code: '42P01' }));
    expect(await cleanupRun({ getDb: () => missing, runId })).toMatchObject({ kya_operators: 1, kya_behaviour: 0, kya_campaigns: 0, kya_reputation_events: 0 });
  });
  it('a farm of this run goes; one of another run is not touched; a real one stops it', async () => {
    const [runId, other] = ['KSIM-1_20261221T1200', 'KSIM-2_20261221T1200'];
    const db = fakeQueryDb();
    const farm = (id, runIds, tag, simulated = true) => db.insert('kya_campaigns', 'campaign_id', id, { campaignId: id, runIds, runId: tag, simulated });
    await farm('KFM-own', [runId], runId); await farm('KFM-untagged', [runId], null); await farm('KFM-other', [other], other);
    expect((await cleanupRun({ getDb: () => db, runId })).kya_campaigns).toBe(2);
    expect([...db.tables.get('kya_campaigns').keys()]).toEqual(['KFM-other']);
    await farm('KFM-mixed', [runId], null, false);
    await expect(cleanupRun({ getDb: () => db, runId })).rejects.toMatchObject({ code: 'not_simulated' });
  });
  it.each([
    ['lists another run too', ['KSIM-1_20261221T1200', 'KSIM-2_20261221T1200'], null],
    ['lists this run but is tagged with another', ['KSIM-1_20261221T1200'], 'KSIM-2_20261221T1200'],
    ['is tagged with this run but lists another', ['KSIM-2_20261221T1200'], 'KSIM-1_20261221T1200']
  ])('a farm that %s stops the cleanup before any delete (ruling S8)', async (_name, runIds, tag) => {
    const runId = 'KSIM-1_20261221T1200';
    const db = fakeQueryDb();
    await seed(db, runId);
    await db.insert('kya_campaigns', 'campaign_id', 'KFM-shared', { campaignId: 'KFM-shared', runIds, runId: tag, simulated: true });
    await expect(cleanupRun({ getDb: () => db, runId })).rejects.toMatchObject({ code: 'foreign_row' });
    await expect(countRunRows({ getDb: () => db, runId })).rejects.toMatchObject({ code: 'foreign_row' });
    expect([deletes(db), db.calls.filter(c => c.op === 'update').length]).toEqual([0, 0]);
  });
  it('counts the rows Payments holds of the run, by table, and touches none', async () => {
    const runId = 'KSIM-1_20261221T1200';
    const db = fakeQueryDb();
    for (const [t, id] of [['pay_checkouts', 'a'], ['pay_checkouts', 'b'], ['pay_scores', 'a']]) await db.insert(t, 'checkout_id', id, { checkoutId: id, runId, simulated: true });
    await db.insert('pay_scores', 'checkout_id', 'other', { checkoutId: 'other', runId: 'PSIM-1', simulated: true });
    await db.insert('risk_events', 'event_id', 'p', { eventId: 'p', domain: 'payments', runId, simulated: true });
    await db.insert('risk_events', 'event_id', 'k', { eventId: 'k', domain: 'kya', runId, simulated: true });
    const some = { ...db, query: async (t, ...a) => { if (t === 'pay_disputes') throw Object.assign(new Error('relation "pay_disputes" does not exist'), { code: '42P01' }); return db.query(t, ...a); } };
    expect(await countPaymentsRows({ getDb: () => some, runId })).toEqual({ pay_checkouts: 2, pay_scores: 1, risk_events: 1 });
    expect(await countPaymentsRows({ getDb: () => some, runId: 'KSIM-2_20261221T1200' })).toEqual({});
    await expect(countPaymentsRows({ getDb: () => ({ query: async () => { throw Object.assign(new Error('down'), { code: 'ECONNREFUSED' }); } }), runId })).rejects.toMatchObject({ code: 'ECONNREFUSED' });
    await expect(countPaymentsRows({ getDb: () => db, runId: '%' })).rejects.toMatchObject({ code: 'run_id_invalid' });
    expect(deletes(db)).toBe(0);
  });
  it('the graph: the run\'s nodes go after the rows; without a graph nothing is said of it', async () => {
    const runId = 'KSIM-1_20261221T1200'; const db = fakeQueryDb(); await seed(db, runId);
    const graph = { deleteRun: async (id) => { expect([id, deletes(db)]).toEqual([runId, N]); return 7; } };
    expect(await cleanupRun({ getDb: () => db, runId, graph })).toMatchObject({ kya_campaigns: 1, graph_nodes: 7 });
    await seed(db, runId);
    expect(await cleanupRun({ getDb: () => db, runId })).not.toHaveProperty('graph_nodes');   // GRAPH_BACKEND is not neo4j here
  });
  it('Neo4j is down: every row is deleted, and the error says what is left; again later finishes it', async () => {
    const runId = 'KSIM-1_20261221T1200'; const db = fakeQueryDb(); await seed(db, runId);
    const down = { deleteRun: async () => { throw Object.assign(new Error('SECRET'), { code: 'neo4j_timeout' }); } };
    const failed = await cleanupRun({ getDb: () => db, runId, graph: down }).catch(e => e);
    expect(failed.code).toBe('graph_nodes_left');
    expect(failed.message).toBe(`the rows of run ${runId} are deleted, its Neo4j nodes are not (neo4j_timeout): run the cleanup again when Neo4j answers`);
    expect(Object.values(await countRunRows({ getDb: () => db, runId }))).toEqual(Array(N).fill(0));
    expect(await cleanupRun({ getDb: () => db, runId, graph: { deleteRun: async () => 3 } })).toMatchObject({ kya_operators: 0, graph_nodes: 3 });
  });
  it('a run that is refused does not touch the graph', async () => {
    const db = fakeQueryDb(); let asked = 0; const graph = { deleteRun: async () => { asked++; return 0; } };
    await seed(db, 'KSIM-3030_20261221T1300'); await seed(db, 'KSIM-2_20261221T1200', false);
    await expect(cleanupRun({ getDb: () => db, runId: 'KSIM-3030_20261221T1300', graph })).rejects.toMatchObject({ code: 'run_kept' });
    await expect(cleanupRun({ getDb: () => db, runId: 'KSIM-2_20261221T1200', graph })).rejects.toMatchObject({ code: 'not_simulated' });
    expect(asked).toBe(0);
  });
  it('the rows a farm is found from go first, so that a tick during the cleanup finds nothing new', async () => {
    const runId = 'KSIM-1_20261221T1200'; const db = fakeQueryDb(); await seed(db, runId);
    await cleanupRun({ getDb: () => db, runId });
    expect(db.calls.filter(c => c.op === 'delete').slice(0, 2).map(c => c.table)).toEqual(['kya_liability', 'kya_behaviour']);   // a farm is not found from a case
  });
});
