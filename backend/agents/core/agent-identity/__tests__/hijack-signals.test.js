// plan K5 Task 6: the signal that came after K2, and that every combination known before keeps its level.
import { describe, it, expect } from 'vitest';
import { HIJACK_SIGNALS as K2_SIGNALS, hijackLevel as k2Level } from '../verification.js';
import { FIRST_MET, HIJACK_SIGNALS, hijackLevel } from '../hijack-signals.js';

const subsets = (list) => list.reduce((all, s) => [...all, ...all.map(x => [...x, s])], [[]]);

describe('hijack signals', () => {
  it('are those of K2 and the new one, which has no place in the older list', () => {
    expect(HIJACK_SIGNALS).toEqual(['page_injection', 'page_counterparty_match', 'category_outside_agent', 'purpose_no_purchase', 'first_met_on_flagged_page']);
    expect(Object.isFrozen(HIJACK_SIGNALS)).toBe(true);
    expect(K2_SIGNALS).not.toContain(FIRST_MET);
  });
  it('every combination without the new signal keeps its level', () => {
    for (const s of subsets(K2_SIGNALS)) expect([s, hijackLevel(s)]).toEqual([s, k2Level(s)]);
  });
  it('the new signal gives level 3 with an injected page and 2 without one, and never lowers a level', () => {
    for (const s of subsets(K2_SIGNALS)) expect([s, hijackLevel([...s, FIRST_MET])]).toEqual([s, s.includes('page_injection') || s.includes('page_counterparty_match') ? 3 : 2]);
  });
  it('refuses what it does not know', () => {
    for (const bad of [null, 'page_injection', ['nonsense'], [FIRST_MET, 'nonsense']]) expect(() => hijackLevel(bad)).toThrow('hijack_signal_unknown');
  });
});
