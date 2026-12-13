import { describe, it, expect } from 'vitest';
import { fmtTime, factorsText, histogramBinBand } from '../../../../src/components/ato/atoFormat.js';

describe('ATO UI helpers (Task 12)', () => {
  it('formats ISO timestamps and rejects junk', () => {
    expect(fmtTime('2026-12-12T10:05:09.123Z')).toBe('2026-12-12 10:05:09');
    expect(fmtTime('not a date')).toBe('—');
    expect(fmtTime(null)).toBe('—');
  });
  it('summarises the top four factors', () => {
    const f = [{ feature: 'session_mismatch', points: 25 }, { feature: 'device_new', points: 20 }, { feature: 'action_sensitivity', points: 10 }, { feature: 'ip_abuse', points: 5 }, { feature: 'network_risk', points: 1.5 }];
    expect(factorsText(f)).toBe('session mismatch +25, device new +20, action sensitivity +10, ip abuse +5');
    expect(factorsText([])).toBe('—');
    expect(factorsText(undefined)).toBe('—');
  });
  it('colours a histogram bin by the band bounds the API reports (m1), not fixed numbers', () => {
    const live = { greyFrom: 31, highFrom: 80 };
    const bin = (from) => ({ from, to: from === 90 ? 100 : from + 9 });
    expect([0, 10, 20, 30, 40, 50, 60, 70, 80, 90].map(f => histogramBinBand(bin(f), live)))
      .toEqual(['low', 'low', 'low', 'grey', 'grey', 'grey', 'grey', 'grey', 'high', 'high']);
    // the fallback bands: a straddling bin takes the band most of its scores fall in
    expect([20, 30, 60, 70].map(f => histogramBinBand(bin(f), { greyFrom: 31, highFrom: 66 }))).toEqual(['low', 'grey', 'grey', 'high']);
    expect(histogramBinBand(bin(70), null)).toBeNull();
    expect(histogramBinBand(bin(70), { greyFrom: 'x', highFrom: 80 })).toBeNull();
  });
});
