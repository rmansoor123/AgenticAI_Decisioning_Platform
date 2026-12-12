import { describe, it, expect } from 'vitest';
import { maskToken, languageDerived, ratioText } from '../../../../src/components/trust-safety/governance/govFormat.js';

describe('governance UI helpers (task 12)', () => {
  it('maskToken never reveals more than the last 4 characters and nothing for short tokens', () => {
    expect(maskToken('')).toBe('');
    expect(maskToken('abcd')).toBe('••••');
    expect(maskToken('abcdefghijklmnop')).toBe('••••••••••••mnop');
    expect(maskToken('abcdefghijklmnop')).not.toContain('abcdefgh');
  });
  it('languageDerived is true for country_proxy/mixed source or any proxy group, false for locale', () => {
    expect(languageDerived({ source: 'country_proxy', groups: [] })).toBe(true);
    expect(languageDerived({ source: 'mixed', groups: [] })).toBe(true);
    expect(languageDerived({ source: 'locale', groups: [{ key: 'en', proxy: true }] })).toBe(true);
    expect(languageDerived({ source: 'locale', groups: [{ key: 'en' }] })).toBe(false);
    expect(languageDerived(undefined)).toBe(false);
  });
  it('ratioText prints the published value to 2 dp and an em dash otherwise', () => {
    expect(ratioText(0.8)).toBe('0.80');
    expect(ratioText(null)).toBe('—');
  });
});
