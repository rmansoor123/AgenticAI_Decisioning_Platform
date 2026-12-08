// backend/evaluation/safety/classifier/__tests__/cli-args.test.js
import { describe, it, expect } from 'vitest';
import { parseFlags } from '../cli-args.js';

const SPEC = { 'max-usd': 'value', promote: 'boolean' };

describe('parseFlags', () => {
  it('parses value and boolean flags', () => {
    expect(parseFlags(['--max-usd', '2', '--promote'], SPEC)).toEqual({ help: false, values: { 'max-usd': '2', promote: true } });
    expect(parseFlags([], SPEC)).toEqual({ help: false, values: {} });
  });
  it('--help and -h win anywhere, even next to unknown flags', () => {
    expect(parseFlags(['--help'], SPEC)).toEqual({ help: true });
    expect(parseFlags(['--bogus', '-h'], SPEC)).toEqual({ help: true });
  });
  it('rejects unknown flags, positionals, repeats and missing values', () => {
    expect(() => parseFlags(['--max-usd', '2', '--batchs', '3'], SPEC)).toThrow(/unknown flag --batchs/);
    expect(() => parseFlags(['-x'], SPEC)).toThrow(/unexpected argument/);
    expect(() => parseFlags(['stray'], SPEC)).toThrow(/unexpected argument/);
    expect(() => parseFlags(['--promote', '--promote'], SPEC)).toThrow(/more than once/);
    expect(() => parseFlags(['--max-usd'], SPEC)).toThrow(/requires a value/);
    expect(() => parseFlags(['--max-usd', '--promote'], SPEC)).toThrow(/requires a value/);
    expect(() => parseFlags(['--constructor', 'x'], SPEC)).toThrow(/unknown flag/);
  });
});
