// Plan P4 ruling 15: the boost runs before the model blend, only on pass 1, capped at grey, and in shadow changes would-have
// records only; the reviewer still keys on the deterministic band. A7: the boost parameters ride with the hook result
// (campaign.boost); without them the boost is skipped. A23: record.campaign carries codes only.
import { describe, it, expect, vi } from 'vitest';
import { fakeQueryDb } from '../../../agents/core/safety/__tests__/helpers/fake-query-db.js';
import { PaymentsExecutor } from '../executor.js';
import { PaymentsPrevention } from '../prevention.js';
import { PAYMENTS_POLICIES, PAYMENTS_MODEL_POLICY } from '../policies/payments-pack.js';
import { ACTIONS_CONFIG } from '../actions-config.js';
import { CAMPAIGN_CONFIG } from '../campaigns/config.js';
import { IntelligenceHook } from '../campaigns/hook.js';
import { createKeyedHasher } from '../../../agents/core/payment-risk/hashing.js';
import { readFileSync } from 'fs';

const ALL = [...PAYMENTS_POLICIES, PAYMENTS_MODEL_POLICY];
const registry = (over = {}) => ({ get: (id) => { const p = ALL.find(x => x.policyId === id); return p ? { ...p, mode: over[id] ?? 'shadow', version: 1 } : null; } });
const bands = { greyFrom: 30, highFrom: 60, criticalFrom: 85 };
const boost = CAMPAIGN_CONFIG.boost;
const checkout = (id = 'CHK-BOOST-0001') => ({ checkoutId: id, eventId: `PCE-${id}`, ts: '2026-12-10T12:00:00.000Z', runId: 'PSIM-B', simulated: true, amount: 300, issuer: null });
const exec = (reg = registry(), db = fakeQueryDb()) => new PaymentsExecutor({ getDb: () => db, getRegistry: () => reg, getControls: () => ({ isKillSwitchOn: () => false }), config: ACTIONS_CONFIG, log: () => {} });

