import { describe, it, expect } from 'vitest';
import { NgramBaseline, START, END, MAX_TOOLS, MAX_GRAMS } from '../monitoring/ngram-baseline.js';

const NORMAL = ['get_payout_history', 'get_payout_velocity', 'check_bank_change_timing'];

function trained(runs = 40, seq = NORMAL) {
  const b = new NgramBaseline();
  for (let i = 0; i < runs; i++) b.observe(seq);
  return b;
}

describe('NgramBaseline', () => {
  it('learns a routine sequence: low surprise for it, high surprise for a reordering, threshold from its own history', () => {
    const b = trained();
    expect(b.runs).toBe(40);
    expect(START).toBe('<s>');
    expect(END).toBe('</s>');
    const usual = b.surprise(NORMAL);
    const reordered = b.surprise([NORMAL[2], NORMAL[0], NORMAL[1]]);
    expect(usual).toBeLessThan(0.1);
    expect(reordered).toBeGreaterThan(5);
    const threshold = b.threshold(0.99);
    expect(threshold).toBeGreaterThan(usual);
    expect(threshold).toBeLessThan(1);
    expect(reordered).toBeGreaterThan(threshold);
  });

  it('observe() returns the pre-update surprise (null for the very first run) and records it', () => {
    const b = new NgramBaseline();
    expect(b.observe(NORMAL)).toBe(null);
    const second = b.observe(NORMAL);
    expect(second).toBeCloseTo(0.4475, 3);
    expect(b.threshold(0.99)).toBeCloseTo(second, 6);
    expect(new NgramBaseline().threshold(0.99)).toBe(null);
  });

  it('reports tools it has never seen', () => {
    const b = trained(5);
    expect(b.unseenTools(['get_payout_history', 'send_wire', 'send_wire'])).toEqual(['send_wire']);
    expect([...b.tools].sort()).toEqual([...NORMAL].sort());
  });

  it('round-trips through JSON with identical scores', () => {
    const b = trained(12);
    const again = NgramBaseline.fromJSON(JSON.parse(JSON.stringify(b.toJSON())));
    expect(again.runs).toBe(12);
    expect(again.surprise(['get_payout_history', 'send_wire'])).toBeCloseTo(b.surprise(['get_payout_history', 'send_wire']), 10);
    expect(again.threshold(0.9)).toBeCloseTo(b.threshold(0.9), 10);
  });

  it('rejects an invalid order', () => {
    expect(() => new NgramBaseline({ n: 0 })).toThrow(/n must be/);
    expect(() => new NgramBaseline({ n: 6 })).toThrow(/n must be/);
  });

  it('rejects a non-positive or non-finite k', () => {
    for (const k of [0, -1, NaN, Infinity, '0.1']) expect(() => new NgramBaseline({ k })).toThrow(/k must be/);
  });

  it('stays within the tool and gram caps over 2000 runs on 400 tools, and unseen-tool runs stay finite and surprising', () => {
    const b = new NgramBaseline();
    let seed = 7;
    const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    for (let i = 0; i < 2000; i++) b.observe(Array.from({ length: 5 }, () => `tool_${Math.floor(rnd() * 400)}`));
    expect(b.tools.size).toBeLessThanOrEqual(MAX_TOOLS);
    expect(b.counts.size).toBeLessThanOrEqual(MAX_GRAMS);
    expect(b.contexts.size).toBeLessThanOrEqual(MAX_GRAMS);
    const unseen = b.surprise(['never_seen_a', 'never_seen_b']);
    expect(Number.isFinite(unseen)).toBe(true);
    expect(unseen).toBeGreaterThan(b.surprise([...b.tools].slice(0, 2)));
    expect(b.unseenTools(['never_seen_a'])).toEqual(['never_seen_a']);
  });

  it('trims an oversize baseline on load', () => {
    const counts = {}; const contexts = {};
    for (let i = 0; i < MAX_GRAMS + 500; i++) { counts[`g${i}`] = 1 + (i % 7); contexts[`c${i}`] = 1; }
    const tools = Array.from({ length: MAX_TOOLS + 50 }, (_, i) => `t${i}`);
    const b = NgramBaseline.fromJSON({ counts, contexts, tools, runs: 3 });
    expect(b.counts.size).toBe(MAX_GRAMS);
    expect(b.contexts.size).toBe(MAX_GRAMS);
    expect(b.tools.size).toBe(MAX_TOOLS);
    expect(NgramBaseline.fromJSON({ counts: 'x', contexts: null }).counts.size).toBe(0);
  });
});
