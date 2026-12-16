// Wire-format payments events for unit tests (Tasks 4, 6, 9, 11). Hashes use a test-only key.
import { createKeyedHasher } from '../../../../agents/core/payment-risk/hashing.js';

export const TEST_KEY = 'ab'.repeat(32);
export const hasher = createKeyedHasher(TEST_KEY);
export const TS = '2026-12-10T12:00:00.000Z';

export function checkoutEvent(over = {}) {
  return {
    schemaVersion: 1, eventId: 'PCE-TEST-000001', checkoutId: 'CHK-TEST-000001', ts: TS, runId: 'PSIM-TEST', simulated: true,
    buyerId: 'BYR-ABCDEFGHIJ', account: { createdAt: '2026-01-02T00:00:00.000Z', country: 'US' }, merchantId: 'SLR-TESTONE',
    card: { token: 'ctok_' + 'abcdefgh'.repeat(3), fingerprint: hasher.hash('card', 'vault:test:c1'), bin: '990001', last4: '4242' },
    device: { fingerprint: 'dfp_' + 'k'.repeat(24) }, ip: '100.72.0.10', network: { ipCountry: 'US', networkType: 'residential' },
    billing: { hash: hasher.hash('address', 'home one'), country: 'US' }, shipping: { hash: hasher.hash('address', 'home one'), country: 'US' },
    amount: { value: 49.99, currency: 'USD' }, items: { count: 1, resaleClass: 'low' }, channel: 'web', ...over
  };
}

export function issuerEvent(over = {}) {
  return {
    schemaVersion: 1, eventId: 'PIE-TEST-000001', checkoutId: 'CHK-TEST-000001', ts: '2026-12-10T12:00:02.000Z', runId: 'PSIM-TEST', simulated: true,
    buyerId: 'BYR-ABCDEFGHIJ', decision: 'approved', responseCode: '00', threeDS: { outcome: 'frictionless' }, liabilityShift: true, ...over
  };
}
