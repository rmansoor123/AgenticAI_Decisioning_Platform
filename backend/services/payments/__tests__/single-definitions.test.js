// Final review minors 1, 2, 4, 5, 6 (F5): one definition each for shipping-vs-billing, account age, the id digit-run rule,
// the simulator run-id format and the poll backoff cap; the services read them from the core / simulator.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { shipBillKind, accountAgeDays } from '../../../agents/core/payment-risk/features.js';
import { DEFAULT_MAX_BACKOFF_MS } from '../../../agents/core/payment-risk/poll-loop.js';
import { storedShipKind } from '../stores.js';
import { checkoutView } from '../api.js';
import { summarizeCheckouts } from '../overview.js';
import { simRunIdFor } from '../simulator/ids.js';
import { compactTs } from '../simulator/catalog.js';
import { RUN_ID_RE } from '../constants.js';
import { PAYMENTS_MODEL_POLICY_ID } from '../policies/payments-pack.js';
import { paymentsModelCards } from '../model/card.js';
import { STAGING_DIR } from '../model/model-meta.js';
import { CAMPAIGN_CONFIG, validateCampaignConfig } from '../campaigns/config.js';
import { CAMPAIGN_VERSION } from '../campaigns/store.js';

const src = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const row = (over) => ({ checkoutId: 'CHK-X-000001', ts: '2026-12-10T12:00:00.000Z', accountCreatedAt: '2026-12-01T13:00:00.000Z', merchantId: 'SLR-A', buyerId: 'BYR-ABCDEFGHIJ', last4: '1234', amount: 10, currency: 'USD', billingHash: 'adr_a', billingCountry: 'US', shippingHash: 'adr_a', shippingCountry: 'US', ...over });

describe('single definitions (F5)', () => {
  it('stored checkouts use the core shipBillKind and accountAgeDays (api and overview agree with the feature maths)', () => {
    const rows = [row({}), row({ shippingHash: 'adr_b' }), row({ shippingHash: 'adr_b', shippingCountry: 'DE' }), row({ shippingHash: null })];
    const kinds = rows.map(storedShipKind);
    expect(kinds).toEqual(['none', 'same_country', 'cross_border', null]);
    rows.forEach((r, i) => expect(kinds[i]).toBe(shipBillKind({ hash: r.billingHash, country: r.billingCountry }, { hash: r.shippingHash, country: r.shippingCountry })));
    expect(rows.map(r => checkoutView(r, null).shipping)).toEqual(kinds);
    expect(checkoutView(rows[0], null).accountAgeDays).toBe(accountAgeDays(rows[0].accountCreatedAt, rows[0].ts));
    expect(checkoutView(rows[0], null).accountAgeDays).toBe(8);
    expect(summarizeCheckouts(rows).crossBorder).toBe(1);
    for (const f of ['../api.js', '../overview.js']) {
      expect(src(f)).not.toMatch(/billingHash\s*[!=]==|86400e3|billingCountry\s*[!=]==/);
    }
  });
  it('ingestion echoes ids through the core PAN guard, with no second digit-run regex', () => {
    const s = src('../ingestion.js');
    expect(s).toMatch(/findPanLike\(/);
    expect(s).not.toMatch(/\\d\{13|\{13,\}/);
  });
  it('the payments poll loop uses the core backoff cap (no local copy)', () => {
    expect(src('../ingestion.js')).not.toMatch(/MAX_POLL_BACKOFF_MS\s*=/);
    expect(DEFAULT_MAX_BACKOFF_MS).toBe(10000);
  });
  it('the simulator run id is built once (CLI and integration test use simRunIdFor)', () => {
    const anchor = Date.parse('2026-12-10T12:00:00.000Z');
    expect(simRunIdFor(1616, anchor)).toBe(`PSIM-1616_${compactTs(anchor)}`);
    expect(RUN_ID_RE.test(simRunIdFor(9999, anchor))).toBe(true);
    for (const f of ['../simulator/cli.js', './payments-1.integration.js', './payments-2.integration.js']) {
      expect(src(f)).toMatch(/simRunIdFor\(/);
      expect(src(f)).not.toMatch(/PSIM-\$\{|SIM_RUN_PREFIX\}\$\{/);
    }
  });
  it('history.js normalises stored ts leniently and points at the core grammar for incoming events', () => {
    expect(src('../history.js')).toMatch(/event-schema\.js/);
  });
  it('P4 final review M3: the model card names its policy through PAYMENTS_MODEL_POLICY_ID (no second literal)', () => {
    const card = paymentsModelCards({ dir: STAGING_DIR, policyMode: 'shadow' }).cards[0];
    expect(card.policyId).toBe(PAYMENTS_MODEL_POLICY_ID);
    expect(src('../model/card.js')).toMatch(/PAYMENTS_MODEL_POLICY_ID/);
    expect(src('../model/card.js')).not.toMatch(/'TS-PAY-MODEL'/);
  });
  it('P4 final review M3: one campaign version: the config is validated against the store\'s CAMPAIGN_VERSION (no drift between hook and rows)', () => {
    expect(CAMPAIGN_CONFIG.version).toBe(CAMPAIGN_VERSION);
    expect(() => validateCampaignConfig({ ...CAMPAIGN_CONFIG, version: 'pay-campaign-v2' })).toThrow(/campaign_config:version/);
    expect(src('../campaigns/config.js')).toMatch(/CAMPAIGN_VERSION/);
    expect(src('../campaigns/config.js')).not.toMatch(/'pay-campaign-v\d+'/);
    // the store must not import the config: a bad campaign file must never break api.js / cleanup.js, which import the store
    expect(src('../campaigns/store.js')).not.toMatch(/config\.js/);
  });
});
