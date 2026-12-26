// backend/evaluation/buyer-risk/simulator/seeds.js — which seeds of the 6000s may be run, and for what (buyer risk B3a). Each world is made for a stated
// purpose, so that held-out seeds cannot be run by accident: only the later measurement says 'held_out', once.
const range = (from, to) => Object.freeze(Array.from({ length: to - from + 1 }, (_, i) => from + i));
export const SEEDS = Object.freeze({ test: range(6901, 6920), development: range(6401, 6406), held_out: range(6201, 6206) });

const fault = (code) => Object.assign(new Error(code), { code });

export function assertSeed(seed, purpose = 'test') {
  if (!Object.hasOwn(SEEDS, purpose)) throw fault('purpose_unknown');
  if (SEEDS[purpose].includes(seed)) return seed;
  const [other] = Object.keys(SEEDS).filter(p => SEEDS[p].includes(seed));
  throw fault(other ? `seed_is_for_${other}` : 'seed_unknown');
}
