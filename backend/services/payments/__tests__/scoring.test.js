// Task 5: the active weights file lives in the core weights directory and validates; bad files carry codes.
import { describe, it, expect } from 'vitest';
import { writeFileSync, mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { pathToFileURL } from 'url';
import { ACTIVE_WEIGHTS_FILE, PAYMENTS_WEIGHTS, loadPaymentsWeights, createPaymentsScorer, weightsUrl } from '../scoring.js';
import { MemoryCheckoutHistory } from '../../../agents/core/payment-risk/__tests__/helpers/memory-history.js';

describe('payments scoring wiring', () => {
  it('loads the active weights from agents/core/payment-risk/weights', () => {
    expect(ACTIVE_WEIGHTS_FILE).toMatch(/^pay-weights-v\d+\.json$/);
    expect(weightsUrl(ACTIVE_WEIGHTS_FILE).pathname).toContain('/agents/core/payment-risk/weights/');
    expect(PAYMENTS_WEIGHTS.version).toBe(ACTIVE_WEIGHTS_FILE.replace('.json', ''));
    expect(Object.isFrozen(PAYMENTS_WEIGHTS)).toBe(true);
  });
  it('bad files fail with a code', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'payw-'));
    writeFileSync(path.join(dir, 'a.json'), '{ nope');
    writeFileSync(path.join(dir, 'b.json'), JSON.stringify({ version: 'x', featuresVersion: 'pay-features-v1', weights: {} }));
    const codeOf = (f) => { try { loadPaymentsWeights(pathToFileURL(path.join(dir, f))); return null; } catch (e) { return e.code; } };
    expect(codeOf('a.json')).toBe('weights_parse');
    expect(codeOf('b.json')).toBe('weights_schema');
    expect(codeOf('missing.json')).toBe('ENOENT');
  });
  it('scores through the core with the transient IP', async () => {
    const s = createPaymentsScorer();
    const e = { eventId: 'E', checkoutId: 'CHK-1', ts: '2026-12-10T12:00:00.000Z', accountId: 'BYR-ABCD', account: { createdAt: '2026-01-01T00:00:00.000Z', country: 'US' }, card: { fingerprint: 'cfp_' + 'a'.repeat(32), bin: '990001' }, cardInfo: { type: 'credit', country: 'US' }, deviceKey: 'dvk_' + 'a'.repeat(32), ipKey: 'ipk_' + 'a'.repeat(32), network: { ipCountry: 'US', networkType: 'residential' }, billing: { hash: 'adr_' + 'a'.repeat(32), country: 'US' }, shipping: { hash: 'adr_' + 'a'.repeat(32), country: 'US' }, amount: 20, items: { count: 1, resaleClass: 'low' } };
    const r = await s.score(e, new MemoryCheckoutHistory({ linked: ['198.19.0.9'] }), { ip: '198.19.0.9' });
    expect(r.raw.ato_linked_ip).toBe(1);
    expect(r.weightsVersion).toBe(PAYMENTS_WEIGHTS.version);
  });
});
