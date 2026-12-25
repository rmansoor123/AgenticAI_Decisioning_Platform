// A stored checkout + score for P3 dispute and loss tests (plan P3 Tasks 5-11). Identity-shaped values are deliberate: leak
// tests assert none of them reaches facts, prompts, packets, ledger rows, risk events, audit summaries or open routes.
import ledgerModule from '../../../financial-platform/services/ledger.js';
import { PaymentsLedger } from '../../disputes/ledger-adapter.js';
import { LossService } from '../../disputes/losses.js';
import { createDisputeRiskEventWriter } from '../../disputes/risk-events.js';
import { DisputeService } from '../../disputes/dispute-service.js';

export const CHECKOUT_TS = '2026-12-10T12:00:00.000Z';
export const IDENTITY_RE = /BYR-|SLR-|ctok_|cfp_|adr_|dvk_|ipk_|990001|4242|100\.72\./;

export async function seedCheckout(db, over = {}, scoreOver = {}) {
  const c = {
    checkoutId: 'CHK-TEST-000001', eventId: 'PCE-TEST-000001', ts: CHECKOUT_TS, runId: 'PSIM-TEST', simulated: true, buyerId: 'BYR-ABCDEFGHIJ',
    accountCreatedAt: '2026-01-02T00:00:00.000Z', accountCountry: 'US', merchantId: 'SLR-TESTONE', cardToken: 'ctok_' + 'abcdefgh'.repeat(3),
    cardFingerprint: 'cfp_' + 'a'.repeat(32), bin: '990001', last4: '4242', cardBrand: 'visa', cardType: 'credit', cardCountry: 'US',
    deviceKey: 'dvk_' + 'b'.repeat(32), ipKey: 'ipk_' + 'c'.repeat(32), ipCountry: 'US', networkType: 'residential',
    billingHash: 'adr_' + 'd'.repeat(32), billingCountry: 'US', shippingHash: 'adr_' + 'd'.repeat(32), shippingCountry: 'US',
    amount: 49.99, currency: 'USD', itemCount: 1, resaleClass: 'low', channel: 'web',
    issuer: { eventId: 'PIE-TEST-000001', ts: '2026-12-10T12:00:02.000Z', decision: 'approved', responseCode: '00', threeDS: 'challenge_passed', liabilityShift: false },
    ingestedAt: CHECKOUT_TS, ...over
  };
  await db.insert('pay_checkouts', 'checkout_id', c.checkoutId, c);
  await db.insert('pay_scores', 'checkout_id', c.checkoutId, {
    checkoutId: c.checkoutId, ts: c.ts, runId: c.runId, simulated: true, merchantId: c.merchantId, value: 72, band: 'high',
    factors: [{ feature: 'device_cards_h24', raw: 7, signal: 1, weight: 30, points: 30 }], floors: [], weightsVersion: 'pay-weights-v0', featuresVersion: 'pay-features-v1', ...scoreOver
  });
  return c;
}

/** The dispute service on a fake query db with the REAL FinancialLedger (the calling test file must vi.mock the database
 *  factory so the ledger writes to the same db). One LossService instance is injected (amendment A17), as boot does. */
export function buildDisputeService({ db, clock, evidence = null, decider = null, drafter = null, audit = null, config = {} }) {
  const getDb = () => db;
  const ledger = new PaymentsLedger({ getDb, ledger: new ledgerModule.FinancialLedger(), clock });
  const riskEvents = createDisputeRiskEventWriter({ getDb, clock });
  const losses = new LossService({ getDb, ledger, riskEvents, getAudit: () => audit, clock, log: () => {} });
  const service = new DisputeService({ getDb, ledger, losses, riskEvents, evidence, decider, drafter, getAudit: () => audit, clock, log: () => {}, config });
  return { service, ledger, losses };
}
