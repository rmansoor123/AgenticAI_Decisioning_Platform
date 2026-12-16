// backend/services/payments/simulator/personas.js — benign personas with guaranteed minimum counts (ruling 13), so every
// attack value class has a benign counterpart on every seed (simulator-leakage.test.js).
export const PERSONAS = Object.freeze(['regular', 'traveller', 'gifter', 'bulk_digital', 'household', 'new_legit', 'privacy']);
const SHARES = Object.freeze({ traveller: 0.10, gifter: 0.10, bulk_digital: 0.08, household: 0.10, new_legit: 0.07, privacy: 0.03 });
const MINIMUM = Object.freeze({ traveller: 2, gifter: 2, bulk_digital: 2, household: 4, new_legit: 2, privacy: 1 });

export function assignPersonas(count, rng) {
  const out = [];
  for (const [p, share] of Object.entries(SHARES)) for (let i = 0, n = Math.max(MINIMUM[p], Math.round(share * count)); i < n; i++) out.push(p);
  while (out.length < count) out.push('regular');
  return rng.shuffle(out.slice(0, count));
}
