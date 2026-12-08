import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import express from 'express';
import { createScansRouter } from '../scanners/api.js';
import { ScanStore } from '../scanners/scan-store.js';

const TOKEN = 'test-admin-token';
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(16)]).toString('base64');
const tables = { safety_scans: new Map(), seller_images: new Map() };
const db = {
  insert: async (t, _pk, id, data) => { tables[t].set(id, { data }); },
  getById: async (t, _pk, id) => tables[t].get(id) || null,
  query: async (t) => [...tables[t].values()]
};
let store, server, base, scanning, disabled = false;
const requester = { requestScan: vi.fn(async ({ targetId }) => ({ scan: { scanId: 'SCN-NEW', targetId }, deduped: false })) };
const phashIndex = { clusters: vi.fn(async () => ({ truncated: true, clusters: [{ sellerCount: 2, members: [{ imageId: 'IMG-1', sellerId: 'S1', phash: 'ffff' }, { imageId: 'IMG-2', sellerId: 'S2', phash: 'fffe' }] }] })) };
const runtime = { verdictStore: { get: vi.fn(async (id) => (id === 'SV-1' ? { verdictId: 'SV-1', action: 'flag' } : null)) } };
const seed = async (scan, extra = {}) => { await db.insert('safety_scans', 'scan_id', scan.scanId, { requestedAt: '2026-12-07T10:00:00Z', status: 'done', ...scan, ...extra }); };

beforeAll(async () => {
  process.env.SAFETY_ADMIN_TOKEN = TOKEN;
  store = new ScanStore({ getDb: () => db });
  scanning = { scanStore: store, scanRequester: requester, phashIndex };
  await seed({ scanId: 'SCN-L', checkpoint: 'listing', targetId: 'L1', sellerId: 'S1', action: 'allow', wouldBeAction: 'flag', requestedAt: '2026-12-07T10:00:01Z' });
  await seed({ scanId: 'SCN-I', checkpoint: 'image', targetId: 'IMG-1', sellerId: 'S1', action: 'flag', wouldBeAction: 'block', verdictId: 'SV-1', caseId: 'CASE-1', sampledCaseId: null, summary: { forensicSummary: { c2pa: 'not_computed' } }, requestedAt: '2026-12-07T10:00:02Z' });
  await seed({ scanId: 'SCN-X', checkpoint: 'image', targetId: 'IMG-MISSING', sellerId: 'S2', action: 'allow', wouldBeAction: 'allow', requestedAt: '2026-12-07T10:00:03Z' });
  await db.insert('seller_images', 'image_id', 'IMG-1', { imageId: 'IMG-1', imageData: `data:image/png;base64,${PNG}` });
  const app = express();
  app.use(express.json());
  app.use('/scans', createScansRouter({ getScanning: () => (disabled ? null : scanning), getRuntime: () => runtime, getDb: () => db }));
  server = app.listen(0);
  base = `http://127.0.0.1:${server.address().port}/scans`;
});
afterAll(() => { server.close(); delete process.env.SAFETY_ADMIN_TOKEN; });
const get = (p, token = TOKEN) => fetch(base + p, { headers: token ? { 'x-safety-admin-token': token } : {} });
const post = (p, body, token = TOKEN) => fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { 'x-safety-admin-token': token } : {}) }, body: JSON.stringify(body) });

