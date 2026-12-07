// backend/services/trust-safety/media-forensics/phash-index.js
/** Perceptual-hash index for cross-seller image reuse (spec §5.5). 64-bit hashes, 8 exact-match
 *  bands of 8 bits: any two hashes within Hamming distance 7 share at least one band (pigeonhole). */
const BANDS = 8;

export function hamming(a, b) {
  let x = BigInt(`0x${a}`) ^ BigInt(`0x${b}`);
  let n = 0;
  while (x) { n += Number(x & 1n); x >>= 1n; }
  return n;
}
const bandsOf = (phash) => Array.from({ length: BANDS }, (_, i) => phash.slice(i * 2, i * 2 + 2));
const valid = (h) => typeof h === 'string' && /^[0-9a-f]{16}$/.test(h);

export class PhashIndex {
  constructor({ redisProvider = () => null, keyPrefix = 'safety:phash', maxCandidates = 2000 } = {}) {
    this.redisProvider = redisProvider;
    this.keyPrefix = keyPrefix;
    this.maxCandidates = maxCandidates;
    this.memEntries = new Map();
    this.memBands = new Map();
    this.warned = false;
  }

  _redis() {
    try { return this.redisProvider() || null; } catch { return null; }
  }

  _warn(err) {
    if (!this.warned) { this.warned = true; console.warn('[phash-index] redis unavailable, using memory:', err.message); }
  }

  async add({ imageId, sellerId, phash }) {
    if (!valid(phash) || !imageId) throw new Error('add requires imageId and a 16-hex phash');
    const entry = JSON.stringify({ sellerId: sellerId ?? null, phash });
    const redis = this._redis();
    if (redis) {
      try {
        await redis.hset(`${this.keyPrefix}:entries`, imageId, entry);
        for (const [i, band] of bandsOf(phash).entries()) await redis.sadd(`${this.keyPrefix}:band:${i}:${band}`, imageId);
        return;
      } catch (err) { this._warn(err); }
    }
    this.memEntries.set(imageId, entry);
    for (const [i, band] of bandsOf(phash).entries()) {
      const k = `${i}:${band}`;
      if (!this.memBands.has(k)) this.memBands.set(k, new Set());
      this.memBands.get(k).add(imageId);
    }
  }

  async _candidates(phash) {
    const ids = new Set();
    const redis = this._redis();
    for (const [i, band] of bandsOf(phash).entries()) {
      let members = [];
      if (redis) {
        try { members = await redis.smembers(`${this.keyPrefix}:band:${i}:${band}`); } catch (err) { this._warn(err); members = [...(this.memBands.get(`${i}:${band}`) || [])]; }
      } else members = [...(this.memBands.get(`${i}:${band}`) || [])];
      for (const m of members) { ids.add(m); if (ids.size >= this.maxCandidates) return [...ids]; }
    }
    return [...ids];
  }

  async _entries(ids) {
    if (ids.length === 0) return [];
    const redis = this._redis();
    let raw;
    if (redis) {
      try { raw = await redis.hmget(`${this.keyPrefix}:entries`, ...ids); } catch (err) { this._warn(err); }
    }
    raw = raw || ids.map(id => this.memEntries.get(id) ?? null);
    return ids.map((imageId, i) => (raw[i] ? { imageId, ...JSON.parse(raw[i]) } : null)).filter(Boolean);
  }

  async findSimilar(phash, { excludeSellerId = null, maxDistance = 6, limit = 20 } = {}) {
    if (!valid(phash)) return [];
    const entries = await this._entries(await this._candidates(phash));
    return entries
      .filter(e => excludeSellerId === null || e.sellerId !== excludeSellerId)
      .map(e => ({ ...e, distance: hamming(phash, e.phash) }))
      .filter(e => e.distance <= maxDistance)
      .sort((x, y) => x.distance - y.distance || x.imageId.localeCompare(y.imageId))
      .slice(0, limit);
  }

  async _all(limit) {
    const redis = this._redis();
    if (redis) {
      try {
        const all = await redis.hgetall(`${this.keyPrefix}:entries`);
        return Object.entries(all || {}).slice(0, limit).map(([imageId, v]) => ({ imageId, ...JSON.parse(v) }));
      } catch (err) { this._warn(err); }
    }
    return [...this.memEntries].slice(0, limit).map(([imageId, v]) => ({ imageId, ...JSON.parse(v) }));
  }

  async clusters({ maxDistance = 6, limit = 5000 } = {}) {
    const all = await this._all(limit);
    const parent = new Map(all.map(e => [e.imageId, e.imageId]));
    const find = (x) => { while (parent.get(x) !== x) { parent.set(x, parent.get(parent.get(x))); x = parent.get(x); } return x; };
    const byBand = new Map();
    for (const e of all) for (const [i, b] of bandsOf(e.phash).entries()) {
      const k = `${i}:${b}`;
      if (!byBand.has(k)) byBand.set(k, []);
      byBand.get(k).push(e);
    }
    for (const group of byBand.values()) {
      for (let i = 0; i < group.length && i < 200; i++) for (let j = i + 1; j < group.length && j < 200; j++) {
        if (hamming(group[i].phash, group[j].phash) <= maxDistance) parent.set(find(group[i].imageId), find(group[j].imageId));
      }
    }
    const groups = new Map();
    for (const e of all) {
      const r = find(e.imageId);
      if (!groups.has(r)) groups.set(r, []);
      groups.get(r).push(e);
    }
    return [...groups.values()]
      .map(members => ({ members, sellerCount: new Set(members.map(m => m.sellerId)).size }))
      .filter(c => c.sellerCount >= 2)
      .sort((a, b) => b.members.length - a.members.length);
  }
}
