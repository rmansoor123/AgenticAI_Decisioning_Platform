// buyer risk B3a: the guard of the seeds. The held-out and development seeds are only shown to the guard, never run here.
import { it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { SEEDS, assertSeed } from '../seeds.js';
import { planBuyers } from '../plan.js';

it('held-out and development seeds throw unless the purpose is stated', () => {
  for (const seed of [6201, 6202, 6203, 6204, 6205, 6206]) {
    expect(() => planBuyers({ seed })).toThrow('seed_is_for_held_out');
    expect(() => planBuyers({ seed, purpose: 'development' })).toThrow('seed_is_for_held_out');
    expect(assertSeed(seed, 'held_out')).toBe(seed);
  }
  for (const seed of SEEDS.development) {
    expect(() => planBuyers({ seed })).toThrow('seed_is_for_development');
    expect(assertSeed(seed, 'development')).toBe(seed);
  }
  expect(() => planBuyers({ seed: 6901, purpose: 'held_out' })).toThrow('seed_is_for_test');
});
it('no other seed is run, whatever is asked', () => {
  for (const seed of [undefined, null, '6901', 6901.5, 0, 5201, 5401, 6200, 6207, 6921, NaN]) for (const purpose of ['test', 'development', 'held_out']) expect(() => assertSeed(seed, purpose)).toThrow('seed_unknown');
  for (const purpose of [null, 'all', 'toString', true]) expect(() => assertSeed(6901, purpose)).toThrow('purpose_unknown');
});
it('the numbers are in one versioned file that says that they are assumptions', () => {
  const file = JSON.parse(readFileSync(new URL('../assumptions-v3.json', import.meta.url), 'utf8'));
  expect(file.version).toBe('buyer-simulator-v3');
  expect(planBuyers({ seed: 6901 }).version).toBe(file.version);
  expect(file.note.join(' ')).toMatch(/No measurement may give the outcome of a dispute any weight/);
  for (const [group, { fraud }] of Object.entries(file.groups)) if (fraud) {
    expect(file.difficulty[group].expected).toMatch(/^(easy|middle|hard|leaves no trace)/);
    expect(file.difficulty[group].measured).toMatch(/\d/);
  }
  expect(file.note.join(' ')).toMatch(/HIGH FIGURES COME FROM THE SIMULATOR/);
  expect(file.note[0]).toMatch(/^EVERY NUMBER HERE IS AN ASSUMPTION/);
});