describe('scans API', () => {
  it('401 without the admin token on every GET', async () => {
    for (const p of ['/', '/stats', '/clusters', '/SCN-I', '/SCN-I/media']) expect((await get(p, null)).status, p).toBe(401);
  });

  it('lists with filters, including wouldBe', async () => {
    const all = (await (await get('/')).json()).data.scans;
    expect(all.map(s => s.scanId)).toEqual(['SCN-X', 'SCN-I', 'SCN-L']);
    const byCp = (await (await get('/?checkpoint=listing')).json()).data.scans;
    expect(byCp.map(s => s.scanId)).toEqual(['SCN-L']);
    expect((await (await get('/?wouldBe=block')).json()).data.scans.map(s => s.scanId)).toEqual(['SCN-I']);
    expect((await (await get('/?action=allow&sellerId=S2')).json()).data.scans.map(s => s.scanId)).toEqual(['SCN-X']);
    expect((await (await get('/?limit=1')).json()).data.scans).toHaveLength(1);
  });

  it('stats are grouped by checkpoint', async () => {
    const { data } = await (await get('/stats')).json();
    expect(data.byCheckpoint.listing).toMatchObject({ total: 1, byAction: { allow: 1, flag: 0, escalate: 0, block: 0 }, byWouldBe: { flag: 1 }, byStatus: { done: 1 } });
    expect(data.byCheckpoint.image.total).toBe(2);
  });

  it('clusters omit phash and pass truncated through', async () => {
    const body = await (await get('/clusters?maxDistance=4')).json();
    expect(phashIndex.clusters).toHaveBeenCalledWith({ maxDistance: 4 });
    expect(body.data.truncated).toBe(true);
    expect(body.data.clusters[0]).toEqual({ sellerCount: 2, members: [{ imageId: 'IMG-1', sellerId: 'S1' }, { imageId: 'IMG-2', sellerId: 'S2' }] });
    expect(JSON.stringify(body)).not.toContain('phash');
  });

  it('detail includes the verdict and case ids; 404 for unknown', async () => {
    const { data } = await (await get('/SCN-I')).json();
    expect(data.verdict).toMatchObject({ verdictId: 'SV-1' });
    expect(data).toMatchObject({ caseId: 'CASE-1', sampledCaseId: null });
    expect(data.scan.summary.forensicSummary.c2pa).toBe('not_computed');
    expect((await (await get('/SCN-L')).json()).data.verdict).toBeNull();
    expect((await get('/SCN-NOPE')).status).toBe(404);
  });

  it('media: 404 for listing and missing row, data URL with no-store for an image', async () => {
    const l = await get('/SCN-L/media');
    expect(l.status).toBe(404);
    expect((await l.json()).error).toBe('no_media');
    expect((await get('/SCN-X/media')).status).toBe(404);
    const ok = await get('/SCN-I/media');
    expect(ok.status).toBe(200);
    expect(ok.headers.get('cache-control')).toBe('no-store');
    const { data } = await ok.json();
    expect(data.mimeType).toBe('image/png');
    expect(data.dataUrl).toBe(`data:image/png;base64,${PNG}`);
  });

  it('media: 422 for undecodable bytes', async () => {
    await db.insert('seller_images', 'image_id', 'IMG-BAD', { imageId: 'IMG-BAD', imageData: 'not base64 !!' });
    await seed({ scanId: 'SCN-BAD', checkpoint: 'document', targetId: 'IMG-BAD', requestedAt: '2026-12-07T09:00:00Z' });
    const r = await get('/SCN-BAD/media');
    expect(r.status).toBe(422);
    expect((await r.json()).error).toBe('invalid_media');
  });

  it('rescan needs the admin token and an actor, then calls the requester', async () => {
    expect((await post('/SCN-I/rescan', { actor: 'ana' }, null)).status).toBe(401);
    expect((await post('/SCN-I/rescan', {})).status).toBe(400);
    expect((await post('/SCN-NOPE/rescan', { actor: 'ana' })).status).toBe(404);
    expect(requester.requestScan).not.toHaveBeenCalled();
    const r = await post('/SCN-I/rescan', { actor: 'ana' });
    expect(r.status).toBe(202);
    expect((await r.json()).data.scanId).toBe('SCN-NEW');
    expect(requester.requestScan).toHaveBeenCalledWith({ checkpoint: 'image', targetId: 'IMG-1', sellerId: 'S1', reason: 'manual_rescan', requestedBy: 'ana' });
  });

  it('rescan validates actor and reason bounds and forwards the note', async () => {
    requester.requestScan.mockClear();
    const long = 'x'.repeat(201);
    for (const body of [{}, { actor: '' }, { actor: long }, { actor: 7 }]) {
      const r = await post('/SCN-I/rescan', body);
      expect(r.status).toBe(400);
      expect((await r.json()).error).toBe('invalid_actor');
    }
    for (const reason of ['', long, 5]) {
      const r = await post('/SCN-I/rescan', { actor: 'ana', reason });
      expect(r.status).toBe(400);
      expect((await r.json()).error).toBe('invalid_reason');
    }
    expect(requester.requestScan).not.toHaveBeenCalled();
    await post('/SCN-I/rescan', { actor: 'ana', reason: 'looks wrong' });
    expect(requester.requestScan).toHaveBeenCalledWith(expect.objectContaining({ requestedBy: 'ana', note: 'looks wrong', reason: 'manual_rescan' }));
  });

  it('rescan reports deduped: true', async () => {
    requester.requestScan.mockResolvedValueOnce({ scan: { scanId: 'SCN-OPEN' }, deduped: true });
    const { data } = await (await post('/SCN-I/rescan', { actor: 'ana' })).json();
    expect(data).toEqual({ scanId: 'SCN-OPEN', deduped: true });
  });

  it('clamps limit and maxDistance', async () => {
    phashIndex.clusters.mockClear();
    await get('/clusters?maxDistance=99'); await get('/clusters?maxDistance=-1'); await get('/clusters?maxDistance=abc');
    expect(phashIndex.clusters.mock.calls.map(c => c[0].maxDistance)).toEqual([10, 0, 6]);
    const spy = vi.spyOn(store, 'list');
    await get('/?limit=9999'); await get('/?limit=abc'); await get('/?limit=0');
    expect(spy.mock.calls.map(c => c[0].limit)).toEqual([500, 100, 1]);
    spy.mockRestore();
  });

  it('500 on handler errors, logged without leaking details; clusters 503 without a phash index', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const spy = vi.spyOn(store, 'list').mockRejectedValueOnce(new Error('db down'));
    const r = await get('/');
    expect(r.status).toBe(500);
    expect(await r.json()).toEqual({ success: false, error: 'scans_api_error' });
    expect(err).toHaveBeenCalledWith('[scans-api]', 'GET /', 'db down');
    spy.mockRestore(); err.mockRestore();
    const saved = scanning.phashIndex; scanning.phashIndex = undefined;
    try { expect((await get('/clusters')).status).toBe(503); } finally { scanning.phashIndex = saved; }
  });

  it('no response body contains dataBase64 or raw image bytes', async () => {
    for (const p of ['/', '/SCN-I', '/SCN-L', '/stats', '/clusters']) {
      const text = await (await get(p)).text();
      expect(text, p).not.toContain('dataBase64');
      expect(text, p).not.toContain(PNG);
    }
  });

  it('503 scanners_disabled when scanning is off (after auth)', async () => {
    disabled = true;
    try {
      for (const p of ['/', '/stats', '/clusters', '/SCN-I', '/SCN-I/media']) {
        const r = await get(p);
        expect(r.status, p).toBe(503);
        expect((await r.json()).error).toBe('scanners_disabled');
      }
      expect((await post('/SCN-I/rescan', { actor: 'ana' })).status).toBe(503);
      expect((await get('/', null)).status).toBe(401);
    } finally { disabled = false; }
  });
});
