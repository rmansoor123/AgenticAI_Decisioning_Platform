// Task 2 (ruling 8): the single feature definition and its maths.
import { describe, it, expect } from 'vitest';
import { FEATURE_DEFS, FEATURE_IDS, FEATURES_VERSION, PARAMS, HISTORY_LOOKBACK, ramp, invRamp, applyTransform, computeFeatures } from '../features.js';
import { gatherInputs, HISTORY_KEYS } from '../context.js';
import { FRAUD_DECLINE_CODES, FAILED_THREE_DS, CARD_TYPES, RESALE_CLASSES, NETWORK_TYPES } from '../vocabulary.js';
import { MemoryCheckoutHistory } from './helpers/memory-history.js';

const T = '2026-12-10T12:00:00.000Z';
const at = (minutesBefore) => new Date(Date.parse(T) - minutesBefore * 60e3).toISOString();
const evt = (over = {}) => ({
  eventId: 'PCE-X-000100', checkoutId: 'CHK-X-000100', ts: T, runId: 'PCAL-1', simulated: true, accountId: 'ACC-1',
  account: { createdAt: '2026-01-01T00:00:00.000Z', country: 'US' }, merchantId: 'M-1',
  card: { token: 'ctok_' + 'a'.repeat(24), fingerprint: 'cfp_' + 'a'.repeat(32), bin: '990001', last4: '1234' },
  cardInfo: { brand: 'visa', type: 'credit', country: 'US' }, deviceKey: 'dvk_' + 'a'.repeat(32), ipKey: 'ipk_' + 'a'.repeat(32),
  network: { ipCountry: 'US', networkType: 'residential' }, billing: { hash: 'adr_' + 'a'.repeat(32), country: 'US' },
  shipping: { hash: 'adr_' + 'a'.repeat(32), country: 'US' }, amount: 40, currency: 'USD', items: { count: 1, resaleClass: 'low' }, channel: 'web', ...over
});
const row = (over) => ({ ts: at(30), checkoutId: 'CHK-X-0', accountId: 'ACC-1', cardFingerprint: 'cfp_' + 'a'.repeat(32), deviceKey: 'dvk_' + 'a'.repeat(32), ipKey: 'ipk_' + 'a'.repeat(32), bin: '990001', shippingHash: 'adr_' + 'a'.repeat(32), amount: 40, issuer: null, ...over });
const fp = (i) => 'cfp_' + String.fromCharCode(98 + (i % 15)).repeat(32);

describe('features.json (pay-features-v1)', () => {
  it('declares 19 unique features with known transforms and the shared vocabulary', () => {
    expect(FEATURES_VERSION).toBe('pay-features-v1');
    expect(FEATURE_IDS).toHaveLength(19);
    expect(new Set(FEATURE_IDS).size).toBe(19);
    for (const d of FEATURE_DEFS) expect(['identity', 'ramp', 'inv_ramp', 'lookup']).toContain(d.transform.kind);
    expect(PARAMS.fraudDeclineCodes).toEqual([...FRAUD_DECLINE_CODES]);
    expect(PARAMS.failedThreeDs).toEqual([...FAILED_THREE_DS]);
    const lookup = (id) => Object.keys(FEATURE_DEFS.find(d => d.id === id).transform.map).sort();
    expect(lookup('card_type')).toEqual([...CARD_TYPES].sort());
    expect(lookup('resale_class')).toEqual([...RESALE_CLASSES].sort());
    expect(lookup('network_risk')).toEqual([...NETWORK_TYPES].sort());
    expect(Object.keys(HISTORY_LOOKBACK).sort()).toEqual([...HISTORY_KEYS].sort());
  });
  it('ramp and invRamp clamp at both ends; lookup misses fall back to the default', () => {
    expect([ramp(1, 2, 6), ramp(4, 2, 6), ramp(9, 2, 6)]).toEqual([0, 0.5, 1]);
    expect([invRamp(0, 1, 30), invRamp(30, 1, 30)]).toEqual([1, 0]);
    expect(applyTransform({ kind: 'lookup', map: { a: 1 }, default: null }, 'b')).toBeNull();
    expect(applyTransform({ kind: 'ramp', from: 0, to: 1 }, null)).toBeNull();
  });
});

