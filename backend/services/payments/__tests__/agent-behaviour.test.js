// plan K3 Task 4: what Payments sends KYA about an agent checkout, and that nothing else changed. The hashes were taken from the
// code of 65827b6, before the change: do not update them to make a test pass.
import { describe, it, expect, vi } from 'vitest';
import { fakeQueryDb } from '../../../evaluation/shared/memory-query-db.js';
import { createKeyedHasher } from '../../../agents/core/payment-risk/hashing.js';
import { MODEL_FEATURE_IDS } from '../../../agents/core/payment-risk/model-vector.js';
import { createPaymentsIngestion } from '../ingestion.js';
import { CHECKOUT_TOPIC } from '../constants.js';
import { checkoutEvent, TEST_KEY } from './helpers/events.js';
import { goldenRun, goldenHashes, agentGoldenEvents, agentGoldenTrust, GOLDEN_CHECKOUTS } from './helpers/golden-run.js';

const REF = 'KRQ-ABCDEFGHIJKLMNOP';
const ID = 'CHK-ABCDEFGHIJKLMNOP';
const TRUST = Object.freeze({ version: 'kya-verify-v1', result: 'verified', mandateCheck: 'in_scope', headroom: 0.6, operatorStanding: 'active', hijackLevel: 0, codes: ['reservation_ok'] });
const agentEvent = (over = {}) => checkoutEvent({ checkoutId: ID, agentRequestRef: REF, ...over });
async function run(getAgentTrust, event = agentEvent()) {
  const db = fakeQueryDb();
  const ing = createPaymentsIngestion({ getDb: () => db, secret: TEST_KEY, log: () => {}, clock: () => Date.parse('2026-12-10T12:05:00.000Z'), getAgentTrust });
  const result = await ing.ingest(CHECKOUT_TOPIC, event);
  return { ing, result, score: db.tables.get('pay_scores')?.get(event.checkoutId)?.data };
}

describe('byte for byte as before', () => {
  it('200 checkouts without a reference, also when a resolver would give numbers', async () => {
    const getAgentTrust = vi.fn(async () => ({ ...TRUST, behaviourRisk: 1, operatorReputation: 1 }));
    expect(goldenHashes(await goldenRun({ getAgentTrust }))).toEqual({
      pay_scores: 'a98c768cae39976d9c9b78bb1ece4b6c62f5a4de9404847f1518f7cc7523187e', pay_checkouts: '2a8f176712dc60ec2ef6b41ff963806f3ceb0f22101cdbb76b5dda12985dd5b5',
      pay_actions: '89c6e7ce5a84bc30103101184cbb87a8265ddcb3aab35aa1662fc6fae2dfabe8', risk_events: '7ba82efb71d92fc8eb9f6248edc9faeb628411c1155ff9d9bf9dce13b35981c5'
    });
    expect(getAgentTrust).not.toHaveBeenCalled();
  }, 60000);
  it('200 agent checkouts whose trust answer has no numbers', async () => {
    const rows = await goldenRun({ events: agentGoldenEvents(), getAgentTrust: agentGoldenTrust });
    expect(rows.pay_scores).toHaveLength(GOLDEN_CHECKOUTS);
    expect(goldenHashes(rows)).toEqual({
      pay_scores: '3e83a250da369631c189c9eefcc20d7ae17ea31e147f16f6118af52ba0a986bb', pay_checkouts: 'eef22c7f20a55fd776934874523f90e7099f06a13bbdf9d119af5ae80df24968',
      pay_actions: '594f239451939c4b7ef7827d80f0e316731d66b2d350803c098fa5c9e838705d', risk_events: '7280c288f2991ff835872775e84d0afaaf4c66708d6c591ba0354d5a6dce56b6'
    });
  }, 60000);
  it('the inputs of the served model pay-risk-v1', () => {
    expect(MODEL_FEATURE_IDS.join(' ')).toBe('card_velocity_h1 card_devices_d7 device_cards_h24 ip_cards_h1 bin_small_m15 small_device_h1 declines_device_h24 declines_card_h24 three_ds_failed_card_d7 ship_bill_mismatch '
      + 'ship_accounts_d30 account_age_days account_history_d90 card_type bin_ip_country amount_vs_baseline resale_class network_risk ato_linked_ip');
  });
});

describe('the block `purchase`', () => {
  it('holds the hashes Payments has, the issuer range and the item facts; no token, last4, IP, account or billing data', async () => {
    const getAgentTrust = vi.fn(async () => TRUST);
    const shipping = { hash: createKeyedHasher(TEST_KEY).hash('address', 'elsewhere'), country: 'DE' };
    const event = agentEvent({ shipping, items: { count: 3, resaleClass: 'high' } });
    await run(getAgentTrust, event);
    const [[query]] = getAgentTrust.mock.calls;
    expect(query.purchase).toEqual({
      ts: event.ts, instrument: event.card.fingerprint, issuerRange: '990001', device: createKeyedHasher(TEST_KEY).hash('device', event.device.fingerprint), destination: shipping.hash, units: 3, resale: true
    });
    const text = JSON.stringify(query);
    for (const v of [event.card.token, event.card.last4, event.device.fingerprint, event.ip, event.buyerId, event.account.createdAt, event.billing.hash]) expect(text).not.toContain(v);
  });
  it('only the class high counts as resale', async () => {
    for (const [resaleClass, resale] of [['low', false], ['medium', false], ['high', true]]) {
      const getAgentTrust = vi.fn(async () => TRUST);
      await run(getAgentTrust, agentEvent({ items: { count: 1, resaleClass } }));
      expect(getAgentTrust.mock.calls[0][0].purchase.resale).toBe(resale);
    }
  });
  it('an event without these parts is still asked about', async () => {
    const getAgentTrust = vi.fn(async () => TRUST);
    const { ing } = await run(null);
    ing.getAgentTrust = getAgentTrust;
    expect(await ing._agentTrust({ agentRequestRef: REF, checkoutId: ID, amount: 1, runId: 'R', merchantId: 'SLR-A', currency: 'USD' })).toEqual(TRUST);
    expect(getAgentTrust.mock.calls[0][0].purchase).toEqual({ ts: null, instrument: null, issuerRange: null, device: null, destination: null, units: null, resale: false });
  });
});

describe('the two numbers in a score', () => {
  it('raise the value and are explained; a malformed one is as if it was not sent', async () => {
    const plain = (await run(async () => TRUST)).score;
    const { score } = await run(async () => ({ ...TRUST, behaviourRisk: 0.5, operatorReputation: 0.2 }));
    expect(score.value).toBe(plain.value + 6);
    expect(score.band).toBe(plain.band);
    expect(score.agentTrust).toMatchObject({ behaviourRisk: 0.5, operatorReputation: 0.2, weightsVersion: 'agent-weights-v1', baseValue: plain.value });
    const bad = (await run(async () => ({ ...TRUST, behaviourRisk: '0.5', operatorReputation: 7 }))).score;
    expect({ ...bad, computedMs: 0 }).toEqual({ ...plain, computedMs: 0 });
  });
});
