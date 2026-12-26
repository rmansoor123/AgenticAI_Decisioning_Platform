// seller verification Task 3: the sealed machine knows every switch of outside verification, so the baseline cannot pay for a check.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { sealMachine } from '../sealed.js';

const NAMES = [...new Set(readFileSync(new URL('../../../services/seller-risk/verification/config.js', import.meta.url), 'utf8').match(/SELLER_VERIFY_[A-Z_]+/g))];
afterEach(() => vi.unstubAllEnvs());

describe('sealMachine', () => {
  it('takes them away and gives them back', () => {
    expect(NAMES.length).toBe(10);
    for (const name of NAMES) vi.stubEnv(name, 'x');
    const sealed = sealMachine();
    const during = NAMES.filter(name => process.env[name] !== undefined);
    sealed.restore();
    expect(during).toEqual([]);
    expect(NAMES.every(name => process.env[name] === 'x')).toBe(true);
  });
});
