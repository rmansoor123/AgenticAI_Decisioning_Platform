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
    const { clusters, truncated } = await idx.clusters();
    expect(truncated).toBe(false);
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
      scard: async (k) => (sets.get(k) || new Set()).size,
      sscan: async (k) => ['0', [...(sets.get(k) || [])]],
      hscan: async (k) => ['0', [...store].filter(([kk]) => kk.startsWith(`${k}|`)).flatMap(([kk, v]) => [kk.split('|')[1], v])]
    };
    const idx = new PhashIndex({ redisProvider: () => redis });
    await idx.add({ imageId: 'I1', sellerId: 'S1', phash: 'aaaaaaaaaaaaaaaa' });
    expect(calls).toContain('hset');
    expect(calls.filter(c => c === 'sadd')).toHaveLength(8);
    expect((await idx.findSimilar('aaaaaaaaaaaaaaab'))[0].imageId).toBe('I1');
  });
  it('keeps an exact match under a flood of hashes sharing one band, and reports truncation', async () => {
    const idx = new PhashIndex({ maxCandidates: 50 });
    const flood = 'c3' + 'ff'.repeat(7);
    for (let i = 0; i < 300; i++) await idx.add({ imageId: `F${i}`, sellerId: `S${i}`, phash: flood });
    await idx.add({ imageId: 'EXACT', sellerId: 'SX', phash: 'c3' + '00'.repeat(7) });
    const { matches, truncated } = await idx.findSimilarDetailed('c3' + '00'.repeat(7));
    expect(matches[0]).toMatchObject({ imageId: 'EXACT', distance: 0 });
    expect(truncated).toBe(true);
  });
  it('propagates redis errors instead of splitting data into memory', async () => {
    const boom = async () => { throw new Error('redis down'); };
    const redis = { hset: boom, sadd: boom, scard: boom, sscan: boom, hmget: boom, hscan: boom };
    const idx = new PhashIndex({ redisProvider: () => redis });
    await expect(idx.add({ imageId: 'I1', sellerId: 'S1', phash: 'aaaaaaaaaaaaaaaa' })).rejects.toThrow('redis down');
    await expect(idx.findSimilar('aaaaaaaaaaaaaaaa')).rejects.toThrow('redis down');
    expect(idx.memEntries.size).toBe(0);
  });
  it('clusters beyond 200 members per band and ignores null sellers in sellerCount', async () => {
    const idx = new PhashIndex();
    for (let i = 0; i < 250; i++) await idx.add({ imageId: `M${i}`, sellerId: i === 249 ? 'OTHER' : 'S1', phash: 'aaaaaaaaaaaaaaaa' });
    await idx.add({ imageId: 'N1', sellerId: null, phash: '5555555555555555' });
    await idx.add({ imageId: 'N2', sellerId: null, phash: '5555555555555555' });
    const { clusters, truncated } = await idx.clusters();
    expect(truncated).toBe(false);
    expect(clusters).toHaveLength(1);
    expect(clusters[0].members).toHaveLength(250);
  });
  it('flags truncation when maxComparisons or limit is hit', async () => {
    const idx = new PhashIndex();
    for (let i = 0; i < 10; i++) await idx.add({ imageId: `M${i}`, sellerId: `S${i}`, phash: 'aaaaaaaaaaaaaaaa' });
    expect((await idx.clusters({ maxComparisons: 5 })).truncated).toBe(true);
    expect((await idx.clusters({ limit: 5 })).truncated).toBe(true);
  });
});

describe('PhashIndex clusters (event loop)', () => {
  it('compares each pair once and yields during long runs', async () => {
    const idx = new PhashIndex();
    for (let i = 0; i < 250; i++) await idx.add({ imageId: `M${String(i).padStart(3, '0')}`, sellerId: `S${i}`, phash: 'aaaaaaaaaaaaaaaa' });
    // 250*249/2 = 31125 unique pairs; counted once despite 8 shared bands. A cap just above it must not truncate.
    expect((await idx.clusters({ maxComparisons: 31125 })).truncated).toBe(false);
    expect((await idx.clusters({ maxComparisons: 31124 })).truncated).toBe(true);
  });
  it('hamming matches a reference popcount across halves', () => {
    expect(hamming('00000000ffffffff', '0000000000000000')).toBe(32);
    expect(hamming('8000000000000001', '0000000000000000')).toBe(2);
  });
});

describe('PhashIndex clusters yielding', () => {
  it('yields during skipped-pair iterations too (700 identical hashes)', async () => {
    const idx = new PhashIndex();
    for (let i = 0; i < 700; i++) await idx.add({ imageId: `M${String(i).padStart(3, '0')}`, sellerId: `S${i}`, phash: 'aaaaaaaaaaaaaaaa' });
    let yields = 0;
    await idx.clusters({ yieldFn: async () => { yields++; } });
    // 8 bands * 244,650 pairs = 1,957,200 iterations -> about 97 yields
    expect(yields).toBeGreaterThanOrEqual(90);
  });
});
