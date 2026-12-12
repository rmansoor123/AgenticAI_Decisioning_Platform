// backend/services/ato/simulator/rng.js — seeded randomness only (R10); reuses the classifier's mulberry32 seeding.
import { createHash } from 'crypto';
import { rngFor } from '../../../evaluation/safety/classifier/augment.js';

export const hashInt = (key) => parseInt(createHash('sha256').update(String(key)).digest('hex').slice(0, 8), 16);

export function createRng(key) {
  const next = rngFor(key);
  return {
    next,
    int: (a, b) => a + Math.floor(next() * (b - a + 1)),
    chance: (p) => next() < p,
    pick: (arr) => (arr.length ? arr[Math.floor(next() * arr.length)] : undefined),
    weighted: (pairs) => {
      let x = next() * pairs.reduce((s, [, w]) => s + w, 0);
      for (const [v, w] of pairs) { x -= w; if (x < 0) return v; }
      return pairs[pairs.length - 1][0];
    },
    shuffle: (arr) => {
      const a = [...arr];
      for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(next() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
      return a;
    }
  };
}
