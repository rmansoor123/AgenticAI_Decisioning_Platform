// backend/agents/core/safety/__tests__/constants.test.js
import { describe, it, expect } from 'vitest';
import { scoreToAction, capByMode, mostSevere, toText, actionRank, DEFAULT_THRESHOLDS } from '../constants.js';

describe('safety constants', () => {
  it('maps scores to actions at threshold boundaries', () => {
    const t = { flag: 0.5, escalate: 0.7, block: 0.9 };
    expect(scoreToAction(0.49, t)).toBe('allow');
    expect(scoreToAction(0.5, t)).toBe('flag');
    expect(scoreToAction(0.7, t)).toBe('escalate');
    expect(scoreToAction(0.9, t)).toBe('block');
    expect(scoreToAction(1, DEFAULT_THRESHOLDS)).toBe('block');
  });

  it('caps actions by mode; shadow and non-enforcing modes always allow', () => {
    expect(capByMode('block', 'shadow')).toBe('allow');
    expect(capByMode('block', 'flag')).toBe('flag');
    expect(capByMode('escalate', 'block')).toBe('escalate');
    expect(capByMode('flag', 'escalate')).toBe('flag');
    expect(capByMode('block', 'draft')).toBe('allow');
    expect(capByMode('block', 'retired')).toBe('allow');
  });

  it('picks the most severe action', () => {
    expect(mostSevere([])).toBe('allow');
    expect(mostSevere(['flag', 'allow', 'escalate'])).toBe('escalate');
    expect(actionRank('block')).toBeGreaterThan(actionRank('escalate'));
  });

  it('stringifies and truncates content', () => {
    expect(toText(null)).toBe('');
    expect(toText({ a: 1 })).toBe('{"a":1}');
    expect(toText('x'.repeat(30), 10)).toHaveLength(10);
  });
});

describe('bandFloor', () => {
  it('is flag - 0.2, floored at 0', async () => {
    const { bandFloor } = await import('../constants.js');
    expect(bandFloor({ flag: 0.5 })).toBeCloseTo(0.3);
    expect(bandFloor({ flag: 0.1 })).toBe(0);
    expect(bandFloor(undefined)).toBeCloseTo(0.3);
  });
});
