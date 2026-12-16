// Ruling 12: high/critical only, deterministic digit-free id, no identity data, bounded, never through emitRiskEvent.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { createRiskEventWriter, riskEventIdFor } from '../risk-events.js';

const checkout = (id = 'CHK-R-000001') => ({ checkoutId: id, ts: '2026-12-10T12:00:00.000Z', runId: 'PSIM-R', simulated: true, merchantId: 'SLR-ONE', buyerId: 'BYR-ABCDEFGHIJ', cardToken: 'ctok_x', cardFingerprint: 'cfp_x', billingHash: 'adr_x', deviceKey: 'dvk_x', ipKey: 'ipk_x' });
const score = (band) => ({ value: band === 'low' ? 10 : 75, band, weightsVersion: 'pay-weights-v0', featuresVersion: 'pay-features-v1' });

describe('risk events', () => {
  it('writes exactly the whitelisted row for high and critical only', async () => {
    const db = fakeQueryDb();
    const w = createRiskEventWriter({ getDb: () => db });
    expect(await w.write({ checkout: checkout(), score: score('low') })).toBe('skipped_band');
    expect(await w.write({ checkout: checkout(), score: score('grey') })).toBe('skipped_band');
    expect(await w.write({ checkout: checkout(), score: score('high') })).toBe('written');
    expect(await w.write({ checkout: checkout(), score: score('high') })).toBe('exists');
    expect(await w.write({ checkout: checkout('CHK-R-000002'), score: score('critical') })).toBe('written');
    const rows = [...db.tables.get('risk_events').values()].map(r => r.data);
    expect(rows).toHaveLength(2);
    expect(Object.keys(rows[0]).sort()).toEqual(['createdAt', 'domain', 'eventId', 'eventType', 'merchantId', 'metadata', 'riskScore', 'runId', 'simulated']);
    expect(Object.keys(rows[0].metadata).sort()).toEqual(['band', 'checkoutId', 'featuresVersion', 'weightsVersion']);
    expect(rows[0]).toMatchObject({ domain: 'payments', eventType: 'CHECKOUT_SCORED', merchantId: 'SLR-ONE', createdAt: '2026-12-10T12:00:00.000Z', runId: 'PSIM-R', simulated: true });
    expect(JSON.stringify(rows)).not.toMatch(/BYR-|ctok_|cfp_|adr_|dvk_|ipk_/);
    expect(riskEventIdFor('CHK-R-000001')).toMatch(/^RE-PAY-[a-p]{16}$/);
    expect(riskEventIdFor('CHK-R-000001')).toBe(riskEventIdFor('CHK-R-000001'));
    expect(riskEventIdFor('CHK-R-000001')).not.toBe(riskEventIdFor('CHK-R-000002'));
  });
  it('caps at maxPerHour in a rolling hour and can be disabled', async () => {
    let now = Date.parse('2026-12-10T12:00:00.000Z');
    const db = fakeQueryDb();
    const w = createRiskEventWriter({ getDb: () => db, clock: () => now, maxPerHour: 2 });
    const r = [];
    for (let i = 1; i <= 3; i++) r.push(await w.write({ checkout: checkout(`CHK-R-00000${i}`), score: score('high') }));
    expect(r).toEqual(['written', 'written', 'capped']);
    now += 3600e3 + 1;
    expect(await w.write({ checkout: checkout('CHK-R-000009'), score: score('high') })).toBe('written');
    expect(await createRiskEventWriter({ getDb: () => db, enabled: false }).write({ checkout: checkout('CHK-R-000010'), score: score('high') })).toBe('disabled');
  });
  it('never uses emitRiskEvent (it publishes to the WebSocket bus)', () => {
    const src = readFileSync(new URL('../risk-events.js', import.meta.url), 'utf8') + readFileSync(new URL('../ingestion.js', import.meta.url), 'utf8');
    expect(src).not.toMatch(/from\s+['"][^'"]*(emit-event|event-bus)[^'"]*['"]|emitRiskEvent\(/);
  });
});
