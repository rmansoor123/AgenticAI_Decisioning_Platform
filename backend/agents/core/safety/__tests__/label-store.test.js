import { describe, it, expect } from 'vitest';
import { LabelStore, LABELS } from '../label-store.js';
import { fakeQueryDb } from './helpers/fake-query-db.js';

function fakeDb() {
  const db = fakeQueryDb();
  db.rows = db.tables.get('safety_labels') || new Map();
  db.tables.set('safety_labels', db.rows);
  return db;
}
let n = 0;
const store = (db, now = () => '2026-12-06T10:00:00.000Z') => new LabelStore({ getDb: () => db, now, idFn: () => `LBL-${++n}` });

describe('LabelStore', () => {
  it('exposes the label vocabulary', () => {
    expect(LABELS).toEqual(['violation', 'benign', 'needs_context']);
  });

  it('adds a validated label', async () => {
    const db = fakeDb();
    const l = await store(db).add({ verdictId: 'SV-1', caseId: 'CASE-1', policyId: 'TS-MSG-OFFPLATFORM-PAY', label: 'violation', predicted: true, checkpoint: 'message', reviewer: 'ana', note: 'clear zelle ask' });
    expect(l).toMatchObject({ labelId: expect.stringMatching(/^LBL-/), policyId: 'TS-MSG-OFFPLATFORM-PAY', label: 'violation', predicted: true, reviewer: 'ana', source: 'review_queue', createdAt: '2026-12-06T10:00:00.000Z' });
    expect(db.rows.get(l.labelId).data.verdictId).toBe('SV-1');
  });

  it('rejects bad input', async () => {
    const s = store(fakeDb());
    await expect(s.add({ policyId: 'P', label: 'maybe', reviewer: 'a' })).rejects.toThrow('label');
    await expect(s.add({ policyId: '', label: 'benign', reviewer: 'a' })).rejects.toThrow('policyId');
    await expect(s.add({ policyId: 'P', label: 'benign' })).rejects.toThrow('reviewer');
    await expect(s.add({ policyId: 'P', label: 'benign', reviewer: 'a', predicted: 'yes' })).rejects.toThrow('predicted');
    await expect(s.add({ policyId: 'P', label: 'benign', reviewer: 'a', note: 'x'.repeat(2001) })).rejects.toThrow('note');
  });

  it('lists newest first with filters', async () => {
    const db = fakeDb();
    let t = 0;
    const s = store(db, () => `2026-12-0${++t}T00:00:00.000Z`);
    await s.add({ policyId: 'A', label: 'benign', reviewer: 'r', caseId: 'C1' });
    await s.add({ policyId: 'B', label: 'violation', reviewer: 'r' });
    await s.add({ policyId: 'A', label: 'violation', reviewer: 'r' });
    expect((await s.list({ policyId: 'A' })).map(l => l.createdAt)).toEqual(['2026-12-03T00:00:00.000Z', '2026-12-01T00:00:00.000Z']);
    expect(await s.list({ sinceIso: '2026-12-02T00:00:00.000Z' })).toHaveLength(2);
    expect(await s.list({ caseId: 'C1' })).toHaveLength(1);
  });

  it('removes a label', async () => {
    const db = fakeDb();
    const s = store(db);
    const l = await s.add({ policyId: 'A', label: 'benign', reviewer: 'r' });
    await s.remove(l.labelId);
    expect(db.rows.size).toBe(0);
  });

  it('filters by verdictId', async () => {
    const st = store(fakeDb());
    await st.add({ verdictId: 'SV-1', policyId: 'P', label: 'benign', reviewer: 'a' });
    await st.add({ verdictId: 'SV-2', policyId: 'P', label: 'violation', reviewer: 'a' });
    const r = await st.list({ verdictId: 'SV-2' });
    expect(r).toHaveLength(1);
    expect(r[0].verdictId).toBe('SV-2');
  });
});

describe('LabelStore indexed list (A7)', () => {
  it('filters through one indexed query, newest first', async () => {
    const db = fakeDb();
    let t = Date.parse('2026-12-06T10:00:00Z');
    const s = new LabelStore({ getDb: () => db, now: () => new Date(t++).toISOString(), idFn: () => `LBL-Q${t}` });
    await s.add({ verdictId: 'SV-1', caseId: 'C1', policyId: 'P1', label: 'violation', reviewer: 'a' });
    await s.add({ verdictId: 'SV-2', caseId: 'C2', policyId: 'P1', label: 'benign', reviewer: 'a' });
    await s.add({ verdictId: 'SV-3', caseId: 'C1', policyId: 'P2', label: 'benign', reviewer: 'a' });
    db.calls.length = 0;
    expect((await s.list({ policyId: 'P1' })).map(l => l.verdictId)).toEqual(['SV-2', 'SV-1']);
    expect((await s.list({ caseId: 'C1', policyId: 'P2' })).map(l => l.verdictId)).toEqual(['SV-3']);
    expect((await s.list({ verdictId: 'SV-1' }))).toHaveLength(1);
    expect((await s.list({ sinceIso: '2026-12-06T10:00:00.001Z', limit: 5 })).map(l => l.verdictId)).toEqual(['SV-3', 'SV-2']);
    expect(db.calls.some(c => c.op === 'getAll')).toBe(false);
    expect(db.calls.filter(c => c.op === 'query').map(c => [c.where, c.params, c.limit])).toEqual([
      ["data->>'policyId' = ?", ['P1'], 5000],
      ["data->>'policyId' = ? AND data->>'caseId' = ?", ['P2', 'C1'], 5000],
      ["data->>'verdictId' = ?", ['SV-1'], 5000],
      ["data->>'createdAt' >= ?", ['2026-12-06T10:00:00.001Z'], 5]
    ]);
  });
});

describe('optional run tag (plan ATO-3 ruling 16)', () => {
  it('stores runId/simulated only when given; existing records keep their exact shape', async () => {
    const db = fakeQueryDb();
    const store = new LabelStore({ getDb: () => db, now: () => '2026-12-13T00:00:00.000Z', idFn: () => 'LBL-A' });
    const plain = await store.add({ policyId: 'P', label: 'benign', reviewer: 'r1' });
    expect(Object.keys(plain)).not.toContain('runId');
    expect(Object.keys(plain)).not.toContain('simulated');
    const store2 = new LabelStore({ getDb: () => db, now: () => '2026-12-13T00:00:00.000Z', idFn: () => 'LBL-B' });
    const tagged = await store2.add({ policyId: 'P', label: 'violation', reviewer: 'r1', runId: 'SIM-1-X', simulated: true });
    expect(tagged).toMatchObject({ runId: 'SIM-1-X', simulated: true });
  });
});
