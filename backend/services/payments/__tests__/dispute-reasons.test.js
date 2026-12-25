// Plan P3 Task 2: the committed reason table is valid, unverified (spec §8 rule), covers every network of the synthetic BIN
// table and every category per network.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { REASONS, REASONS_VERSION, reasonCategoryOf, isKnownReason, responseDaysOf, reasonCodesFor } from '../disputes/reasons.js';
import { NETWORKS } from '../../../agents/core/payment-risk/dispute-event.js';
import { REASON_CATEGORIES } from '../../../agents/core/payment-risk/disputes.js';

describe('dispute-reasons-v1', () => {
  it('is unverified, versioned and complete', () => {
    expect(REASONS_VERSION).toBe('dispute-reasons-v1');
    expect(REASONS.verified).toBe(false);
    expect(REASONS.escalateDays).toBe(3);
    expect(REASONS.decisionDays).toBe(5);
    const brands = new Set(JSON.parse(readFileSync(new URL('../config/synthetic-bins.json', import.meta.url), 'utf8')).bins.map(b => b.brand));
    expect([...brands].sort()).toEqual([...NETWORKS].sort());
    for (const n of NETWORKS) for (const c of REASON_CATEGORIES) expect(reasonCodesFor(n, c).length).toBeGreaterThan(0);
  });
  it('looks codes up per network only', () => {
    expect(reasonCategoryOf('visa', '10.4')).toBe('fraud');
    expect(reasonCategoryOf('mastercard', '4837')).toBe('fraud');
    expect(reasonCategoryOf('visa', '4837')).toBeNull();
    expect(reasonCategoryOf('visa', 'constructor')).toBeNull();
    expect(isKnownReason('amex', 'C08')).toBe(true);
    expect(isKnownReason('diners', '10.4')).toBe(false);
    expect(responseDaysOf('fraud')).toBe(20);
    expect(responseDaysOf('nope')).toBeNull();
  });
});
