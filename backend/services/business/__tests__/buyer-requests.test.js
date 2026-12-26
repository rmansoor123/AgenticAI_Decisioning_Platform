// Buyer risk B1: the shared part of buyer trust and returns. The conditional update runs on a real SQLite in memory, as database.js would run it.
import { describe, it, expect, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { oneAtATime, queues, runLimit, setStatus, settle } from '../buyer-requests.js';

afterEach(() => { delete process.env.BUYER_RUN_TIMEOUT_MS; });

function sqlite() {
  const db = new Database(':memory:');
  db.exec('CREATE TABLE returns (return_id TEXT PRIMARY KEY, data TEXT, created_at TEXT, updated_at TEXT); CREATE TABLE cases (case_id TEXT PRIMARY KEY, data TEXT, created_at TEXT)');
  const read = (id) => JSON.parse(db.prepare('SELECT data FROM returns WHERE return_id = ?').get(id).data);
  return { read, cases: () => db.prepare('SELECT data FROM cases').all().map(c => JSON.parse(c.data)), ops: {
    insert: async (t, k, id, data) => db.prepare(`INSERT OR REPLACE INTO ${t} (${k}, data, created_at) VALUES (?, ?, ?)`).run(id, JSON.stringify(data), 'now'),
    getById: async (t, k, id) => db.prepare(`SELECT * FROM ${t} WHERE ${k} = ?`).get(id) ?? null,
    run: async (sql, params) => ({ changes: db.prepare(sql).run(...params).changes }),
  } };
}
const about = { table: 'returns', idField: 'return_id', id: 'R' };
const result = { ...about, outcome: { approved: false, decision: 'INVESTIGATE', reasoning: 'r', riskScore: 5 }, status: 'UNDER_INVESTIGATION', review: 'INVESTIGATE', fields: { riskScore: 5 }, about: { entityId: 'R' } };

describe('the conditional update (R-1)', () => {
  it('stores result and status, and keeps the status of a person', async () => {
    const { ops, read, cases } = sqlite();
    await ops.insert('returns', 'return_id', 'R', { status: 'EVALUATING', orderId: 'O' });
    await settle(ops, result);
    expect(read('R')).toMatchObject({ status: 'UNDER_INVESTIGATION', orderId: 'O', riskScore: 5 });
    expect([cases().length, read('R').caseMissing]).toEqual([1, undefined]);
    expect(await setStatus(ops, { ...about, status: 'DENIED', notFound: 'gone' })).toMatchObject({ status: 'DENIED' });
    await settle(ops, { ...result, fields: { riskScore: 7 } });
    expect(read('R')).toMatchObject({ status: 'DENIED', riskScore: 7 });
    expect(cases()).toHaveLength(1);
  });
  it('a change by another gateway between read and write is seen, and the write is made again on the new row', async () => {
    const { ops, read } = sqlite();
    await ops.insert('returns', 'return_id', 'R', { status: 'EVALUATING' });
    let first = true;
    const other = { ...ops, run: async (...a) => { if (first) { first = false; await ops.insert('returns', 'return_id', 'R', { status: 'REJECTED', updatedAt: 'x' }); } return ops.run(...a); } };
    await settle(other, result);
    expect(read('R')).toMatchObject({ status: 'REJECTED', riskScore: 5 });
  });
  it('a late PATCH does nothing although the status is again the one it read (N-5)', async () => {
    const { ops, read } = sqlite();
    await ops.insert('returns', 'return_id', 'R', { status: 'UNDER_REVIEW' });
    let go; const gate = new Promise(r => { go = r; });
    process.env.BUYER_DB_TIMEOUT_MS = '30';
    try {
      const slow = { ...ops, run: async (...a) => { await gate; return ops.run(...a); } };
      await expect(setStatus(slow, { ...about, status: 'DENIED' })).rejects.toThrow(/did not answer in time/);
      await setStatus(ops, { ...about, status: 'APPROVED' });
      await setStatus(ops, { ...about, status: 'UNDER_REVIEW' });
      go(); await new Promise(r => setTimeout(r, 20));
      expect(read('R').status).toBe('UNDER_REVIEW');
    } finally { delete process.env.BUYER_DB_TIMEOUT_MS; }
  });
});

describe('queue and limits (F-5)', () => {
  it('a queue is forgotten when its work is done, also after an error', async () => {
    await Promise.all([oneAtATime('a', async () => 1), oneAtATime('a', async () => { throw new Error('x'); }).catch(() => {}), oneAtATime('b', async () => 2)]);
    expect(queues()).toBe(0);
  });
  it.each([['0', 600000], ['-5', 600000], ['abc', 600000], [undefined, 600000], ['3600001', 3600000], ['99999999999', 3600000], ['5000', 5000]])('BUYER_RUN_TIMEOUT_MS %s gives %i ms', (value, ms) => {
    if (value !== undefined) process.env.BUYER_RUN_TIMEOUT_MS = value;
    expect(runLimit()).toBe(ms);
  });
});
