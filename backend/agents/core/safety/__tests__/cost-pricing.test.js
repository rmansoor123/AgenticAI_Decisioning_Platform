import { describe, it, expect, vi, afterEach } from 'vitest';
import costTrackerModule from '../../cost-tracker.js';

const { CostTracker } = costTrackerModule;
const trackers = [];
function tracker() {
  const t = new CostTracker();
  clearInterval(t.flushInterval);
  trackers.push(t);
  return t;
}

afterEach(() => { vi.restoreAllMocks(); trackers.length = 0; });

describe('CostTracker pricing (OpenAI models used by the safety layers)', () => {
  it('prices gpt-4o-mini at $0.15 per 1M input and $0.60 per 1M output tokens', () => {
    const t = tracker();
    expect(t.recordCost('T', 'gpt-4o-mini', 1_000_000, 0).costUsd).toBeCloseTo(0.15, 6);
    expect(t.recordCost('T', 'gpt-4o-mini', 0, 1_000_000).costUsd).toBeCloseTo(0.60, 6);
  });

  it('prices gpt-4o at $2.50 / $10.00 per 1M tokens', () => {
    const t = tracker();
    expect(t.recordCost('T', 'gpt-4o', 1_000_000, 0).costUsd).toBeCloseTo(2.5, 6);
    expect(t.recordCost('T', 'gpt-4o', 0, 1_000_000).costUsd).toBeCloseTo(10, 6);
  });

  it('warns once per unknown model when falling back to _default pricing', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const t = tracker();
    const model = `unknown-model-${Date.now()}`;
    t.recordCost('T', model, 10, 10);
    t.recordCost('T', model, 10, 10);
    const hits = warn.mock.calls.filter(c => String(c[0]).includes(model));
    expect(hits).toHaveLength(1);
    t.recordCost('T', 'gpt-4o-mini', 10, 10);
    expect(warn.mock.calls.filter(c => String(c[0]).includes('gpt-4o-mini'))).toHaveLength(0);
  });
});
