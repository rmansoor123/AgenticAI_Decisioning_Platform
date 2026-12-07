import { describe, it, expect } from 'vitest';
import { LabelStore, LABELS } from '../label-store.js';

function fakeDb() {
  const rows = new Map();
  return {
    rows,
    insert: async (_t, _pk, id, data) => { rows.set(id, { data: structuredClone(data) }); },
    getAll: async () => [...rows.values()],
    getById: async (_t, _pk, id) => rows.get(id) || null,
    delete: async (_t, _pk, id) => { rows.delete(id); }
  };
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