describe('computeFeatures', () => {
  it('a card-testing burst: many cards on one device and IP, small amounts, fraud declines before the event', async () => {
    const h = new MemoryCheckoutHistory();
    for (let i = 0; i < 7; i++) h.add(row({ ts: at(10 + i), cardFingerprint: fp(i), amount: 1.5, accountId: 'ACC-9', issuer: { eventId: `I${i}`, ts: at(9 + i), decision: 'declined', responseCode: '14', threeDS: 'not_attempted', liabilityShift: false } }));
    h.add(row({ ts: at(5), cardFingerprint: fp(8), amount: 2, issuer: { eventId: 'late', ts: at(-1), decision: 'declined', responseCode: '14', threeDS: 'not_attempted', liabilityShift: false } }));   // issuer after the event: ignored
    const e = evt({ amount: 2, items: { count: 1, resaleClass: 'digital' } });
    const inputs = await gatherInputs(e, h, { transient: { ip: '100.72.0.9' } });
    const { raw, signal } = computeFeatures(e, inputs);
    expect(raw.device_cards_h24).toBe(9);          // 8 earlier distinct cards (fp 0-6 and fp 8) + this card
    expect(signal.device_cards_h24).toBe(1);
    expect(raw.small_device_h1).toBe(9);           // 8 earlier small + this small one
    expect(raw.declines_device_h24).toBe(7);       // the late issuer result does not count
    expect(raw.ip_cards_h1).toBe(9);
    expect(raw.bin_small_m15).toBe(8);             // 8 rows: earlier small rows within 15 min (at(10)..at(15), at(5)) + this one
    expect(raw.resale_class).toBe('digital');
    expect(raw.ato_linked_ip).toBe(0);
  });
  it('rows outside a window or at/after the event never count; missing keys give null', async () => {
    const h = new MemoryCheckoutHistory({ rows: [row({ ts: at(61) }), row({ ts: T }), row({ ts: at(-5) })] });
    const e = evt();
    const { raw } = computeFeatures(e, await gatherInputs(e, h));
    expect(raw.card_velocity_h1).toBe(0);
    const noKeys = evt({ deviceKey: null, ipKey: null });
    const r2 = computeFeatures(noKeys, await gatherInputs(noKeys, h)).raw;
    expect([r2.device_cards_h24, r2.small_device_h1, r2.declines_device_h24, r2.ip_cards_h1, r2.ato_linked_ip]).toEqual([null, null, null, null, null]);
  });
  it('addresses, account age, history, baseline, country mismatch and linkage', async () => {
    const approved = (m, amount) => row({ ts: at(m), amount, issuer: { eventId: `A${m}`, ts: at(m - 1), decision: 'approved', responseCode: '00', threeDS: 'frictionless', liabilityShift: true } });
    const h = new MemoryCheckoutHistory({ rows: [approved(3000, 40), approved(2000, 60)], linked: ['198.19.0.7'] });
    let e = evt({ shipping: { hash: 'adr_' + 'b'.repeat(32), country: 'DE' }, account: { createdAt: at(60 * 24 * 2), country: 'US' }, network: { ipCountry: 'DE', networkType: 'vpn' } });
    let r = computeFeatures(e, await gatherInputs(e, h, { transient: { ip: '198.19.0.7' } })).raw;
    expect(r.ship_bill_mismatch).toBe('cross_border');
    expect(r.account_age_days).toBe(2);
    expect(r.account_history_d90).toBe(2);
    expect(r.amount_vs_baseline).toBeNull();       // 2 priors < baselineMinPriors (3)
    expect(r.bin_ip_country).toBe('mismatch');
    expect(r.ato_linked_ip).toBe(1);
    h.add(approved(1000, 50));
    e = evt({ amount: 250, shipping: { hash: 'adr_' + 'b'.repeat(32), country: 'US' } });
    r = computeFeatures(e, await gatherInputs(e, h, { transient: { ip: '100.72.0.1' } })).raw;
    expect(r.ship_bill_mismatch).toBe('same_country');
    expect(r.amount_vs_baseline).toBe(5);          // 250 / median(40, 50, 60)
    expect(r.ato_linked_ip).toBe(0);
  });
  it('linkage unavailable -> null feature and an unavailable marker; truncation is recorded', async () => {
    const h = new MemoryCheckoutHistory({ linkageDown: true, rows: Array.from({ length: 3 }, (_, i) => row({ ts: at(5 + i) })) });
    const e = evt();
    const inputs = await gatherInputs(e, h, { transient: { ip: '100.72.0.1' }, cap: 2 });
    expect(inputs.unavailable).toEqual(['ato_linkage']);
    expect(inputs.truncated).toContain('card');
    expect(computeFeatures(e, inputs).raw.ato_linked_ip).toBeNull();
  });
  it('gatherInputs bounds every history read by the lookback window ending at the event ts', async () => {
    const h = new MemoryCheckoutHistory();
    await gatherInputs(evt(), h);
    expect(h.calls.map(c => c.by).sort()).toEqual([...HISTORY_KEYS].sort());
    for (const c of h.calls) { expect(c.untilIso).toBe(T); expect(c.sinceIso < T).toBe(true); }
  });
});
