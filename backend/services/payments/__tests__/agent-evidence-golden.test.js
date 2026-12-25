// Plan K4 ruling 16: facts, packets, strength, prompts, rows and views of a dispute without an agent are byte-identical to
// the code before agent facts existed (fixtures/representment-golden.json; see helpers/representment-golden.js).
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { representmentGolden } from './helpers/representment-golden.js';

const golden = JSON.parse(readFileSync(new URL('./fixtures/representment-golden.json', import.meta.url), 'utf8'));

describe('disputes without an agent', () => {
  it('covers every outcome of a submitted packet and the same system prompt for every dispute (not vacuous)', () => {
    expect(golden.disputes.length).toBeGreaterThan(10);
    expect(new Set(golden.disputes.map(d => d.state))).toEqual(new Set(['won', 'lost']));
    expect(golden.system).toHaveLength(1);
  });
  it('are argued, checked, stored and shown as before', async () => {
    expect(JSON.stringify(await representmentGolden())).toBe(JSON.stringify(golden));
  }, 60000);
});
