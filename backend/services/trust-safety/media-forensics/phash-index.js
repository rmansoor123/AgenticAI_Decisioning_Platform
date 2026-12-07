// backend/services/trust-safety/media-forensics/phash-index.js
/** Perceptual-hash index for cross-seller image reuse (spec §5.5). 64-bit hashes, 8 exact-match
 *  bands of 8 bits: any two hashes within Hamming distance 7 share at least one band (pigeonhole). */
const BANDS = 8;

const popcount32 = (v) => {
  v -= (v >>> 1) & 0x55555555;
  v = (v & 0x33333333) + ((v >>> 2) & 0x33333333);
  return (((v + (v >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
};
export function hamming(a, b) {
  const hi = (parseInt(a.slice(0, 8), 16) ^ parseInt(b.slice(0, 8), 16)) >>> 0;
  const lo = (parseInt(a.slice(8, 16), 16) ^ parseInt(b.slice(8, 16), 16)) >>> 0;
  return popcount32(hi) + popcount32(lo);
}
const bandsOf = (phash) => Array.from({ length: BANDS }, (_, i) => phash.slice(i * 2, i * 2 + 2));
const valid = (h) => typeof h === 'string' && /^[0-9a-f]{16}$/.test(h);

const SCAN_COUNT = 500;
const HMGET_BATCH = 500;

/** Redis errors propagate when a client is provided; memory mode is only used when the provider returns null. */
export class PhashIndex {
  constructor({ redisProvider = () => null, keyPrefix = 'safety:phash', maxCandidates = 20000 } = {}) {
    this.redisProvider = redisProvider;
    this.keyPrefix = keyPrefix;
    this.maxCandidates = maxCandidates;
    this.memEntries = new Map();
    this.memBands = new Map();
  }

  _redis() { return this.redisProvider() || null; }

  async add({ imageId, sellerId, phash }) {
    if (!valid(phash) || !imageId) throw new Error('add requires imageId and a 16-hex phash');
    const entry = JSON.stringify({ sellerId: sellerId ?? null, phash });
    const redis = this._redis();
    if (redis) {
      await redis.hset(`${this.keyPrefix}:entries`, imageId, entry);
      for (const [i, band] of bandsOf(phash).entries()) await redis.sadd(`${this.keyPrefix}:band:${i}:${band}`, imageId);
      return;
    }
    this.memEntries.set(imageId, entry);
    for (const [i, band] of bandsOf(phash).entries()) {
      const k = `${i}:${band}`;
      if (!this.memBands.has(k)) this.memBands.set(k, new Set());
      this.memBands.get(k).add(imageId);
    }
  }

  /** Collects candidate ids band by band (smallest bands first so a hot band cannot crowd out rare ones), capped at maxCandidates. */
  async _candidates(phash, redis) {
    const ids = new Set();
    let truncated = false;
    const bands = [];
    for (const [i, band] of bandsOf(phash).entries()) {
      const key = redis ? `${this.keyPrefix}:band:${i}:${band}` : `${i}:${band}`;
      const size = redis ? Number(await redis.scard(key)) || 0 : (this.memBands.get(key)?.size || 0);
      bands.push({ key, size });
    }
    bands.sort((a, b) => a.size - b.size);
    const take = (id) => {
      if (ids.has(id)) return true;
      if (ids.size >= this.maxCandidates) { truncated = true; return false; }
      ids.add(id);
      return true;
    };
    for (const { key, size } of bands) {
      if (size === 0) continue;
      if (redis) {
        let cursor = '0';
        do {
          const [next, members] = await redis.sscan(key, cursor, 'COUNT', SCAN_COUNT);
          cursor = String(next);
          for (const m of members) if (!take(m)) break;
          if (truncated) break;
        } while (cursor !== '0');
      } else {
        for (const m of this.memBands.get(key)) if (!take(m)) break;
      }
      if (truncated) break;
    }
    return { ids: [...ids], truncated };
  }

  async _entries(ids, redis) {
    const out = [];
    for (let o = 0; o < ids.length; o += HMGET_BATCH) {
      const batch = ids.slice(o, o + HMGET_BATCH);
      const raw = redis ? await redis.hmget(`${this.keyPrefix}:entries`, ...batch) : batch.map(id => this.memEntries.get(id) ?? null);
      batch.forEach((imageId, i) => { if (raw[i]) out.push({ imageId, ...JSON.parse(raw[i]) }); });
    }
    return out;
  }

  async findSimilarDetailed(phash, { excludeSellerId = null, maxDistance = 6, limit = 20 } = {}) {
    if (!valid(phash)) return { matches: [], truncated: false };
    const redis = this._redis();
    const { ids, truncated } = await this._candidates(phash, redis);
    const entries = await this._entries(ids, redis);
    const matches = entries
      .filter(e => excludeSellerId === null || e.sellerId !== excludeSellerId)
      .map(e => ({ ...e, distance: hamming(phash, e.phash) }))
      .filter(e => e.distance <= maxDistance)
      .sort((x, y) => x.distance - y.distance || x.imageId.localeCompare(y.imageId))
      .slice(0, limit);
    return { matches, truncated };
  }

  async findSimilar(phash, opts = {}) {
    return (await this.findSimilarDetailed(phash, opts)).matches;
  }

  async _all(limit) {
    const redis = this._redis();
    if (!redis) {
      const all = [...this.memEntries];
      return { entries: all.slice(0, limit).map(([imageId, v]) => ({ imageId, ...JSON.parse(v) })), truncated: all.length > limit };
    }
    const entries = [];
    const seen = new Set();
    let truncated = false;
    let cursor = '0';
    do {
      const [next, flat] = await redis.hscan(`${this.keyPrefix}:entries`, cursor, 'COUNT', SCAN_COUNT);
      cursor = String(next);
      for (let i = 0; i < flat.length; i += 2) {
        if (seen.has(flat[i])) continue;
        if (entries.length >= limit) { truncated = true; break; }
        seen.add(flat[i]);
        entries.push({ imageId: flat[i], ...JSON.parse(flat[i + 1]) });
      }
    } while (cursor !== '0' && !truncated);
    return { entries, truncated };
  }

  async clusters({ maxDistance = 6, limit = 5000, maxComparisons = 300_000, yieldFn = () => new Promise(r => setImmediate(r)) } = {}) {
    const { entries: all, truncated: entriesTruncated } = await this._all(limit);
    let truncated = entriesTruncated;
    const parent = new Map(all.map(e => [e.imageId, e.imageId]));
    const find = (x) => { while (parent.get(x) !== x) { parent.set(x, parent.get(parent.get(x))); x = parent.get(x); } return x; };
    const byBand = new Map();
    for (const e of all) for (const [i, b] of bandsOf(e.phash).entries()) {
      const k = `${i}:${b}`;
      if (!byBand.has(k)) byBand.set(k, []);
      byBand.get(k).push(e);
    }
    let comparisons = 0;
    const seenPairs = new Set();
    let iterations = 0;
    outer:
    for (const group of byBand.values()) {
      for (let i = 0; i < group.length; i++) for (let j = i + 1; j < group.length; j++) {
        if (++iterations % 20000 === 0) await yieldFn();
        const [x, y] = group[i].imageId < group[j].imageId ? [group[i].imageId, group[j].imageId] : [group[j].imageId, group[i].imageId];
        const pk = `${x}|${y}`;
        if (seenPairs.has(pk)) continue;
        if (comparisons >= maxComparisons) { truncated = true; break outer; }
        seenPairs.add(pk);
        comparisons++;
        if (hamming(group[i].phash, group[j].phash) <= maxDistance) parent.set(find(group[i].imageId), find(group[j].imageId));
      }
    }
    const groups = new Map();
    for (const e of all) {
      const r = find(e.imageId);
      if (!groups.has(r)) groups.set(r, []);
      groups.get(r).push(e);
    }
    const clusters = [...groups.values()]
      .map(members => ({ members, sellerCount: new Set(members.map(m => m.sellerId).filter(s => s !== null && s !== undefined)).size }))
      .filter(c => c.sellerCount >= 2)
      .sort((a, b) => b.members.length - a.members.length);
    return { clusters, truncated };
  }
}
