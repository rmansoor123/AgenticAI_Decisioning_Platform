import { describe, it, expect, vi } from 'vitest';
import { ExemplarStore } from '../exemplar-store.js';

function fakeDb() {
  const rows = new Map();
  return {
    rows,
    insert: vi.fn(async (_t, _pk, id, data) => { rows.set(id, { data }); }),
    getAll: vi.fn(async () => [...rows.values()])
  };
}

describe('ExemplarStore', () => {
  it('redacts PII, persists metadata, and ingests into the vector collection', async () => {
    const db = fakeDb();
    const vectorClient = { ingest: vi.fn(async () => ({ ingested: 1 })) };
    const store = new ExemplarStore({ getDb: () => db, vectorClient });
    const ex = await store.add({ policyId: 'P1', text: 'pay to card 4111 1111 1111 1111 now', label: 'violation', source: 'review', actor: 'ana' });
    expect(ex.exemplarId).toMatch(/^EX-[0-9a-f]{16}$/);
    expect(ex.text).toContain('[REDACTED-CARD]');
    expect(db.insert).toHaveBeenCalledWith('safety_exemplars_meta', 'exemplar_id', ex.exemplarId, expect.objectContaining({ policyId: 'P1', label: 'violation' }));
    expect(vectorClient.ingest).toHaveBeenCalledWith('safety_exemplars', [{ id: ex.exemplarId, text: ex.text, metadata: { policyId: 'P1', label: 'violation', exemplarId: ex.exemplarId } }]);
  });

  it('is idempotent for identical exemplars', async () => {
    const store = new ExemplarStore({ getDb: () => fakeDb(), vectorClient: { ingest: async () => ({ ingested: 1 }) } });
    const a = await store.add({ policyId: 'P1', text: 'same', label: 'benign', source: 's', actor: 'a' });
    const b = await store.add({ policyId: 'P1', text: 'same', label: 'benign', source: 's', actor: 'b' });
    expect(a.exemplarId).toBe(b.exemplarId);
  });

  it('rejects invalid input', async () => {
    const store = new ExemplarStore({ getDb: () => fakeDb(), vectorClient: { ingest: async () => ({}) } });
    await expect(store.add({ policyId: 'P1', text: '', label: 'violation', actor: 'a' })).rejects.toThrow('text');
    await expect(store.add({ policyId: 'P1', text: 'x', label: 'maybe', actor: 'a' })).rejects.toThrow('label');
    await expect(store.add({ policyId: 'P1', text: 'x', label: 'benign' })).rejects.toThrow('actor');
    await expect(store.add({ policyId: 'P1', text: 'x'.repeat(4001), label: 'benign', actor: 'a' })).rejects.toThrow('4000');
  });

  it('marks the exemplar unindexed when vector ingest fails, and rethrows', async () => {
    const db = fakeDb();
    const store = new ExemplarStore({ getDb: () => db, vectorClient: { ingest: async () => { throw new Error('down'); } } });
    await expect(store.add({ policyId: 'P1', text: 'x', label: 'benign', actor: 'a' })).rejects.toThrow('down');
    const saved = [...db.rows.values()][0].data;
    expect(saved.indexed).toBe(false);
  });

  it('lists exemplars filtered by policy, newest first', async () => {
    const db = fakeDb();
    db.rows.set('a', { data: { exemplarId: 'a', policyId: 'P1', createdAt: '2026-12-01' } });
    db.rows.set('b', { data: { exemplarId: 'b', policyId: 'P2', createdAt: '2026-12-02' } });
    db.rows.set('c', { data: { exemplarId: 'c', policyId: 'P1', createdAt: '2026-12-03' } });
    const store = new ExemplarStore({ getDb: () => db, vectorClient: {} });
    expect((await store.list({ policyId: 'P1' })).map(e => e.exemplarId)).toEqual(['c', 'a']);
  });
});
