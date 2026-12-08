import { describe, it, expect } from 'vitest';
import { ScanRequester } from '../scanners/scan-requester.js';
import { ScanStore } from '../scanners/scan-store.js';

describe('requestScan requestedBy/note', () => {
  it('stores them on a new scan; a deduped request leaves the open scan unchanged', async () => {
    const rows = new Map();
    const db = { insert: async (_t, _p, id, d) => { rows.set(id, { data: d }); }, getById: async (_t, _p, id) => rows.get(id) || null, query: async () => [...rows.values()] };
    const store = new ScanStore({ getDb: () => db });
    const requester = new ScanRequester({ store, getStreaming: async () => ({ produce: async () => {} }) });
    const first = await requester.requestScan({ checkpoint: 'listing', targetId: 'L1', reason: 'manual_rescan', requestedBy: 'ana', note: 'why' });
    expect(first.deduped).toBe(false);
    expect(await store.get(first.scan.scanId)).toMatchObject({ requestedBy: 'ana', note: 'why', reason: 'manual_rescan' });
    // make it open again (publish marks it requested already)
    const second = await requester.requestScan({ checkpoint: 'listing', targetId: 'L1', reason: 'manual_rescan', requestedBy: 'bob', note: 'other' });
    expect(second.deduped).toBe(true);
    expect(await store.get(first.scan.scanId)).toMatchObject({ requestedBy: 'ana', note: 'why' });
  });
});
