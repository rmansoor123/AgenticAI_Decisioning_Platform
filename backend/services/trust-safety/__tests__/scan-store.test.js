import { describe, it, expect } from 'vitest';
import { ScanStore, TARGETS } from '../scanners/scan-store.js';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';

const make = () => {
  const db = fakeQueryDb();
  let ms = Date.parse('2026-12-07T10:00:00Z');
  const store = new ScanStore({ getDb: () => db, clock: () => (ms += 1000) });
  return { db, store };
};

describe('ScanStore', () => {
  it('exports the target map', () => {
    expect(TARGETS.listing).toEqual({ table: 'listings', idField: 'listing_id', targetType: 'listing' });
    expect(TARGETS.image).toEqual({ table: 'seller_images', idField: 'image_id', targetType: 'seller_image' });
    expect(TARGETS.document).toEqual({ table: 'seller_images', idField: 'image_id', targetType: 'seller_image' });
    expect(TARGETS.review).toEqual({ table: 'review_checks', idField: 'check_id', targetType: 'review_check' });
  });

  it('create returns SCN- ids with requested status, persisted in safety_scans', async () => {
    const { db, store } = make();
    const scan = await store.create({ checkpoint: 'listing', targetId: 'LST-1', sellerId: 'SEL-1', reason: 'write' });
    expect(scan).toMatchObject({ scanId: expect.stringMatching(/^SCN-[0-9A-F]{12}$/), checkpoint: 'listing', targetId: 'LST-1', sellerId: 'SEL-1', reason: 'write', status: 'requested', attempts: 0, requestedAt: '2026-12-07T10:00:01.000Z' });
    expect(db.tables.get('safety_scans').get(scan.scanId).data).toEqual(scan);
    expect(await store.get(scan.scanId)).toEqual(scan);
    expect(await store.get('SCN-NOPE')).toBeNull();
  });

  it('findOpen returns only requested scans for the same target and checkpoint', async () => {
    const { store } = make();
    const a = await store.create({ checkpoint: 'listing', targetId: 'LST-1', sellerId: 'S', reason: 'write' });
    await store.create({ checkpoint: 'review', targetId: 'LST-1', sellerId: 'S', reason: 'write' });
    await store.create({ checkpoint: 'listing', targetId: 'LST-2', sellerId: 'S', reason: 'write' });
    expect((await store.findOpen('listing', 'LST-1')).scanId).toBe(a.scanId);
    await store.update(a.scanId, { status: 'processing' });
    expect(await store.findOpen('listing', 'LST-1')).toBeNull();
    expect(await store.findOpen('image', 'LST-1')).toBeNull();
  });

  it('findOpen uses an indexed query, not a table scan', async () => {
    const { db, store } = make();
    await store.findOpen('listing', 'LST-1');
    expect(db.calls.some(c => c.op === 'getAll')).toBe(false);
    expect(db.calls.find(c => c.op === 'query').where).toContain("data->>'targetId' = ?");
  });

  it('list filters by checkpoint, action, status and seller, newest first', async () => {
    const { store } = make();
    const a = await store.create({ checkpoint: 'listing', targetId: 'L1', sellerId: 'S1', reason: 'write' });
    const b = await store.create({ checkpoint: 'listing', targetId: 'L2', sellerId: 'S2', reason: 'write' });
    const c = await store.create({ checkpoint: 'review', targetId: 'R1', sellerId: 'S1', reason: 'write' });
    await store.update(a.scanId, { status: 'done', action: 'allow' });
    await store.update(b.scanId, { status: 'done', action: 'block' });
    await store.update(c.scanId, { status: 'done', action: 'block' });
    expect((await store.list({ checkpoint: 'listing' })).map(s => s.scanId)).toEqual([b.scanId, a.scanId]);
    expect((await store.list({ checkpoint: 'listing', action: 'block' })).map(s => s.scanId)).toEqual([b.scanId]);
    expect((await store.list({ action: 'block' })).map(s => s.scanId)).toEqual([c.scanId, b.scanId]);
    expect((await store.list({ sellerId: 'S1' })).map(s => s.scanId)).toEqual([c.scanId, a.scanId]);
    expect((await store.list({ status: 'requested' }))).toEqual([]);
    expect((await store.list({ limit: 1 })).map(s => s.scanId)).toEqual([c.scanId]);
  });

  it('update merges and returns the merged scan', async () => {
    const { store } = make();
    const s = await store.create({ checkpoint: 'image', targetId: 'IMG-1', sellerId: 'S', reason: 'write' });
    const u = await store.update(s.scanId, { status: 'processing', attempts: 1 });
    expect(u).toMatchObject({ scanId: s.scanId, checkpoint: 'image', targetId: 'IMG-1', status: 'processing', attempts: 1, updatedAt: expect.any(String) });
    expect(await store.get(s.scanId)).toEqual(u);
    await expect(store.update('SCN-NOPE', { status: 'done' })).rejects.toThrow(/not found/);
  });

  it('listByStatus filters by status and optional age', async () => {
    const { store } = make();
    const a = await store.create({ checkpoint: 'listing', targetId: 'L1', sellerId: 'S', reason: 'write' });
    const b = await store.create({ checkpoint: 'listing', targetId: 'L2', sellerId: 'S', reason: 'write' });
    await store.update(b.scanId, { status: 'processing' });
    expect((await store.listByStatus('requested', 10)).map(s => s.scanId)).toEqual([a.scanId]);
    expect((await store.listByStatus('processing', 10)).map(s => s.scanId)).toEqual([b.scanId]);
    expect(await store.listByStatus('requested', 10, { olderThanIso: '2026-12-07T09:00:00.000Z' })).toEqual([]);
    expect((await store.listByStatus('requested', 10, { olderThanIso: '2026-12-07T11:00:00.000Z' })).map(s => s.scanId)).toEqual([a.scanId]);
  });
});
