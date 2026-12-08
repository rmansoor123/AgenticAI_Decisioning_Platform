import { describe, it, expect, vi } from 'vitest';
import { ScanStore } from '../scanners/scan-store.js';
import { ScanRequester } from '../scanners/scan-requester.js';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';

const make = ({ produce } = {}) => {
  const db = fakeQueryDb();
  let ms = Date.parse('2026-12-07T10:00:00Z');
  const clock = () => (ms += 1000);
  const store = new ScanStore({ getDb: () => db, clock });
  const produced = [];
  const streaming = { produce: produce || vi.fn(async (topic, key, value) => { produced.push({ topic, key, value }); return { offset: '1' }; }) };
  const requester = new ScanRequester({ store, getStreaming: () => streaming, clock });
  return { db, store, streaming, produced, requester };
};

describe('ScanRequester', () => {
  it('persists the scan before publishing', async () => {
    let seen = null;
    const ctx = make({ produce: async (_t, _k, value) => { seen = await ctx.store.get(value.scanId); } });
    const { scan, deduped } = await ctx.requester.requestScan({ checkpoint: 'listing', targetId: 'LST-1', sellerId: 'SEL-1' });
    expect(deduped).toBe(false);
    expect(seen).toMatchObject({ scanId: scan.scanId, status: 'requested' });
  });

  it('publishes only { scanId } keyed by targetId to safety.scan.requested', async () => {
    const { requester, produced, store } = make();
    const { scan } = await requester.requestScan({ checkpoint: 'image', targetId: 'IMG-7', sellerId: 'SEL-1', reason: 'write' });
    expect(produced).toEqual([{ topic: 'safety.scan.requested', key: 'IMG-7', value: { scanId: scan.scanId } }]);
    const stored = await store.get(scan.scanId);
    expect(stored).toMatchObject({ status: 'requested', publishAttempts: 1, publishedAt: expect.any(String), reason: 'write' });
  });

  it('dedupes an open requested scan', async () => {
    const { requester, produced } = make();
    const first = await requester.requestScan({ checkpoint: 'listing', targetId: 'LST-1' });
    const second = await requester.requestScan({ checkpoint: 'listing', targetId: 'LST-1' });
    expect(second).toEqual({ scan: expect.objectContaining({ scanId: first.scan.scanId }), deduped: true });
    expect(produced).toHaveLength(1);
  });

  it('does not dedupe a processing scan', async () => {
    const { requester, produced, store } = make();
    const first = await requester.requestScan({ checkpoint: 'listing', targetId: 'LST-1' });
    await store.update(first.scan.scanId, { status: 'processing' });
    const second = await requester.requestScan({ checkpoint: 'listing', targetId: 'LST-1' });
    expect(second.deduped).toBe(false);
    expect(second.scan.scanId).not.toBe(first.scan.scanId);
    expect(produced).toHaveLength(2);
  });

  it('a produce that throws leaves the scan requested and does not throw', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { requester, store } = make({ produce: async () => { throw new Error('broker down'); } });
    const { scan, deduped } = await requester.requestScan({ checkpoint: 'review', targetId: 'REV-1', sellerId: 'SEL-1' });
    expect(deduped).toBe(false);
    const stored = await store.get(scan.scanId);
    expect(stored.status).toBe('requested');
    expect(stored.publishedAt ?? null).toBeNull();
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('a missing streaming engine leaves the scan requested for the sweep', async () => {
    const db = fakeQueryDb();
    const store = new ScanStore({ getDb: () => db });
    const requester = new ScanRequester({ store, getStreaming: () => null });
    const { scan } = await requester.requestScan({ checkpoint: 'listing', targetId: 'LST-1' });
    expect((await store.get(scan.scanId)).status).toBe('requested');
  });

  it('rejects a non-scan checkpoint and a missing target', async () => {
    const { requester, produced } = make();
    await expect(requester.requestScan({ checkpoint: 'message', targetId: 'MSG-1' })).rejects.toThrow(/checkpoint/);
    await expect(requester.requestScan({ checkpoint: 'listing', targetId: '' })).rejects.toThrow(/targetId/);
    expect(produced).toHaveLength(0);
  });

  it('concurrent requests for the same target create one scan (per-target lock)', async () => {
    const db = fakeQueryDb({ slow: true });
    const store = new ScanStore({ getDb: () => db });
    const produced = [];
    const requester = new ScanRequester({ store, getStreaming: () => ({ produce: async (t, k, v) => { produced.push(v); } }) });
    const results = await Promise.all([1, 2, 3].map(() => requester.requestScan({ checkpoint: 'listing', targetId: 'LST-C' })));
    expect(results.filter(r => !r.deduped)).toHaveLength(1);
    expect(new Set(results.map(r => r.scan.scanId)).size).toBe(1);
    expect(produced).toHaveLength(1);
    const other = await requester.requestScan({ checkpoint: 'review', targetId: 'LST-C' });
    expect(other.deduped).toBe(false);
  });

  it('a failed produce counts a publish failure; a successful one does not', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let fail = true;
    const ctx = make({ produce: async () => { if (fail) throw new Error('down'); } });
    const { scan } = await ctx.requester.requestScan({ checkpoint: 'listing', targetId: 'LST-1' });
    expect(await ctx.store.get(scan.scanId)).toMatchObject({ publishFailures: 1, publishError: 'down', publishAttempts: 1 });
    fail = false;
    const after = await ctx.requester.republish(await ctx.store.get(scan.scanId));
    expect(after).toMatchObject({ publishFailures: 1, publishError: null, publishAttempts: 2, publishedAt: expect.any(String) });
    warn.mockRestore();
  });

  it('republish produces again and counts the attempt', async () => {
    const { requester, produced, store } = make();
    const { scan } = await requester.requestScan({ checkpoint: 'listing', targetId: 'LST-1' });
    const before = await store.get(scan.scanId);
    const after = await requester.republish(before);
    expect(produced).toHaveLength(2);
    expect(after.publishAttempts).toBe(2);
    expect(after.publishedAt > before.publishedAt).toBe(true);
  });
});
