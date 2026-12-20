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
import { CampaignService } from '../campaigns/service.js';
import { CampaignStore } from '../campaigns/store.js';
import { MemoryPayGraph } from '../../../evaluation/payments/memory-pay-graph.js';
import { TEST_KEY } from './helpers/events.js';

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
  it('final review I1 (ruling 15): a member account of an ACTIVE campaign on FRESH infrastructure is boosted to grey; a non-member is not; the cap holds', async () => {
    const hasher = createKeyedHasher(TEST_KEY);
    const NOW = '2026-12-10T12:00:00.000Z';
    const at = (min) => new Date(Date.parse(NOW) - min * 60000).toISOString();
    const L = 'ABC';
    // three accounts sharing one shipping drop: one ACTIVE campaign (members = their account keys)
    const ring = [0, 1, 2].map(i => ({ checkoutId: `CHK-RING-${L[i]}`, eventId: `PCE-RING-${L[i]}`, ts: at(30 + i), runId: 'PSIM-B', simulated: true, buyerId: `BYR-RING${L[i]}AAAAA`, cardFingerprint: 'cfp_' + 'abc'[i].repeat(32), deviceKey: 'dvk_' + 'abc'[i].repeat(32), ipKey: 'ipk_' + 'abc'[i].repeat(32), bin: '990001', shippingHash: 'adr_' + 'd'.repeat(32), amount: 300 }));
    const db = fakeQueryDb();
    for (const r of ring) await db.insert('pay_checkouts', 'checkout_id', r.checkoutId, r);
    const svc = new CampaignService({ getDb: () => db, hasher, graph: new MemoryPayGraph(), store: new CampaignStore({ getDb: () => db }), config: CAMPAIGN_CONFIG, clock: () => Date.parse(NOW), log: () => {} });
    expect(await svc.tick({ nowIso: NOW })).toMatchObject({ status: 'ok', found: 1, active: 1 });
    const hook = new IntelligenceHook({ hasher, counters: null, campaigns: svc, config: CAMPAIGN_CONFIG });
    // the member checks out with a fresh card, device, IP, BIN-mate and shipping address: only its account key is indexed
    const fresh = (accountId, id) => ({ checkoutId: id, ts: NOW, accountId, card: { fingerprint: 'cfp_' + 'z'.repeat(32), bin: '990002' }, deviceKey: 'dvk_' + 'z'.repeat(32), ipKey: 'ipk_' + 'z'.repeat(32), shipping: { hash: 'adr_' + 'z'.repeat(32) }, amount: 300 });
    const member = await hook.observe(fresh('BYR-RINGAAAAAA', 'CHK-RING-M'));
    expect(member.hits).toEqual(['graph:account']);
    const r = await exec().decide({ checkout: checkout('CHK-RING-M'), score: { value: 10, band: 'low', bands }, band: 'low', campaign: member });
    expect(r.map(x => [x.policyId, x.band, x.deterministicBand, x.outcome])).toEqual([['TS-PAY-3DS', 'grey', 'low', 'would_have']]);
    expect(r[0].reasonCodes).toEqual(expect.arrayContaining(['campaign_boost', 'campaign_graph_account']));
    expect(r[0].campaign).toEqual({ version: 'pay-campaign-v1', hits: ['graph:account'] });
    expect(JSON.stringify(r[0])).not.toMatch(/pia_|BYR-/);
    // a non-member on the same fresh infrastructure: no hit, no boost, no record
    const other = await hook.observe(fresh('BYR-OUTSIDEAAA', 'CHK-RING-N'));
    expect(other.hits).toEqual([]);
    expect(await exec().decide({ checkout: checkout('CHK-RING-N'), score: { value: 10, band: 'low', bands }, band: 'low', campaign: other })).toEqual([]);
    // the cap: a member at deterministic grey with a counter hit that would re-band to high stays grey (3-D Secure, not review)
    const capped = await exec().decide({ checkout: checkout('CHK-RING-C'), score: { value: 55, band: 'grey', bands }, band: 'grey', campaign: { ...member, hits: ['counter:device_cards', 'graph:account'] } });
    expect(capped.map(x => [x.policyId, x.band])).toEqual([['TS-PAY-3DS', 'grey']]);
    expect(capped[0].reasonCodes).not.toContain('campaign_boost');
    expect(capped[0].campaign.hits).toEqual(['counter:device_cards', 'graph:account']);
  });
  it('A7: neither the executor nor prevention imports the campaign config (a bad campaign file never breaks prevention)', () => {
    for (const f of ['../executor.js', '../prevention.js']) {
      const src = readFileSync(new URL(f, import.meta.url), 'utf8');
      expect(src.length).toBeGreaterThan(1000);
      expect(src).not.toMatch(/campaigns\/config/);
    }
  });
});
