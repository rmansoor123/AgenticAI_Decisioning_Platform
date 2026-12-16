// R3 / ruling 11: deterministic per-checkout scoring, p95 < 50 ms over 2,000 checkouts on an in-memory history.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { MemoryCheckoutHistory } from './helpers/memory-history.js';
import { scoreCheckout } from '../score-event.js';
import { percentiles } from '../../account-security/stats.js';

const V0 = JSON.parse(readFileSync(new URL('../weights/pay-weights-v0.json', import.meta.url), 'utf8'));
const T0 = Date.parse('2026-11-20T00:00:00.000Z');
const iso = (ms) => new Date(ms).toISOString();
const L = (n, len) => String.fromCharCode(97 + (n % 16)).repeat(len);

function event(i) {
  const a = i % 200;
  const burst = i % 25 === 0;   // every 25th checkout comes from one shared device with a new card (card-testing shape)
  return {
    eventId: `PCE-B-${i}`, checkoutId: `CHK-B-${i}`, ts: iso(T0 + 20 * 86400e3 + i * 1000), runId: 'BENCH', simulated: true, accountId: `ACC-${a}`,
    account: { createdAt: iso(T0 - 400 * 86400e3), country: 'US' }, merchantId: 'M-1',
    card: { token: 'ctok_' + L(a, 24), fingerprint: burst ? `cfp_${L(i, 30)}${L(i >> 4, 2)}` : 'cfp_' + L(a, 32), bin: '990001', last4: '1234' },
    cardInfo: { brand: 'visa', type: 'credit', country: 'US' }, deviceKey: burst ? 'dvk_' + 'p'.repeat(32) : 'dvk_' + L(a, 32), ipKey: 'ipk_' + L(a, 32),
    network: { ipCountry: 'US', networkType: burst ? 'hosting' : 'residential' }, billing: { hash: 'adr_' + L(a, 32), country: 'US' }, shipping: { hash: 'adr_' + L(a, 32), country: 'US' },
    amount: burst ? 1.5 : 40, currency: 'USD', items: { count: 1, resaleClass: burst ? 'digital' : 'low' }, channel: 'web'
  };
}

describe('scoreCheckout benchmark (in-memory history)', () => {
  it('scores 2,000 checkouts with p95 < 50 ms, deterministically, across bands', async () => {
    const history = new MemoryCheckoutHistory();
    for (let i = 0; i < 4000; i++) history.add({ ts: iso(T0 + i * 400e3), checkoutId: `H${i}`, accountId: `ACC-${i % 200}`, cardFingerprint: 'cfp_' + L(i % 200, 32), deviceKey: 'dvk_' + L(i % 200, 32), ipKey: 'ipk_' + L(i % 200, 32), bin: '990001', shippingHash: 'adr_' + L(i % 200, 32), amount: 40, issuer: { eventId: `HI${i}`, ts: iso(T0 + i * 400e3 + 2000), decision: 'approved', responseCode: '00', threeDS: 'not_attempted', liabilityShift: false } });
    const times = []; const bands = new Set(); const first = []; const second = [];
    for (let i = 0; i < 2000; i++) {
      const e = event(i);
      const s = await scoreCheckout({ event: e, history, transient: { ip: '100.72.0.1' }, weights: V0 });
      times.push(s.computedMs); bands.add(s.band); first.push(s.value);
      second.push((await scoreCheckout({ event: e, history, transient: { ip: '100.72.0.1' }, weights: V0 })).value);
      expect(s).toMatchObject({ weightsVersion: 'pay-weights-v0', featuresVersion: 'pay-features-v1' });
      history.add({ ts: e.ts, checkoutId: e.checkoutId, accountId: e.accountId, cardFingerprint: e.card.fingerprint, deviceKey: e.deviceKey, ipKey: e.ipKey, bin: e.card.bin, shippingHash: e.shipping.hash, amount: e.amount, issuer: null });
    }
    const p = percentiles(times);
    console.log(`[payments-benchmark] scoreCheckout p50 ${p.p50} ms, p95 ${p.p95} ms over ${p.samples} checkouts`);
    expect(p.samples).toBe(2000);
    expect(p.p95).toBeLessThan(50);
    expect(second).toEqual(first);
    expect(bands.has('low')).toBe(true);
    expect([...bands].some(b => b === 'high' || b === 'critical')).toBe(true);   // the shared-device bursts reach the floor
  });
});
