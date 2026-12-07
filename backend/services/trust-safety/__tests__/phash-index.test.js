import { describe, it, expect } from 'vitest';
import { PhashIndex, hamming } from '../media-forensics/phash-index.js';

describe('PhashIndex (memory)', () => {
  it('computes hamming distance on 64-bit hex', () => {
    expect(hamming('ffffffffffffffff', 'ffffffffffffffff')).toBe(0);
    expect(hamming('ffffffffffffffff', 'fffffffffffffffe')).toBe(1);
    expect(hamming('0000000000000000', 'ffffffffffffffff')).toBe(64);
  });
  it('finds near duplicates from other sellers only', async () => {
    const idx = new PhashIndex();
    await idx.add({ imageId: 'I1', sellerId: 'S1', phash: 'c3c3c3c3c3c3c3c3' });
    await idx.add({ imageId: 'I2', sellerId: 'S2', phash: 'c3c3c3c3c3c3c3c2' });
    await idx.add({ imageId: 'I3', sellerId: 'S1', phash: 'c3c3c3c3c3c3c3c3' });
    await idx.add({ imageId: 'I4', sellerId: 'S3', phash: '3c3c3c3c3c3c3c3c' });
    const hits = await idx.findSimilar('c3c3c3c3c3c3c3c3', { excludeSellerId: 'S1' });
    expect(hits.map(h => [h.imageId, h.distance])).toEqual([['I2', 1]]);
  });
  it('guarantees recall up to distance 7 (pigeonhole over 8 bands)', async () => {
    const idx = new PhashIndex();
    await idx.add({ imageId: 'A', sellerId: 'S2', phash: '0000000000000000' });
    const hits = await idx.findSimilar('7f00000000000000', { maxDistance: 7 });
    expect(hits[0]?.imageId).toBe('A');
  });
  it('builds cross-seller clusters', async () => {
    const idx = new PhashIndex();
    await idx.add({ imageId: 'I1', sellerId: 'S1', phash: 'aaaaaaaaaaaaaaaa' });
    await idx.add({ imageId: 'I2', sellerId: 'S2', phash: 'aaaaaaaaaaaaaaab' });
    await idx.add({ imageId: 'I3', sellerId: 'S1', phash: '5555555555555555' });
    const clusters = await idx.clusters();
    expect(clusters).toHaveLength(1);
    expect(clusters[0].sellerCount).toBe(2);
    expect(clusters[0].members.map(m => m.imageId).sort()).toEqual(['I1', 'I2']);
  });
  it('is idempotent on re-add', async () => {
    const idx = new PhashIndex();
    await idx.add({ imageId: 'I1', sellerId: 'S1', phash: 'aaaaaaaaaaaaaaaa' });
    await idx.add({ imageId: 'I1', sellerId: 'S1', phash: 'aaaaaaaaaaaaaaaa' });
    expect((await idx.findSimilar('aaaaaaaaaaaaaaaa')).length).toBe(1);
  });
  it('uses redis commands when a client is provided', async () => {
    const calls = [];
    const store = new Map();
    const sets = new Map();
    const redis = {
      hset: async (k, f, v) => { calls.push('hset'); store.set(`${k}|${f}`, v); },
      hmget: async (k, ...fs) => fs.map(f => store.get(`${k}|${f}`) ?? null),
      sadd: async (k, m) => { calls.push('sadd'); if (!sets.has(k)) sets.set(k, new Set()); sets.get(k).add(m); },
      smembers: async (k) => [...(sets.get(k) || [])],
      hgetall: async (k) => Object.fromEntries([...store].filter(([kk]) => kk.startsWith(`${k}|`)).map(([kk, v]) => [kk.split('|')[1], v]))
    };
    const idx = new PhashIndex({ redisProvider: () => redis });
    await idx.add({ imageId: 'I1', sellerId: 'S1', phash: 'aaaaaaaaaaaaaaaa' });
    expect(calls).toContain('hset');
    expect(calls.filter(c => c === 'sadd')).toHaveLength(8);
    expect((await idx.findSimilar('aaaaaaaaaaaaaaab'))[0].imageId).toBe('I1');
  });
});
