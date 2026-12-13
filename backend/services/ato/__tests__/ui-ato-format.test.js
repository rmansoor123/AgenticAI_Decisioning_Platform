import { describe, it, expect } from 'vitest';
import { fmtTime, factorsText } from '../../../../src/components/ato/atoFormat.js';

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
});