describe('campaign boost in the executor', () => {
  it('low + graph hit -> grey: a would-have 3-D Secure record with the codes; no hit -> nothing', async () => {
    const r = await exec().decide({ checkout: checkout(), score: { value: 10, band: 'low', bands }, band: 'low', campaign: { version: 'pay-campaign-v1', hits: ['graph:shipping'], boost } });
    expect(r.map(x => [x.policyId, x.band, x.outcome])).toEqual([['TS-PAY-3DS', 'grey', 'would_have']]);
    expect(r[0].reasonCodes).toEqual(expect.arrayContaining(['campaign_boost', 'campaign_graph_shipping']));
    expect(r[0].campaign).toEqual({ version: 'pay-campaign-v1', hits: ['graph:shipping'] });
    expect(r[0].deterministicBand).toBe('low');
    expect(await exec().decide({ checkout: checkout('CHK-BOOST-0002'), score: { value: 10, band: 'low', bands }, band: 'low' })).toEqual([]);
  });
  it('boost then model: a boosted grey can be blended to high only by an enforcing TS-PAY-MODEL; never critical', async () => {
    const m = { version: 'pay-risk-v1', value: 99, band: 'high', status: 'ok', reason: null };
    const r = await exec(registry({ 'TS-PAY-MODEL': 'block' })).decide({ checkout: checkout('CHK-BOOST-0003'), score: { value: 10, band: 'low', bands }, band: 'low', model: m, campaign: { version: 'pay-campaign-v1', hits: ['graph:card'], boost } });
    expect(r.map(x => x.policyId)).toEqual(['TS-PAY-REVIEW']);
    expect(r[0].band).toBe('high');
    expect(r[0].reasonCodes).toEqual(expect.arrayContaining(['campaign_boost', 'campaign_graph_card', 'model_raise']));
  });
  it('a counter hit re-bands the score + counterPoints with the scoring bands, capped at grey', async () => {
    const low = await exec().decide({ checkout: checkout('CHK-BOOST-0010'), score: { value: 20, band: 'low', bands }, band: 'low', campaign: { version: 'pay-campaign-v1', hits: ['counter:device_cards'], boost } });
    expect(low.map(x => [x.policyId, x.band])).toEqual([['TS-PAY-3DS', 'grey']]);
    expect(low[0].reasonCodes).toEqual(expect.arrayContaining(['campaign_boost', 'campaign_counter_device_cards']));
    // 10 + 15 = 25 < greyFrom: no boost, but the hit is still recorded (codes only) on records the checkout fires anyway.
    expect(await exec().decide({ checkout: checkout('CHK-BOOST-0011'), score: { value: 10, band: 'low', bands }, band: 'low', campaign: { version: 'pay-campaign-v1', hits: ['counter:device_cards'], boost } })).toEqual([]);
  });
  it('A7: without boost parameters the boost is skipped (the hit codes are still recorded on what fires)', async () => {
    expect(await exec().decide({ checkout: checkout('CHK-BOOST-0020'), score: { value: 10, band: 'low', bands }, band: 'low', campaign: { version: 'pay-campaign-v1', hits: ['graph:shipping'] } })).toEqual([]);
    const bad = await exec().decide({ checkout: checkout('CHK-BOOST-0021'), score: { value: 10, band: 'low', bands }, band: 'low', campaign: { version: 'pay-campaign-v1', hits: ['graph:shipping'], boost: { counterPoints: 15, capBand: 'high', graphMinBand: 'high' } } });
    expect(bad).toEqual([]);
    const grey = await exec().decide({ checkout: checkout('CHK-BOOST-0022'), score: { value: 40, band: 'grey', bands }, band: 'grey', campaign: { version: 'pay-campaign-v1', hits: ['graph:shipping'] } });
    expect(grey.map(x => [x.policyId, x.band])).toEqual([['TS-PAY-3DS', 'grey']]);
    expect(grey[0].reasonCodes).not.toContain('campaign_boost');
    expect(grey[0].campaign).toEqual({ version: 'pay-campaign-v1', hits: ['graph:shipping'] });
  });
  it('A23: record.campaign holds codes only; malformed hits and versions never reach the record', async () => {
    const r = await exec().decide({ checkout: checkout('CHK-BOOST-0030'), score: { value: 40, band: 'grey', bands }, band: 'grey', campaign: { version: 'Pay Campaign <v1>', hits: ['graph:shipping', 'graph:pid_abcdefghabcdefghabcdefgh', 'counter:Device Cards', 'BYR-AAAA', 42, 'counter:device_cards'], boost, extra: 'pid_x' } });
    expect(r).toHaveLength(1);
    expect(r[0].campaign).toEqual({ version: null, hits: ['counter:device_cards', 'graph:shipping'] });
    expect(JSON.stringify(r[0])).not.toMatch(/pid_|BYR-|Device Cards|extra/);
    const none = await exec().decide({ checkout: checkout('CHK-BOOST-0031'), score: { value: 40, band: 'grey', bands }, band: 'grey', campaign: { version: 'pay-campaign-v1', hits: ['nonsense'], boost } });
    expect(none[0].campaign).toBeUndefined();
  });
  it('pass 2 never boosts; the reviewer is enqueued on the deterministic band only', async () => {
    const r = await exec().decide({ checkout: checkout('CHK-BOOST-0004'), score: { value: 10, band: 'low', bands }, band: 'high', basis: 'agent_raise', campaign: { version: 'pay-campaign-v1', hits: ['graph:card'], boost } });
    expect(r[0].campaign).toBeUndefined();
    expect(r[0].reasonCodes).not.toContain('campaign_boost');
    const reviewer = { enqueue: vi.fn() };
    const ex = exec();
    const p = new PaymentsPrevention({ executor: ex, checkouts: { get: async () => null }, scores: { get: async () => null }, reviewer, log: () => {} });
    await p.admitCheckout({ checkout: checkout('CHK-BOOST-0005'), score: { value: 10, band: 'low', bands }, campaign: { version: 'pay-campaign-v1', hits: ['graph:shipping'], boost } }).done;
    expect(reviewer.enqueue).not.toHaveBeenCalled();
    // Positive control (review M4): the same setup does enqueue a checkout whose DETERMINISTIC band is grey.
    await p.admitCheckout({ checkout: checkout('CHK-BOOST-0006'), score: { value: 40, band: 'grey', bands }, campaign: null }).done;
    expect(reviewer.enqueue).toHaveBeenCalledTimes(1);
    expect(reviewer.enqueue.mock.calls[0][0]).toMatchObject({ checkoutId: 'CHK-BOOST-0006' });
    const rows = await ex.actions.listByCheckout('CHK-BOOST-0005');
    expect(rows.map(x => [x.policyId, x.band, x.deterministicBand])).toEqual([['TS-PAY-3DS', 'grey', 'low']]);
  });
  it('the intelligence hook result carries the configured boost parameters (A7), so prevention never imports the config', async () => {
    const hook = new IntelligenceHook({ hasher: createKeyedHasher('ab'.repeat(32)), counters: null, campaigns: { hitsFor: () => ['shipping'] }, config: CAMPAIGN_CONFIG });
    const r = await hook.observe({ checkoutId: 'CHK-BOOST-0040', ts: '2026-12-10T12:00:00.000Z', accountId: 'BYR-ABCDEFGHIJ', card: { fingerprint: 'cfp_x', bin: '990001' }, deviceKey: 'dvk_x', ipKey: 'ipk_x', shipping: { hash: 'adr_x' }, amount: 20 });
    expect(r.hits).toEqual(['graph:shipping']);
    expect(r.boost).toEqual({ counterPoints: 15, capBand: 'grey', graphMinBand: 'grey' });
  });
  it('A7: neither the executor nor prevention imports the campaign config (a bad campaign file never breaks prevention)', () => {
    for (const f of ['../executor.js', '../prevention.js']) {
      const src = readFileSync(new URL(f, import.meta.url), 'utf8');
      expect(src.length).toBeGreaterThan(1000);
      expect(src).not.toMatch(/campaigns\/config/);
    }
  });
});
