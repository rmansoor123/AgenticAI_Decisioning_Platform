// Plan P3 R6: the loss view splits simulated-decision amounts from deterministic ones and says so.
import { describe, it, expect } from 'vitest';
import { summarizeLosses, LOSS_DISCLOSURES } from '../disputes/loss-summary.js';

const l = (lossId, source, basis, cents, attribution = {}) => ({ lossId, source, basis, amountCents: cents, attribution: { reasonCategory: null, band: null, topFactor: null, carrier: null, ...attribution } });
describe('summarizeLosses', () => {
  it('sums in cents, by source / basis / category / band / factor / carrier, splits simulated decisions, reports recoveries', () => {
    const s = summarizeLosses({
      losses: [
        l('a', 'chargeback_lost', 'simulated_issuer', 4999, { reasonCategory: 'fraud', band: 'high', topFactor: 'device_cards_h24', carrier: 'merchant' }),
        l('b', 'chargeback_lost', 'deadline_missed', 1001, { reasonCategory: 'not_received', band: 'low', carrier: 'merchant' }),
        l('c', 'write_off', 'analyst', 2000, { band: 'grey' }),
        l('d', 'ato_funds_lost', 'ato_recovery', 123450, { reasonCategory: 'account_takeover', carrier: 'platform' })
      ],
      disputes: [{ state: 'won', amountCents: 700, outcome: { decidedBy: 'simulated_issuer' } }, { state: 'lost', amountCents: 4999 }]
    });
    expect(s.count).toBe(4);
    expect(s.totalUsd).toBe(1314.5);
    expect(s.bySource).toMatchObject({ chargeback_lost: { count: 2, usd: 60 }, write_off: { count: 1, usd: 20 }, ato_funds_lost: { count: 1, usd: 1234.5 }, refund: { count: 0, usd: 0 }, chargeback_accepted: { count: 0, usd: 0 } });
    expect(s.split).toEqual({ simulatedDecisionUsd: 49.99, deterministicUsd: 1264.51 });
    expect(s.byReasonCategory.fraud).toEqual({ count: 1, usd: 49.99 });
    expect(s.byCarrier.platform).toEqual({ count: 1, usd: 1234.5 });
    expect(s.byTopFactor).toEqual({ device_cards_h24: { count: 1, usd: 49.99 }, none: { count: 3, usd: 1264.51 } });
    expect(s.recovered).toEqual({ count: 1, usd: 7, basis: 'simulated_issuer' });
    expect(s.disclosures).toEqual(LOSS_DISCLOSURES);
    expect(LOSS_DISCLOSURES).toContain('issuer_decisions_simulated');
  });
});
