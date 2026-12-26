// A late finding removes `noFinding` from the open cases of its verdict, and never touches what a person decided.
import { describe, it, expect } from 'vitest';
import { countsAgainstSeller, onLateFinding } from '../review-queue/case-findings.js';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';

const CASE = (over = {}) => ({ caseId: 'C1', verdictId: 'V1', checkpoint: 'SAFETY_APPROVAL', status: 'OPEN', sellerId: 'S', noFinding: true, createdAt: new Date().toISOString(), ...over });
async function setup(...cases) {
  const db = fakeQueryDb();
  for (const c of cases) await db.insert('cases', 'case_id', c.caseId, c);
  return { db, read: async (id = 'C1') => (await db.getById('cases', 'case_id', id)).data };
}

describe('onLateFinding', () => {
  it.each(['OPEN', 'IN_REVIEW'])('removes the mark of a case that is %s, and nothing else', async (status) => {
    const { db, read } = await setup(CASE({ status, reviewers: ['r'] }), CASE({ caseId: 'C2', verdictId: 'V2' }));
    await onLateFinding(() => db, 'V1');
    const { updatedAt, ...rest } = await read();
    const { noFinding: _n, ...before } = CASE({ status, reviewers: ['r'], createdAt: rest.createdAt });
    expect(rest).toEqual(before);
    expect(updatedAt).toEqual(expect.any(String));
    expect((await read('C2')).noFinding).toBe(true);
  });
  it.each(['FALSE_POSITIVE', { label: 'benign' }])('leaves a case alone that a person has resolved (%j)', async (resolution) => {
    const done = CASE({ status: 'RESOLVED', resolution });
    const { db, read } = await setup(done);
    await onLateFinding(() => db, 'V1');
    expect(await read()).toEqual(done);
    expect(countsAgainstSeller(await read())).toBe(false);
  });
  it.each([
    ['resolved', { status: 'RESOLVED', resolution: { label: 'benign' } }, true],
    ['still in review', { status: 'IN_REVIEW', reviewers: ['r'], lastReview: { label: 'needs_context' } }, undefined]
  ])('a label saved after the search and before the write stays: %s', async (_n, label, mark) => {
    const { db, read } = await setup(CASE());
    const late = { ...db, query: async (...a) => {
      const rows = structuredClone(await db.query(...a));
      await db.insert('cases', 'case_id', 'C1', CASE(label));
      return rows;
    } };
    await onLateFinding(() => late, 'V1');
    expect(await read()).toMatchObject(label);
    expect((await read()).noFinding).toBe(mark);
  });
  it('a case deleted in between is no error', async () => {
    const { db } = await setup(CASE());
    await onLateFinding(() => ({ ...db, getById: async () => null }), 'V1');
    expect(db.calls.some(c => c.op === 'update')).toBe(false);
  });
  it('searches by the indexed fields checkpoint and createdAt, and by verdict id, with a limit', async () => {
    const { db } = await setup(...['MESSAGE_REVIEW', 'SAFETY_APPROVAL', 'SAFETY_REVIEW'].map((checkpoint, i) => CASE({ caseId: `C${i}`, checkpoint })));
    await onLateFinding(() => db, 'V1');
    const [q, ...more] = db.calls.filter(c => c.op === 'query');
    expect(more).toEqual([]);
    expect(q.where).toBe("data->>'checkpoint' IN (?, ?) AND data->>'createdAt' >= ? AND data->>'verdictId' = ?");
    expect(q.limit).toBeLessThanOrEqual(20);
    expect(db.calls.filter(c => c.op === 'update')).toHaveLength(2);   // the two kinds of cases a late verdict is read for
  });
});
