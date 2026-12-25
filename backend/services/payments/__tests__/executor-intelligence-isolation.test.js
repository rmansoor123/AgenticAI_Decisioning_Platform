// Final review M5: the boost and model steps run in their own try, so a throw there can never drop the deterministic action
// records (fail-open: the deterministic band stands, reason intelligence_error, no campaign / model key on the record).
import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({ boostThrows: false, modelThrows: false }));
vi.mock('../../../agents/core/payment-risk/band-raise.js', async (importOriginal) => {
  const orig = await importOriginal();
  return {
    ...orig,
    applyBoost: (...a) => { if (h.boostThrows) throw Object.assign(new Error('boom'), { code: 'boost_broke' }); return orig.applyBoost(...a); },
    applyModel: (...a) => { if (h.modelThrows) throw Object.assign(new Error('boom'), { code: 'model_broke' }); return orig.applyModel(...a); }
  };
});

const { fakeQueryDb } = await import('../../../agents/core/safety/__tests__/helpers/fake-query-db.js');
const { PaymentsExecutor } = await import('../executor.js');
const { PAYMENTS_POLICIES, PAYMENTS_MODEL_POLICY } = await import('../policies/payments-pack.js');
const { ACTIONS_CONFIG } = await import('../actions-config.js');
const { PREVENTION_STATUS_KEYS } = await import('../status-view.js');

const ALL = [...PAYMENTS_POLICIES, PAYMENTS_MODEL_POLICY];
const registry = (over = {}) => ({ get: (id) => { const p = ALL.find(x => x.policyId === id); return p ? { ...p, mode: over[id] ?? 'shadow', version: 1 } : null; } });
const bands = { greyFrom: 30, highFrom: 60, criticalFrom: 85 };
const boost = { counterPoints: 15, capBand: 'grey', graphMinBand: 'grey' };
const checkout = (id) => ({ checkoutId: id, eventId: `PCE-${id}`, ts: '2026-12-10T12:00:00.000Z', runId: 'PSIM-B', simulated: true, amount: 300, issuer: null });
const model = { version: 'pay-risk-v1', value: 99, band: 'high', status: 'ok', reason: null };

describe('executor: intelligence steps isolated from the deterministic decision (final review M5)', () => {
  beforeEach(() => { h.boostThrows = false; h.modelThrows = false; });
  const make = (reg = registry()) => {
    const logs = [];
    const db = fakeQueryDb();
    const ex = new PaymentsExecutor({ getDb: () => db, getRegistry: () => reg, getControls: () => ({ isKillSwitchOn: () => false }), config: ACTIONS_CONFIG, log: (m) => logs.push(m) });
    return { ex, logs };
  };

  it('a throwing boost leaves the deterministic records in place (deterministic band, intelligence_error, no campaign / model key)', async () => {
    h.boostThrows = true;
    const { ex, logs } = make();
    const r = await ex.decide({ checkout: checkout('CHK-ISO-0001'), score: { value: 65, band: 'high', bands }, band: 'high', model, campaign: { version: 'pay-campaign-v1', hits: ['graph:shipping'], boost } });
    expect(r.map(x => [x.policyId, x.band, x.deterministicBand, x.outcome])).toEqual([['TS-PAY-REVIEW', 'high', 'high', 'would_have']]);
    expect(r[0].reasonCodes).toContain('intelligence_error');
    expect(r[0].reasonCodes).not.toContain('campaign_boost');
    expect(r[0].campaign).toBeUndefined();
    expect(r[0].model).toBeUndefined();
    expect(await ex.actions.listByCheckout('CHK-ISO-0001')).toHaveLength(1);   // the row landed
    expect(ex.status()).toMatchObject({ decided: 1, failed: 0, intelligenceFailed: 1 });
    expect(logs.join('\n')).toMatch(/intelligence step failed for CHK-ISO-0001: boost_broke/);
    expect(logs.join('\n')).not.toMatch(/boom/);
  });

  it('a throwing model blend leaves the deterministic records too (a boost it would have applied is dropped with it)', async () => {
    h.modelThrows = true;
    const { ex } = make(registry({ 'TS-PAY-MODEL': 'block' }));
    const r = await ex.decide({ checkout: checkout('CHK-ISO-0002'), score: { value: 40, band: 'grey', bands }, band: 'grey', model, campaign: { version: 'pay-campaign-v1', hits: ['graph:shipping'], boost } });
    expect(r.map(x => [x.policyId, x.band])).toEqual([['TS-PAY-3DS', 'grey']]);
    expect(r[0].reasonCodes).toEqual(expect.arrayContaining(['intelligence_error']));
    expect(r[0].reasonCodes).not.toContain('model_raise');
    expect(r[0].model).toBeUndefined();
    expect(ex.status()).toMatchObject({ decided: 1, failed: 0, intelligenceFailed: 1 });
  });

  it('positive control: without a throw the same calls boost / blend and record no intelligence_error', async () => {
    const { ex } = make(registry({ 'TS-PAY-MODEL': 'block' }));
    const r = await ex.decide({ checkout: checkout('CHK-ISO-0003'), score: { value: 10, band: 'low', bands }, band: 'low', model, campaign: { version: 'pay-campaign-v1', hits: ['graph:shipping'], boost } });
    expect(r.map(x => [x.policyId, x.band])).toEqual([['TS-PAY-REVIEW', 'high']]);
    expect(r[0].reasonCodes).toEqual(expect.arrayContaining(['campaign_boost', 'model_raise']));
    expect(r[0].reasonCodes).not.toContain('intelligence_error');
    expect(ex.status().intelligenceFailed).toBe(0);
  });

  it('the new counter is served through the open prevention whitelist', () => {
    expect(PREVENTION_STATUS_KEYS.intelligenceFailed).toBe('count');
  });
});
